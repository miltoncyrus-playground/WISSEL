import type { EventEmitter } from "node:events";
import type { Board, BoardEvent } from "../services/board.ts";
import type { PipelineStore } from "../services/pipelines.ts";
import type { TelemetryLog } from "../services/telemetry.ts";
import { cardPrincipal, HarnessOverrideError, type HarnessPool } from "./harness-pool.ts";
import { describeHarnessLimit, harnessLimitEvent, type HarnessLimitEvent } from "./harness-limit.ts";
import type { Registry } from "./registry.ts";
import type { Router } from "./router.ts";
import { liveFlag } from "./live-flags.ts";
import type { CommandRunner } from "../executors/claude-cli.ts";
import { runViaBun } from "../executors/claude-cli.ts";
import {
  determineWorktreeMergeState,
  mergeTaskWorktree,
  readReviewedFingerprint,
  removeTaskWorktree,
  toMergeContext,
  worktreeDiffFingerprint,
  writeReviewedFingerprint,
  type ConflictIntegratorState,
  type MergeContext,
  type MergeResult,
  type TaskWorktree,
} from "../services/worktree.ts";
import { DEFAULT_MEMORY_PATH, writeMemoryLessons } from "../services/memory.ts";
import { handlePipelineStepResult } from "./pipeline-runner.ts";
import { readProjectAllowRules, validateExtraAllowedTools } from "./allowed-tools.ts";
import { DEFAULT_VERIFICATION } from "./verification.ts";
import { formatMcpTranscript } from "../services/mcp-transcript.ts";
import type { AgentDef, Executor, Harness, HarnessTool, RoutingDecision, SubtaskPlanItem, TaskCard, TaskResult } from "./types.ts";
import { roundOf } from "./types.ts";
import type { ReviewPolicy, ReviewSeverity } from "./types.ts";
import { appendCardRules, renderCardTemplate } from "./card-templates.ts";
import { randomUUID } from "node:crypto";
import { carryForwardText, combineVerdicts, reviewerBody, reviewerModel, tierFor } from "../services/review-tiers.ts";

/** What finishResult needs to drive a pipeline step's own follow-up work
 *  (see the `task.pipelineId !== undefined` branch below) — passed
 *  through as the last, optional argument by the only caller that ever
 *  produces a pipeline-step TaskResult (pipeline-runner.ts itself; see
 *  its own PipelineRunnerContext, which this is a subset of). Every
 *  other caller of finishResult (Orchestrator.process(), the
 *  POST /tasks/:id/result endpoint) never dispatches a pipeline step in
 *  this phase, so they never need to pass this — see
 *  docs/SDD-pipelines.md §3.3. `harnesses` is threaded through so the
 *  *next* step a pipeline run activates (via handlePipelineStepResult ->
 *  runStepAndSuccessors) still acquires/releases a real Harness, the
 *  same as the entry step(s) startPipelineRun kicked off directly. */
export interface PipelineFinishContext {
  executors: Executor[];
  pipelines: PipelineStore;
  harnesses?: HarnessPool;
}

/**
 * Follows a chain of `TaskCard.supersededBy` pointers forward from `task`
 * until it reaches a card with none set — the "live tip" a `dependsOn` id
 * should actually be evaluated against. A superseded card's own `status`
 * is frozen forever the moment a pushback re-attempt exists for it (see
 * TaskCard.supersededBy) — checking that frozen status directly, as
 * `sweep()`'s blocked-check used to, means any dependent task blocks on
 * it forever even once the real re-attempt reaches `done`.
 *
 * `task` undefined (a dangling dependency id) reads the same as every
 * other unresolvable case here: returns `undefined`, which callers must
 * treat as "blocked," never as "satisfied."
 *
 * Guards against a cycle with a visited-set — shouldn't occur by
 * construction (spawnPushbackImplementer only ever points a superseded
 * card forward to a brand-new id it just created), but a broken chain is
 * treated as blocked rather than trusted silently. Returns `undefined` on
 * a detected cycle, same fail-closed contract as the dangling-id case.
 */
export function resolveLiveTip(task: TaskCard | undefined, byId: Map<string, TaskCard>): TaskCard | undefined {
  const seen = new Set<string>();
  let current = task;
  while (current?.supersededBy) {
    if (seen.has(current.id)) return undefined;
    seen.add(current.id);
    current = byId.get(current.supersededBy);
  }
  return current;
}

/** A "Make audio" step's size and synthesis time (TtsExecutor's handoff
 *  `data.audio`, docs/SDD-ai-news-podcast.md §3.7), for the telemetry
 *  result event, so Kokoro's speed can be tracked across runs.
 *  Undefined for every other result. */
function audioTelemetry(result: TaskResult): { bytes: number; synthesisSeconds: number } | undefined {
  const audio = result.pipelineHandoff?.data?.audio as { bytes?: unknown; synthesisSeconds?: unknown } | undefined;
  if (!audio || typeof audio.bytes !== "number" || typeof audio.synthesisSeconds !== "number") return undefined;
  return { bytes: audio.bytes, synthesisSeconds: audio.synthesisSeconds };
}

/**
 * Records a result wherever it came from — an executor wissel ran itself,
 * or an external report for a write-tier task wissel only decided and
 * handed off — and applies the one piece of policy that decides where a
 * finished task lands: a write-tier success needs a look at the diff
 * before it's "done", read-only work doesn't. There are two narrow,
 * explicit exceptions to "review means a human":
 *
 * - An agent that declares both `autoMerge: true` and `trustLevel:
 *   "high"` (see AgentDef.autoMerge) skips the review stop and lands on
 *   `done` directly, with a worktree result actually merged first (never
 *   just a status flip pretending the merge happened).
 * - An agent that declares `reviewer` in its `handoffs` (see
 *   AgentDef.handoffs) doesn't stop for a human yet either — it queues
 *   an automated reviewer pass first (`pending-review`, see
 *   spawnReviewerTask). That reviewer's own verdict, once it comes back
 *   through this same function (see handleReviewVerdict), is what
 *   finally resumes this exact done-vs-review decision for the original
 *   task — approve behaves like a plain write-tier success arriving now,
 *   changes_requested spawns a pushback re-attempt or escalates.
 *
 * Separately (not a write-tier review-gate exception — the planner is
 * readonly-tier and would otherwise land straight on the plain
 * `agent.tier !== "write"` done branch below), a result carrying
 * `TaskResult.subtaskPlan` is a planner's own decomposition: it's routed
 * to `spawnSubtasksFromPlan` instead, which is what turns the plan into
 * real child cards.
 *
 * `runner` is used for the auto-merge path and passed through to
 * handleReviewVerdict for the same reason — injectable so tests never
 * spawn a real git process; defaults to the real one. `memoryPath` is
 * the same kind of injection point for the memory-persistence hook
 * below — defaults to the real repo-root memory/lessons.md. `pipelineCtx`
 * is only ever passed by pipeline-runner.ts's own recursive calls (see
 * PipelineFinishContext above) — every other caller leaves it undefined,
 * which is correct as long as they never hand this a result for a task
 * with `pipelineId` set (see the branch below, which throws rather than
 * silently stranding such a task if that invariant is ever violated).
 */
/** A run that hit an account limit becomes a `harness.limit` event
 *  naming whose account it is (src/core/harness-limit.ts), plus one log
 *  line. Nothing else changes: the 429 reschedule and the failure path
 *  run as before. */
export async function recordHarnessLimit(telemetry: TelemetryLog | undefined, result: TaskResult, harness: Harness | undefined, principalId: string, onLimit?: (e: HarnessLimitEvent, harness: Harness) => void): Promise<void> {
  const event = harnessLimitEvent(result, harness, principalId);
  if (!event) return;
  console.warn(`harness limit: ${describeHarnessLimit(event)}`);
  await telemetry?.record(event);
  onLimit?.(event, harness!);
}

export async function finishResult(
  board: Board,
  registry: Registry,
  result: TaskResult,
  telemetry?: TelemetryLog,
  runnerOrMerge: CommandRunner | MergeContext = runViaBun,
  memoryPath: string = DEFAULT_MEMORY_PATH,
  pipelineCtx?: PipelineFinishContext,
): Promise<void> {
  // The merge path's context (gate, telemetry); a bare runner means no
  // gate, and this call's own telemetry log for the merge events.
  const merge = toMergeContext(runnerOrMerge);
  const runner: MergeContext = merge.telemetry || !telemetry ? merge : { ...merge, telemetry };
  await board.recordResult(result);
  // A decision card's output goes to the gate and the executor; the card
  // itself finishes like any readonly run.
  if (result.decision && merge.onDecision) {
    const card = await board.get(result.taskId);
    if (card) await merge.onDecision(card, result.decision).catch((e) => console.error(`decision ${result.taskId}: ${(e as Error).message}`));
  }
  const audio = audioTelemetry(result);
  const card = telemetry ? await board.get(result.taskId) : undefined;
  await telemetry?.record({
    type: "result",
    taskId: result.taskId,
    agentId: result.agentId,
    actualCost: result.actualCost,
    harnessId: result.harnessId,
    ...(card ? { principalId: cardPrincipal(card) } : {}),
    ...(audio ? { audio } : {}),
    // A session-limit (429) reschedule, so the retrospective digest can
    // count them (docs/SDD-wissel-retro-podcast.md §3.1).
    ...(result.retryAfter ? { retryAfter: result.retryAfter } : {}),
    // Token use and whether it resumed a cut-off session, for `bun run
    // usage:report` (docs/proposal-agent-run-efficiency.md items 1, 2).
    ...(result.usage ? { usage: result.usage } : {}),
    ...(result.resumed ? { resumed: true } : {}),
    // Raw refusals and the Bash sandbox state of a claude-cli run, for
    // the write-tier sandbox target (docs/SDD-write-tier-sandbox.md).
    ...(result.denials !== undefined ? { denials: result.denials } : {}),
    ...(result.sandbox ? { sandbox: result.sandbox } : {}),
  });

  const agent = registry.get(result.agentId);

  // A detected session-limit (429) hit isn't a real failure — it's a
  // clock. Checked before the plain `!result.ok` branch below (a 429
  // result also carries `ok: false`) so it reschedules instead of
  // stranding the task on `failed` for a human to notice and manually
  // re-run — see runClaude/parseSessionLimitReset and
  // docs/SDD-pipeline-automation.md §3.2. A pipeline step comes back
  // the same way: sweep() hands it to resumePipelineStep once its
  // retryAfter passes (docs/SDD-pipelines.md §3.8).
  if (result.retryAfter) {
    // The session the limit cut off, so the retry resumes it instead of
    // starting over (TaskCard.resumeSessionId).
    await board.scheduleRetry(result.taskId, result.retryAfter, result.sessionId);
    return;
  }

  // A pipeline step's own done-vs-review decision — and, on failure,
  // whether the run it belongs to has now settled — is owned by the
  // pipeline definition, not this function's default tier-based policy
  // below. Detected off the *task*, not the result shape, so both a
  // clean pipeline-handoff success and a plain failure (no handoff
  // parsed at all) are caught here — see docs/SDD-pipelines.md §3.3/§4.
  const task = await board.get(result.taskId);
  if (task?.pipelineId !== undefined) {
    if (!pipelineCtx) {
      throw new Error(`finishResult: task ${task.id} is a pipeline step but no pipelineCtx was provided — only pipeline-runner.ts should ever produce a result for one`);
    }

    // Real finding from MCP orchestration subtask 7's integration proof:
    // a pipeline step's own result can carry `mcpApprovalRequest` (an
    // agent describing a blocked, approval-required MCP tool call — see
    // AgentDef.mcpAccess/the mcpApprovalRequest branch below, which this
    // mirrors) with `result.ok` still true. Before this fix, this
    // branch's own unconditional `board.move(task.id, result.ok ? "done"
    // : "failed")` ran first and landed such a step straight on "done" —
    // silently succeeding instead of surfacing the approval gate, the
    // exact failure mode docs/SDD-mcp-orchestration.md §6 Subtask 7 named
    // as a real composition question subtask 3 never had reason to test
    // against the pipeline engine. Checked first, same priority order as
    // the non-pipeline path's own mcpApprovalRequest branch a few lines
    // down: the step hasn't actually settled (done/failed) in this case,
    // it's parked on a human decision exactly like a non-pipeline task in
    // the same state (see TaskCard.pendingMcpApproval). No call to
    // handlePipelineStepResult — there's nothing to advance until a human
    // resolves it via `POST /tasks/:id/mcp-approval/{approve,deny}`, and
    // that endpoint spawns a standalone follow-up task, never a
    // resumption of this run (see its own doc comment) — the same v1
    // limitation named in §3.5, now also true for a pipeline step.
    if (result.mcpApprovalRequest !== undefined) {
      await board.requestMcpApproval(task.id, result.mcpApprovalRequest);
      return;
    }

    await board.move(task.id, result.ok ? "done" : "failed");
    await handlePipelineStepResult(board, registry, task, result, { ...pipelineCtx, telemetry, memoryPath });
    return;
  }

  if (!result.ok) {
    await board.move(result.taskId, "failed");
    return;
  }

  // An mcp-approval-request takes this result straight to the human
  // queue via Board.requestMcpApproval, regardless of agent.tier — a
  // readonly-tier agent with a pending-approval MCP grant and zero file
  // access still needs this stop (see AgentDef.mcpAccess's own doc
  // comment: tier stays "file/bash blast radius," MCP approval is a
  // completely orthogonal gate). Checked ahead of verdict/subtaskPlan:
  // a described-but-blocked call needs a human's decision before
  // anything else about this result matters. A vanished task (deleted
  // mid-run) has nothing left to move — recordResult above already
  // captured the request for history.
  if (result.mcpApprovalRequest !== undefined) {
    if (task) await board.requestMcpApproval(task.id, result.mcpApprovalRequest);
    return;
  }

  // A reviewer pass carries a verdict (see TaskResult.verdict) — that
  // entirely bypasses the tier-based done/review split below, since a
  // reviewer is readonly-tier and would otherwise land straight on
  // `done` the same as any other read-only success, silently dropping
  // the verdict on the floor.
  if (result.verdict !== undefined) {
    await handleReviewVerdict(board, registry, result, runner);
    return;
  }

  // A planner pass carries a subtask plan (see TaskResult.subtaskPlan) —
  // same reasoning as the verdict branch above: the planner is
  // readonly-tier and would otherwise land straight on `done` the same
  // as any other read-only success, silently dropping the decomposition
  // on the floor instead of turning it into real cards.
  if (result.subtaskPlan !== undefined) {
    // A vanished task (deleted mid-run) has nothing left to spawn
    // subtasks under — recordResult above already captured the plan for
    // history; there's no card left to move or attach children to.
    if (task) await spawnSubtasksFromPlan(board, task, result.subtaskPlan);
    return;
  }

  // The memory-curation hook: reads the agent's own declared `outputs`
  // contract (agents/manifest.yaml), never a hardcoded agent id — a
  // future second memory-writing agent gets this for free. Wholesale
  // replace, not append: memory-curator is handed the current file's own
  // contents as part of its input (see gatherSessionLessons,
  // src/core/memory-scheduler.ts) precisely so its own summary is
  // already deduped/consolidated against what's already there — see
  // docs/SDD-memory-curator.md §9.
  if (agent?.outputs.includes("memory-entries")) {
    await writeMemoryLessons(memoryPath, result.summary);
  }

  if (agent?.tier !== "write") {
    await board.move(result.taskId, "done");
    return;
  }

  if (agent.handoffs?.includes("reviewer")) {
    // A vanished task (deleted mid-run) has nothing left to queue a
    // review for — recordResult above already captured the result for
    // history; there's no card left to move or spawn a follow-up from.
    if (task) {
      if (reviewGuardOn() && result.worktree) {
        const path = result.worktree.path;
        const decision = reviewGuardDecision({
          fingerprint: await worktreeDiffFingerprint(runner.runner, path),
          previous: await readReviewedFingerprint(runner.runner, path),
          pushbackCount: task.pushbackCount ?? 0,
        });
        if (decision === "no-diff") {
          // Nothing to review: a report-only card, or a run that changed
          // nothing. A reviewer can only push back on it, and no rework
          // can satisfy that, so it loops to the cap (7 Nov 2026: a
          // report-only review card was rerun 4 times with the same
          // feedback). The card goes to a human with its result instead.
          console.log(`review guard: ${task.id} left no changes in its worktree; no reviewer spawned`);
          await board.move(result.taskId, "review");
          return;
        }
        if (decision === "unchanged") {
          const lineageId = task.reviewLineageId ?? task.id;
          const history = await buildEscalationContext(board, lineageId);
          const note = `Escalated by the review guard: rework attempt ${task.pushbackCount} changed nothing since the last review, so another review would repeat the same verdict.`;
          await board.escalate(task.id, history ? `${history}\n\n${note}` : note);
          return;
        }
        const fingerprint = await worktreeDiffFingerprint(runner.runner, path);
        if (fingerprint) await writeReviewedFingerprint(runner.runner, path, fingerprint);
      }
      await board.move(result.taskId, "pending-review");
      await spawnReviewerTask(board, task, result, agent, runner);
    }
    return;
  }

  if (autoMergeAllowed(agent)) {
    const outcome = await tryAutoMerge(board, registry, result, runner);
    if (outcome === "landed") {
      await board.move(result.taskId, "done");
      return;
    }
    // A gate failure already went back as a pushback (or escalated):
    // the card is superseded, so it leaves "running" for review. A
    // conflict past the integrator cap escalated the card itself
    // (afterMergeAttempt); it stays escalated, not review.
    if (outcome === "escalated") return;
  }

  // Either no auto-merge exception applies, or it does but couldn't
  // complete cleanly (a real merge conflict, or the task itself is
  // gone) — falls back to the same human gate every other write-tier
  // success gets. Never silently drops a failed auto-merge attempt.
  await board.move(result.taskId, "review");
}

/**
 * Queues an automated reviewer pass for a write-tier success instead of
 * stopping for a human yet — see finishResult's `handoffs.includes
 * ("reviewer")` branch, the only caller. `reviewLineageId` is set to the
 * implementer task's own id when this is the first pass in a new
 * lineage, deliberately (not a random id): WriteExecutor/
 * CodexWriteExecutor key a pushback re-attempt's worktree off
 * `task.reviewLineageId ?? task.id`, so reusing the original task's own
 * id as the lineage id is what makes worktree reuse fall out for free,
 * with no separate id to keep in sync.
 *
 * `labels: ["review"]` is deliberate, not decorative: resolveHandoffAllowlist
 * restricts this follow-up's routing candidates to exactly the
 * implementer's declared handoffs (here, `["reviewer"]`), but the router
 * still requires a positive tag-overlap score to route with confidence
 * (see RuleStrategy) — zero labels or a label reviewer's own tags don't
 * contain would land this on `no-match` even though `reviewer` is the
 * only eligible candidate. `"review"` is one of reviewer's declared tags
 * in agents/manifest.yaml, so it always scores a confident match.
 *
 * `repo` points at the implementer's worktree, when it ran in one — the
 * whole reason the reviewer's own read-only run (ReadOnlyExecutor spawns
 * `claude` with `cwd: task.repo`) actually sees the diff under review
 * instead of the original repo's unrelated working tree.
 *
 * `implementerAgent.reviewTarget === "tool-calls"` is the one branch off
 * today's behavior: a tool-calling run has no worktree/file-change state
 * for the reviewer to discover on its own (no `repo`, no diff), so the
 * transcript (`formatMcpTranscript`) is embedded directly into the
 * review task's body instead. Every other agent (`reviewTarget`
 * undefined, or `"diff"`) gets a byte-identical body to today — see
 * docs/SDD-mcp-orchestration.md §3.4.
 */
/** Added to every review of a worktree. */
export const REVIEW_WORKTREE_NOTE =
  '\n\n---\nReview the worktree as it is: committed and uncommitted changes alike (git diff against the base, plus untracked files). Uncommitted changes are expected, because Wissel commits the worktree when it lands the card. Never ask for a commit, and never count "not committed" as a finding.';

async function spawnReviewerTask(board: Board, implementerTask: TaskCard, result: TaskResult, implementerAgent: AgentDef, runner?: CommandRunner | MergeContext): Promise<void> {
  const reviewLineageId = implementerTask.reviewLineageId ?? implementerTask.id;
  const reviewed =
    implementerAgent.reviewTarget === "tool-calls" && result.mcpCalls
      ? `${implementerTask.body}\n\n---\nTool calls made:\n${formatMcpTranscript(result.mcpCalls)}`
      : implementerTask.body;
  // What the implementer was refused, so the reviewer can name the grant
  // a required change needs (the verdict's `grants`) instead of pushing
  // back for work that can't be done without it (2026-10-11: "Wissel app
  // 5/6" looped 5 rounds on a fixture script it was never allowed to run).
  const refused = result.permissionDenials?.length
    ? `${reviewed}\n\n---\nThe implementer was refused only these commands on this attempt: ${result.permissionDenials.join(", ")}. Its other commands ran normally; do not conclude that nothing ran.`
    : reviewed;
  // The implementer's changes are usually uncommitted: Wissel commits the
  // worktree itself when it lands the card (stageChangedPaths, explicit
  // paths). Reviewers kept asking for a commit the implementer can't make
  // (2026-11-28: S5 of the Settings tab looped five rounds on it).
  const body = result.worktree ? `${refused}${REVIEW_WORKTREE_NOTE}` : refused;
  const common = {
    labels: ["review"],
    repo: result.worktree?.path ?? implementerTask.repo,
    parentTaskId: implementerTask.id,
    reviewLineageId,
    pushbackCount: 0,
    // The review belongs to the same work, in the round it reviews
    // (docs/SDD-coordinator.md §3.3).
    ...(implementerTask.key ? { key: implementerTask.key } : {}),
    round: roundOf(implementerTask),
    // The review belongs to the card's workstream too.
    ...(implementerTask.workstreamId ? { workstreamId: implementerTask.workstreamId } : {}),
    // A review stays on the account and branch of the card it reviews:
    // before this, a review card was created unpinned and could run on
    // any enabled account.
    ...inheritedPlacement(implementerTask),
  };
  // A review tier (docs/SDD-coordinator.md §4.6) names the reviewers:
  // one review card each, on its own model and mode. Several reviewers
  // share a panel id, and the verdict waits for all of them.
  const review = implementerTask.repo && runner ? await toMergeContext(runner).reviewPolicyFor?.(implementerTask.repo).catch(() => undefined) : undefined;
  const tier = tierFor(review?.policy, implementerTask);
  if (!tier) {
    await board.create({ title: `Review: ${implementerTask.title}`, body, ...common });
    return;
  }
  const coderModel = implementerTask.model ?? implementerAgent.costProfile?.model;
  const panel = tier.reviewers.length > 1 ? randomUUID() : undefined;
  for (const [i, spec] of tier.reviewers.entries()) {
    const chosen = reviewerModel(spec, coderModel, review?.policy?.otherModels);
    const seat = { index: i + 1, of: tier.reviewers.length };
    await board.create({
      title: seat.of > 1 ? `Review ${seat.index}/${seat.of}: ${implementerTask.title}` : `Review: ${implementerTask.title}`,
      body: reviewerBody(body, spec, chosen.note, seat),
      ...common,
      ...(chosen.model ? { model: chosen.model } : {}),
      review: { tier: tier.id, mode: spec.mode, ...(panel ? { panel } : {}) },
    });
  }
}

/**
 * Turns a planner's own decomposition (see TaskResult.subtaskPlan) into
 * real cards — the whole point of the structured-output contract: the
 * planner stays readonly/plan-mode with zero write access, and this
 * deterministic code (not the LLM) is what actually calls
 * `board.create()`, mirroring by hand what used to require a human
 * reading the planner's prose and creating each card themselves.
 *
 * Moves the planner task to `done` first — its job ends the moment it
 * reports a plan, same as a reviewer task's job ends the moment it
 * reports a verdict (see handleReviewVerdict). Then walks `plan` in
 * array order, creating each item via `board.create()` with
 * `parentTaskId` pointing at the planner task (so a later
 * `wireAutoIntegrator` pass, and any human browsing the board, can see
 * the whole decomposition as one group) and `dependsOn` resolved against
 * the ids actually generated for earlier items *in this same call* — the
 * `createdIds[item.dependsOnIndex]` lookup is safe unguarded because
 * parseSubtaskPlan already rejected any `dependsOnIndex` that isn't a
 * valid earlier index before this ever runs. No further event/log beyond
 * `board.create()`'s own `task.created` event is needed — the same as
 * spawnReviewerTask/spawnPushbackImplementer above, neither of which logs
 * separately either; the board event is what already surfaces every
 * creation to SSE listeners and the board UI.
 */
async function spawnSubtasksFromPlan(board: Board, plannerTask: TaskCard, plan: SubtaskPlanItem[]): Promise<void> {
  await board.move(plannerTask.id, "done");

  const createdIds: string[] = [];
  for (const item of plan) {
    const dependsOn = item.dependsOnIndex !== undefined ? [createdIds[item.dependsOnIndex]!] : undefined;
    const created = await board.create({
      title: item.title,
      body: item.body,
      labels: item.labels,
      repo: plannerTask.repo,
      parentTaskId: plannerTask.id,
      dependsOn,
      ...inheritedPlacement(plannerTask),
    });
    createdIds.push(created.id);
  }
}

/**
 * Everything that happens once an automated reviewer pass reports back
 * — the only place `TaskResult.verdict` is ever read. Always marks the
 * reviewer task itself `done` first (its job, unlike the implementer's,
 * ends the moment it reports a verdict either way), then either resumes
 * the implementer task's own done-vs-review decision (approve), spawns a
 * pushback re-attempt (changes_requested, under the limit), or escalates
 * to a human (changes_requested, at the limit) — see resumeAfterApproval,
 * spawnPushbackImplementer, and the escalation branch below respectively.
 */
async function handleReviewVerdict(board: Board, registry: Registry, result: TaskResult, runner: CommandRunner | MergeContext): Promise<void> {
  const reviewerTask = await board.get(result.taskId);
  if (!reviewerTask) return; // vanished mid-run — nothing left to resolve

  await board.move(reviewerTask.id, "done");
  await resumeAfterReviewVerdict(board, registry, reviewerTask, result, runner);
}

/** Every outcome `resumeAfterReviewVerdict`/`resumeAfterApproval` can
 *  leave a card in. `"unresolved"` is the one crash-recovery-only
 *  outcome (see resumeAfterApproval's own doc comment) — the live path
 *  (handleReviewVerdict, just above) can never actually produce it,
 *  since it always calls this with a worktree branch that was only ever
 *  just created, never already merged. `"no-op"` covers a reviewer or
 *  implementer task that vanished (deleted) mid-flight — nothing left to
 *  resolve either way. */
export type ReviewVerdictOutcome = "done" | "review" | "unresolved" | "pushback" | "escalated" | "no-op" | "waiting";

/** Panels whose combined verdict is being acted on: the last two
 *  reviewers can report together, and only one of them acts. */
const resolvingPanels = new Set<string>();

/**
 * Everything `handleReviewVerdict` does once its reviewer task is
 * already marked `done` — split out so `src/core/crash-recovery.ts`'s
 * startup reconciliation (see docs/SDD-crash-recovery.md's interrupted-
 * review-verdict section) can re-drive exactly this same
 * approve/pushback/escalate decision for a reviewer that reached `done`
 * with a recorded verdict just before a crash, instead of a parallel
 * copy of this logic. `reviewerTask` is assumed already `done` by the
 * time this runs — the live caller just moved it there; the recovery
 * caller finds it already there from before the crash.
 */
export async function resumeAfterReviewVerdict(
  board: Board,
  registry: Registry,
  reviewerTask: TaskCard,
  result: TaskResult,
  runner: CommandRunner | MergeContext,
): Promise<ReviewVerdictOutcome> {
  if (!reviewerTask.parentTaskId) return "no-op";
  const implementerTask = await board.get(reviewerTask.parentTaskId);
  if (!implementerTask) return "no-op"; // the implementer task it was reviewing is gone

  // A panel of reviewers (§4.6): act once, when the last one reports, on
  // their combined verdict.
  const panelId = reviewerTask.review?.panel;
  if (panelId) {
    if (resolvingPanels.has(panelId)) return "no-op";
    resolvingPanels.add(panelId);
    try {
      const panel = (await board.list()).filter((c) => c.parentTaskId === implementerTask.id && c.review?.panel === panelId);
      if (panel.some((c) => c.status !== "done" && c.status !== "failed")) return "waiting";
      // Another reviewer's report already acted on this round: the card
      // left pending-review, or a fix round superseded it.
      if (implementerTask.status !== "pending-review" || implementerTask.supersededBy) return "no-op";
      const results = await Promise.all(
        panel.map(async (c, i) => {
          const r = c.id === reviewerTask.id ? result : await board.getResult(c.id);
          const label = `Reviewer ${i + 1}${c.review?.mode === "adversarial" ? " (adversarial)" : ""}${c.model ? `, ${c.model}` : ""}`;
          // A reviewer that failed counts as asking for changes, with why.
          const settled: TaskResult = r?.verdict ? r : { taskId: c.id, agentId: "reviewer", ok: false, summary: r?.summary ?? "no result", verdict: "changes_requested", reviewFeedback: `This reviewer did not finish (${(r?.summary ?? "no result").slice(0, 300)}), so the panel can't approve.` };
          return { label, result: settled };
        }),
      );
      result = { ...result, ...combineVerdicts(results) };
      return await resumeAfterCombinedVerdict(board, registry, reviewerTask, implementerTask, result, runner);
    } finally {
      resolvingPanels.delete(panelId);
    }
  }
  return resumeAfterCombinedVerdict(board, registry, reviewerTask, implementerTask, result, runner);
}

async function resumeAfterCombinedVerdict(
  board: Board,
  registry: Registry,
  reviewerTask: TaskCard,
  implementerTask: TaskCard,
  result: TaskResult,
  runner: CommandRunner | MergeContext,
): Promise<ReviewVerdictOutcome> {
  // The project's review policy (docs/SDD-coordinator.md §4.6). Without
  // one, everything below behaves exactly as before.
  const review = implementerTask.repo ? await toMergeContext(runner).reviewPolicyFor?.(implementerTask.repo).catch(() => undefined) : undefined;
  const policy = review?.policy;
  const blockedBy = result.verdict === "approve" ? blockingFindings(result.reviewSeverity, policy?.blocks) : undefined;
  if (blockedBy) {
    result = { ...result, verdict: "changes_requested", reviewFeedback: `${result.reviewFeedback ?? ""}\n\nThe reviewer approved, but the project's review policy blocks ${blockedBy}: fix ${blockedBy === "1 finding" ? "it" : "them"} before this can merge.`.trim() };
  }

  if (result.verdict === "approve") {
    await carryForward(board, implementerTask, result, policy, toMergeContext(runner));
    // A re-review of a delivered PR (§4.7) merges nothing: its PASS makes
    // the head it reviewed the PR's reviewed head, so it may be armed. A
    // FAIL goes on below as any review does: a fix round on the same
    // branch, which is reviewed and delivered again.
    const rr = reviewerTask.review?.reReview;
    if (rr) {
      if (implementerTask.pr && implementerTask.pr.head === rr.to) await toMergeContext(runner).recordPullRequest?.(implementerTask.id, { ...implementerTask.pr, reviewedHead: rr.to });
      return "done";
    }
    return resumeAfterApproval(board, registry, implementerTask, runner);
  }

  // The reviewer says the work needs commands the implementer was
  // refused: another round can't do it, a human grant can. Escalate now
  // with the grants offered as one-click "Grant and retry", instead of
  // pushing back until the round limit (docs/proposal-agent-run-
  // efficiency.md item 3).
  const { grants, invalid } = grantsToSuggest(result.reviewGrants, implementerTask, await allowedForCard(implementerTask, toMergeContext(runner)));
  if (grants.length > 0) {
    const lineageId = implementerTask.reviewLineageId ?? implementerTask.id;
    const history = await buildEscalationContext(board, lineageId);
    const note =
      `Needs a grant: the reviewer says the next attempt needs ${grants.join(", ")}, which the implementer can't run. Grant and retry continues in the same worktree.` +
      (invalid.length ? ` Not offered, as grants are refused: ${invalid.join("; ")}.` : "");
    await board.escalate(implementerTask.id, history ? `${history}\n\n${note}` : note, grants);
    return "escalated";
  }

  const pushbackCount = implementerTask.pushbackCount ?? 0;
  const maxRounds = tierFor(policy, implementerTask)?.maxRounds ?? policy?.maxRounds ?? MAX_PUSHBACKS;
  const lineageId = implementerTask.reviewLineageId ?? implementerTask.id;
  if (pushbackCount >= maxRounds) {
    // At the cap the policy decides; "accept" hands the work to a human
    // to merge as it is, instead of escalating.
    if (policy?.atCap === "accept") {
      await board.move(implementerTask.id, "review");
      return "review";
    }
    const history = await buildEscalationContext(board, lineageId);
    // The history is empty when no reviewer in the lineage left
    // reviewFeedback (card adf63608 escalated with no reason), so the
    // note always says why it stopped.
    const note = (await pushbackCapNote(board, implementerTask, result, maxRounds)) + atCapNote(policy?.atCap);
    await board.escalate(implementerTask.id, history ? `${history}\n\n${note}` : note);
    return "escalated";
  }

  const feedback = { heading: "Reviewer feedback", text: result.reviewFeedback ?? "(reviewer requested changes but gave no feedback text)" };
  // A project fix-round template builds the next attempt's whole brief
  // from the full review text, never an excerpt. One whose required
  // placeholders come out empty (the pilot's empty fix brief) refuses
  // the round and escalates instead.
  if (review?.fixRoundTemplate) {
    const root = (await board.get(lineageId)) ?? implementerTask;
    const rendered = renderCardTemplate(
      review.fixRoundTemplate,
      { review: result.reviewFeedback, round: pushbackCount + 2, key: implementerTask.key, title: implementerTask.title, body: root.body, ticket: undefined },
      "fix-round",
    );
    if (!rendered.ok) {
      const history = await buildEscalationContext(board, lineageId);
      const note = `No fix round was started: ${rendered.error}.`;
      await board.escalate(implementerTask.id, history ? `${history}\n\n${note}` : note);
      return "escalated";
    }
    await spawnPushbackImplementer(board, implementerTask, reviewerTask.id, feedback, (refusedNote) => appendCardRules(`${rendered.body}${refusedNote}`, review.cardRules));
    return "pushback";
  }

  await spawnPushbackImplementer(board, implementerTask, reviewerTask.id, feedback);
  return "pushback";
}

/** A passing review's non-blocking findings, where the policy's
 *  carryForward says (§4.6). "ticket" comments on the workstream's
 *  ticket when the tracker allows it, else falls back to a card. The
 *  card is held (escalated, never started by the sweep): Retry starts it. */
export async function carryForward(board: Board, card: TaskCard, result: TaskResult, policy: ReviewPolicy | undefined, ctx: MergeContext): Promise<"none" | "ticket" | "card"> {
  const where = policy?.carryForward ?? "drop";
  const text = where === "drop" ? undefined : carryForwardText(result);
  if (!text) return "none";
  const heading = `Findings a passing review left on "${card.title}"${card.key ? ` (${card.key})` : ""}`;
  if (where === "ticket" && ctx.commentOnTicket) {
    try {
      if (await ctx.commentOnTicket(card, `${heading}:\n\n${text}`)) return "ticket";
    } catch (e) {
      console.error(`carry forward: ticket comment for ${card.id} failed: ${(e as Error).message}`);
    }
  }
  const followUp = await board.create({
    title: `Follow-up: ${card.title}`,
    body: `${heading}. They didn't block the merge; this card is for fixing them.\n\n${text}`,
    labels: [...new Set([...card.labels.filter((l) => l !== "review"), CARRY_FORWARD_LABEL])],
    ...(card.repo ? { repo: card.repo } : {}),
    parentTaskId: card.id,
    routedTo: CARRY_FORWARD_OWNER,
    ...(card.workstreamId ? { workstreamId: card.workstreamId } : {}),
    ...inheritedPlacement(card),
  });
  await board.escalate(followUp.id, `Held: findings a passing review carried forward${where === "ticket" ? " (the ticket couldn't take them: tracker writes are off or no ticket is set)" : ""}. Retry starts a card to fix them; close it to leave them.`);
  return "card";
}

/** Starts a re-review of a delivered card's PR (§4.7): the change from
 *  the reviewed head `from` to `to`. One at a time per card and head. */
export async function startReReview(board: Board, card: TaskCard, rr: { from: string; to: string; files: string[] }, worktreePath?: string): Promise<TaskCard | undefined> {
  const live = (await board.list()).find((t) => t.parentTaskId === card.id && t.review?.reReview?.to === rr.to && !t.archivedAt && t.status !== "done" && t.status !== "failed");
  if (live) return undefined;
  const whole = !rr.from || rr.from === rr.to;
  const scope = whole
    ? `Review the PR's whole change: what this branch adds on top of main (\`git diff $(git merge-base HEAD origin/main) HEAD\`).`
    : `It was reviewed and passed at ${rr.from.slice(0, 12)}. It is now at ${rr.to.slice(0, 12)}, after main was merged in${rr.files.length ? `, and the merge changed these files beyond what main brought: ${rr.files.join(", ")}` : ""}. Review only that change (\`git show --cc ${rr.to.slice(0, 12)}\` for a merge, \`git diff ${rr.from.slice(0, 12)} ${rr.to.slice(0, 12)}${rr.files.length ? ` -- ${rr.files.join(" ")}` : ""}\`), not the whole PR again.`;
  return board.create({
    title: `Re-review: ${card.title}`,
    body: `A re-review of PR${card.pr ? ` #${card.pr.number}` : ""} for "${card.title}". ${scope}\n\nPASS lets the PR be armed at this head; FAIL starts a fix round on the same branch.\n\n---\nThe card's brief:\n\n${card.body}`,
    labels: ["review"],
    repo: worktreePath ?? card.repo,
    parentTaskId: card.id,
    reviewLineageId: card.reviewLineageId ?? card.id,
    pushbackCount: 0,
    ...(card.key ? { key: card.key } : {}),
    round: roundOf(card),
    ...inheritedPlacement(card),
    review: { ...(card.review?.tier ? { tier: card.review.tier } : {}), reReview: rr },
  });
}

export const CARRY_FORWARD_LABEL = "carry-forward";
/** Set as routedTo so the sweep never routes a held follow-up. */
export const CARRY_FORWARD_OWNER = "wissel-carry-forward";

/** "2 HIGH findings" when the counts include a severity the policy
 *  blocks, else undefined. */
export function blockingFindings(severity: ReviewSeverity | undefined, blocks: ReviewPolicy["blocks"]): string | undefined {
  if (!severity || !blocks?.length) return undefined;
  const parts: string[] = [];
  if (blocks.includes("HIGH") && severity.high > 0) parts.push(`${severity.high} HIGH`);
  if (blocks.includes("MED") && severity.med > 0) parts.push(`${severity.med} MED`);
  else if (blocks.includes("MED-with-scenario") && (severity.medWithScenario ?? 0) > 0) parts.push(`${severity.medWithScenario} MED with a failing scenario`);
  if (parts.length === 0) return undefined;
  const total = (blocks.includes("HIGH") ? severity.high : 0) + (blocks.includes("MED") ? severity.med : blocks.includes("MED-with-scenario") ? (severity.medWithScenario ?? 0) : 0);
  return total === 1 ? "1 finding" : `${parts.join(" and ")} findings`;
}

/** What the escalation adds for the policy's atCap. */
function atCapNote(atCap: ReviewPolicy["atCap"]): string {
  if (atCap === "spec-question") return "\nThe project's review policy treats this as a question about the spec: the brief likely leaves a decision open. Answer it in the card, then retry.";
  if (atCap === "ask-decider") return "\nThe project's review policy asks a decider at the cap; until deciders exist (docs/SDD-coordinator.md §4.13), that is you.";
  return "";
}

/** The pushback cap: a lineage gets this many re-attempts, whether a
 *  reviewer or the merge gate sent them back, then escalates. */
export const MAX_PUSHBACKS = 5;

/**
 * Opt-in review guard (`WISSEL_REVIEW_GUARD=1`, off by default so existing
 * lineages behave as before): before a write-tier result is handed to the
 * reviewer, look at what it actually changed in its worktree.
 */
export function reviewGuardOn(env?: Record<string, string | undefined>): boolean {
  // No `env`: the live `reviewGuard` setting (src/core/live-flags.ts) when
  // the board registered one, else process.env.
  if (!env) {
    const live = liveFlag("reviewGuard");
    if (live !== undefined) return live;
  }
  return ["1", "true", "on", "yes"].includes(((env ?? process.env).WISSEL_REVIEW_GUARD ?? "").trim().toLowerCase());
}

export type ReviewGuardDecision = "review" | "no-diff" | "unchanged";

/**
 * `no-diff`: the worktree holds no change, so there is nothing to review.
 * `unchanged`: a rework (pushbackCount > 0) whose diff is byte-identical
 * to what the last review saw; another review would repeat its verdict.
 * `review`: anything else. A first attempt is always reviewed when it has
 * a diff, even if a stale marker happens to match.
 */
export function reviewGuardDecision(input: { fingerprint: string | null; previous: string | undefined; pushbackCount: number }): ReviewGuardDecision {
  if (input.fingerprint === null) return "no-diff";
  if (input.pushbackCount > 0 && input.previous === input.fingerprint) return "unchanged";
  return "review";
}

/** Why a reviewer pushback-cap escalation stopped, plus the last thing
 *  the run said: the reviewer's own summary, else the implementer's last
 *  result summary. Never empty. */
async function pushbackCapNote(board: Board, implementerTask: TaskCard, reviewerResult: TaskResult, cap: number = MAX_PUSHBACKS): Promise<string> {
  const rounds = (implementerTask.pushbackCount ?? 0) + 1;
  const reason = cap === MAX_PUSHBACKS ? `Escalated: the reviewer requested changes ${rounds} times (cap MAX_PUSHBACKS=${MAX_PUSHBACKS}) without the work landing.` : `Escalated: the reviewer requested changes ${rounds} times (the project's review policy allows ${cap} rounds) without the work landing.`;
  if (reviewerResult.summary.trim()) return `${reason}\nLast reviewer verdict: ${reviewerResult.summary.trim()}`;
  const implementerSummary = (await board.getResult(implementerTask.id))?.summary.trim();
  if (implementerSummary) return `${reason}\nLast implementer result: ${implementerSummary}`;
  return reason;
}

/**
 * A merge-gate failure (mergeTaskWorktree's `gate-failed`) goes back
 * through the same pushback loop a reviewer's changes_requested does:
 * same lineage, same worktree, the same MAX_PUSHBACKS cap counted on the
 * same `pushbackCount`. No second retry mechanism. The feedback is the
 * failing command and the tail of its output (GateReport.feedback).
 *
 * The re-attempt hangs off this attempt's reviewer card when there is
 * one (so it routes exactly as a reviewer pushback would), else off the
 * attempt's own parent. Used by the auto-merge path (tryAutoMerge) and
 * the board's Merge button (board-actions.ts mergeTask).
 */
export async function pushBackGateFailure(board: Board, implementerTask: TaskCard, feedback: string): Promise<"pushback" | "escalated"> {
  const lineageId = implementerTask.reviewLineageId ?? implementerTask.id;
  if ((implementerTask.pushbackCount ?? 0) >= MAX_PUSHBACKS) {
    const history = await buildEscalationContext(board, lineageId);
    const note = `The merge gate failed after ${MAX_PUSHBACKS} re-attempts; nothing landed.\n\n${feedback}`;
    await board.escalate(implementerTask.id, history ? `${history}\n\n${note}` : note);
    return "escalated";
  }
  const lineage = await board.getLineage(lineageId);
  const reviewer = lineage.filter((c) => c.routedTo === "reviewer" && c.parentTaskId === implementerTask.id).pop();
  await spawnPushbackImplementer(board, implementerTask, reviewer?.id ?? implementerTask.parentTaskId, { heading: "Merge gate feedback", text: feedback });
  return "pushback";
}

/**
 * An approved review resumes exactly the done-vs-review policy
 * finishResult would have applied to the implementer's own success, had
 * it not been deferred into `pending-review` to wait for this — same
 * autoMerge + trustLevel: "high" fast path, same worktree-merge
 * mechanics (tryAutoMerge), same fallback to `review` for a human. Reads
 * the implementer's own recorded result (for its `worktree`, if any) and
 * its routed agent (for `autoMerge`/`trustLevel`) rather than re-deriving
 * either from the reviewer's result, which carries neither.
 *
 * Idempotent against a crash that already ran the real git merge to
 * completion before stopping (src/core/crash-recovery.ts's interrupted-
 * review-verdict reconciliation is the only caller that can ever
 * actually hit this): before calling `tryAutoMerge`, checks whether
 * `originalResult.worktree`'s own branch is already merged
 * (`determineWorktreeMergeState`). Already merged — crash landed between
 * `mergeTaskWorktree` finishing and this function's own `board.move` —
 * skips straight to `done` (running `removeTaskWorktree`'s own cleanup
 * first, in case the crash also landed before *that*), never re-running
 * `git merge`. Unprovable (worktree and branch both gone, no matching
 * merge commit in history either — a discarded worktree looks identical
 * to this from the outside) — returns `"unresolved"` rather than
 * guessing; the card stays exactly as found for a human. On the live
 * path this gate is always `"not-merged"`: a reviewer verdict only ever
 * reaches this function once, with a worktree branch that was only ever
 * just created, never already merged — so this costs two extra cheap
 * `git` calls there and changes nothing else.
 *
 * A merge gate failure (mergeTaskWorktree's `gate-failed`) goes back as
 * a pushback, or escalates at the cap — see pushBackGateFailure.
 */
export async function resumeAfterApproval(
  board: Board,
  registry: Registry,
  implementerTask: TaskCard,
  runnerOrMerge: CommandRunner | MergeContext,
): Promise<ReviewVerdictOutcome> {
  const merge = toMergeContext(runnerOrMerge);
  const agent = implementerTask.routedTo ? registry.get(implementerTask.routedTo) : undefined;
  const originalResult = await board.getResult(implementerTask.id);

  if (autoMergeAllowed(agent) && originalResult?.worktree) {
    const mergeState = await determineWorktreeMergeState(implementerTask.repo!, originalResult.worktree, implementerTask, merge.runner, originalResult.mergedSha);
    if (mergeState === "unknown") return "unresolved";
    if (mergeState === "merged") {
      await removeTaskWorktree(implementerTask.repo!, originalResult.worktree, merge.runner);
      await board.move(implementerTask.id, "done");
      return "done";
    }
  }

  if (autoMergeAllowed(agent) && originalResult) {
    const outcome = await tryAutoMerge(board, registry, originalResult, merge);
    if (outcome === "landed") {
      await board.move(implementerTask.id, "done");
      return "done";
    }
    if (outcome === "pushback" || outcome === "escalated") return outcome;
  }

  await board.move(implementerTask.id, "review");
  return "review";
}

/** True when a refusal key ("Bash: bun install", see
 *  summarizeDenials) is covered by one of `grants` ("Bash(bun
 *  install:*)"): the same command, or one is a word-prefix of the other. */
export function deniedKeyGranted(key: string, grants: string[]): boolean {
  if (!key.startsWith("Bash: ")) return false;
  const cmd = key.slice("Bash: ".length);
  return grants.some((g) => {
    const m = /^Bash\((.*?)(?::\*)?\)$/.exec(g);
    if (!m) return false;
    const prefix = m[1]!;
    return cmd === prefix || cmd.startsWith(`${prefix} `) || prefix.startsWith(`${cmd} `);
  });
}

/** True when `grant` ("Bash(make fast)") is already covered by one of
 *  `allowed` rules: the same rule, or a "Bash(prefix:*)" rule whose
 *  prefix is a word-prefix of the grant's command. */
function grantAllowedBy(grant: string, allowed: string[]): boolean {
  const g = /^Bash\((.*?)(?::\*)?\)$/.exec(grant);
  if (!g) return false;
  const cmd = g[1]!;
  return allowed.some((rule) => {
    const m = /^Bash\((.*?)(:\*)?\)$/.exec(rule);
    if (!m) return false;
    const prefix = m[1]!;
    return m[2] ? cmd === prefix || cmd.startsWith(`${prefix} `) : cmd === prefix && !grant.endsWith(":*)");
  });
}

/** The allow rules a card's implementer already runs with, as WriteExecutor
 *  builds them: the project's verification.allowedTools (else the base
 *  list), the repo's own allow rules and the card's extra grants. */
async function allowedForCard(task: TaskCard, merge: MergeContext): Promise<string[]> {
  const verification = task.repo ? (await merge.settingsFor?.(task.repo))?.verification : undefined;
  const project = task.repo ? await readProjectAllowRules(task.repo) : { allowed: [] };
  return [...(verification?.allowedTools ?? DEFAULT_VERIFICATION.allowedTools), ...(task.extraAllowedTools ?? []), ...project.allowed];
}

/** The reviewer's grants worth offering: each one valid on its own
 *  (validateExtraAllowedTools) and not already on the card. `invalid`
 *  holds the refusal reason of every one that isn't valid. */
export function grantsToSuggest(reviewGrants: string[] | undefined, task: TaskCard, allowed: string[] = []): { grants: string[]; invalid: string[] } {
  const have = new Set([...(task.extraAllowedTools ?? []), ...allowed]);
  const grants: string[] = [];
  const invalid: string[] = [];
  for (const g of reviewGrants ?? []) {
    const v = validateExtraAllowedTools([g]);
    if (!v.ok) invalid.push(v.error);
    else if (!have.has(g) && !grantAllowedBy(g, [...have]) && !grants.includes(g)) grants.push(g);
  }
  return { grants, invalid };
}

/**
 * "Grant and retry" on a card escalated for a missing grant (or any
 * escalated card, with grants named by hand): adds `tools` (default:
 * the card's suggestedGrants) to the card's extraAllowedTools, then
 * starts the next attempt exactly as a review pushback would, from the
 * lineage's latest reviewer feedback. Same lineage, so the same
 * worktree and the work already done; unlike `/escalation/retry`, which
 * starts a fresh lineage off HEAD. Returns the new attempt, or a string
 * saying why it can't.
 */
export async function grantAndRetry(board: Board, task: TaskCard, tools?: string[]): Promise<TaskCard | string> {
  if (task.status !== "escalated") return "task is not escalated";
  const adding = tools ?? task.suggestedGrants ?? [];
  if (adding.length === 0) return "no grants to add: the card has no suggested grants, so name them in `tools`";
  const merged = validateExtraAllowedTools([...(task.extraAllowedTools ?? []), ...adding]);
  if (!merged.ok) return merged.error;

  const lineage = await board.getLineage(task.reviewLineageId ?? task.id);
  let reviewer: { card: TaskCard; result: TaskResult } | undefined;
  for (const card of lineage) {
    if (card.routedTo !== "reviewer" || card.parentTaskId !== task.id) continue;
    const result = await board.getResult(card.id);
    if (result?.reviewFeedback !== undefined) reviewer = { card, result };
  }
  if (!reviewer) return "no review of this attempt to continue from; use Retry instead";

  const granted = await board.setExtraAllowedTools(task.id, merged.tools);
  return await spawnPushbackImplementer(board, granted, reviewer.card.id, {
    heading: "Reviewer feedback",
    text: reviewer.result.reviewFeedback ?? "(reviewer requested changes but gave no feedback text)",
  });
}

/** A card the auto-chain may run: it belongs to a review lineage, so a
 *  human already started the work it follows (the first attempt) and what
 *  is queued is its review or the rework a reviewer asked for. */
export function isChainCard(task: Pick<TaskCard, "reviewLineageId" | "pipelineId">): boolean {
  return task.reviewLineageId !== undefined && task.pipelineId === undefined;
}

/** Where a derived card (a review, a planner subtask, an integrator) runs
 *  and lands: the account and branch its parent asked for. A card created
 *  by Wissel itself never went through POST /tasks, so without this it
 *  came back unpinned and on the repo's checked-out branch. */
export function inheritedPlacement(parent: Pick<TaskCard, "harnessOverride" | "mergeTarget">): Pick<TaskCard, "harnessOverride" | "mergeTarget"> {
  return {
    ...(parent.harnessOverride ? { harnessOverride: parent.harnessOverride } : {}),
    ...(parent.mergeTarget ? { mergeTarget: parent.mergeTarget } : {}),
  };
}

/**
 * Whether an approved review may land its card without a human click:
 * the agent declares `autoMerge: true` with `trustLevel: "high"`, AND the
 * global switch is on. `WISSEL_AUTO_MERGE=0` (or off/false/no) turns the
 * fast path off for every agent, so an approved card stops in `review`
 * for a human Merge. Unset keeps today's behaviour.
 * docs/SDD-merge-target.md.
 */
export function autoMergeSwitchOn(env?: Record<string, string | undefined>): boolean {
  // No `env`: the live `autoMerge` setting (src/core/live-flags.ts) when
  // the board registered one, else process.env.
  if (!env) {
    const live = liveFlag("autoMerge");
    if (live !== undefined) return live;
  }
  const v = ((env ?? process.env).WISSEL_AUTO_MERGE ?? "").trim().toLowerCase();
  return !(v === "0" || v === "off" || v === "false" || v === "no");
}

export function autoMergeAllowed(agent: Pick<AgentDef, "autoMerge" | "trustLevel"> | undefined, env?: Record<string, string | undefined>): boolean {
  return agent?.autoMerge === true && agent.trustLevel === "high" && autoMergeSwitchOn(env);
}

/**
 * The settings a card's re-attempt keeps: tool and directory grants, a
 * model or harness choice, an MCP override. Used by a review pushback
 * (spawnPushbackImplementer) and a human retry of an escalated card
 * (`POST /tasks/:id/escalation/retry`). Before 2026-10-10 both dropped
 * them, so a grant made for attempt 1 was gone from attempt 2 on.
 */
export function carriedCardSettings(task: TaskCard): Partial<Omit<TaskCard, "id" | "status">> {
  return {
    ...(task.extraAllowedTools?.length ? { extraAllowedTools: task.extraAllowedTools } : {}),
    ...(task.extraAllowedDirs?.length ? { extraAllowedDirs: task.extraAllowedDirs } : {}),
    ...(task.model ? { model: task.model } : {}),
    ...(task.harnessOverride ? { harnessOverride: task.harnessOverride } : {}),
    ...(task.mergeTarget ? { mergeTarget: task.mergeTarget } : {}),
    ...(task.mcpAccessOverride ? { mcpAccessOverride: task.mcpAccessOverride } : {}),
    ...(task.key ? { key: task.key } : {}),
    // A fix round stays in the card's workstream (docs/SDD-coordinator.md
    // §3.1): before this, every round after the first dropped out of it.
    ...(task.workstreamId ? { workstreamId: task.workstreamId } : {}),
  };
}

/**
 * A rejected review, under the pushback limit: creates the next
 * implementer attempt in the same lineage — same title/labels/repo,
 * `parentTaskId` pointing at the reviewer task (not the superseded
 * implementer task) so it inherits the reviewer's own declared handoffs
 * via resolveHandoffAllowlist, `pushbackCount` incremented, and the
 * reviewer's feedback appended to the body as a clearly delimited,
 * cumulative section (attempt N's body carries every prior round's
 * feedback too, not just the latest) — then marks the superseded card
 * with `supersededBy`, never touching its `status` or repurposing
 * `failed` (see TaskCard.supersededBy — this isn't a real failure, and
 * conflating the two would skew failure-rate metrics for something
 * that's actually the system working as designed).
 *
 * `parentTaskId` is the reviewer card for a reviewer pushback; a merge
 * gate pushback (pushBackGateFailure) passes the same when the attempt
 * had one. `feedback.heading` names who sent it back.
 */
async function spawnPushbackImplementer(
  board: Board,
  implementerTask: TaskCard,
  parentTaskId: string | undefined,
  feedback: { heading: string; text: string },
  /** Builds the whole body instead (a project fix-round template), given
   *  the refused-commands note. */
  bodyFrom?: (refusedNote: string) => string,
): Promise<TaskCard> {
  const newPushbackCount = (implementerTask.pushbackCount ?? 0) + 1;
  const reviewLineageId = implementerTask.reviewLineageId ?? implementerTask.id;
  // What this attempt was refused (TaskResult.permissionDenials), so the
  // next one doesn't spend its turn retrying it. 2026-10-10: "Wissel app
  // 1/6" was refused `bun install` five rounds running without knowing.
  // A refusal the card has since been granted (Grant and retry) is
  // announced as allowed now, not as one to avoid.
  const denied = (await board.getResult(implementerTask.id))?.permissionDenials ?? [];
  const nowGranted = denied.filter((key) => deniedKeyGranted(key, implementerTask.extraAllowedTools ?? []));
  const refused = denied.filter((key) => !nowGranted.includes(key));
  const refusedNote =
    (refused.length > 0
      ? `\n\nRefused on the last attempt: ${refused.join(", ")}. Don't retry these: they need a grant on the card (POST /tasks/:id/allowed-tools). Do everything else, and say plainly which checks you couldn't run.`
      : "") + (nowGranted.length > 0 ? `\n\nRefused on the last attempt and granted since, so run them now: ${nowGranted.join(", ")}.` : "");
  const body = bodyFrom ? bodyFrom(refusedNote) : `${implementerTask.body}\n\n---\n${feedback.heading} (attempt ${newPushbackCount}):\n${feedback.text}${refusedNote}`;

  const nextAttempt = await board.create({
    title: implementerTask.title,
    body,
    labels: implementerTask.labels,
    repo: implementerTask.repo,
    parentTaskId,
    reviewLineageId,
    pushbackCount: newPushbackCount,
    round: newPushbackCount + 1,
    ...carriedCardSettings(implementerTask),
    // The tier stays with the work across rounds (docs/SDD-coordinator.md §4.6).
    ...(implementerTask.review?.tier ? { review: { tier: implementerTask.review.tier } } : {}),
  });

  await board.setSupersededBy(implementerTask.id, nextAttempt.id);
  return nextAttempt;
}

/**
 * The full, ordered history of reviewer feedback across a lineage,
 * each entry labeled with its attempt number — what a human reads
 * instead of replaying every TaskCard in the chain by hand once a task
 * escalates. Walks `getLineage` (every card sharing this lineage id, in
 * creation order) filtered to the reviewer cards specifically, and reads
 * each one's own recorded result for the feedback text it left behind.
 */
async function buildEscalationContext(board: Board, reviewLineageId: string): Promise<string> {
  const lineage = await board.getLineage(reviewLineageId);
  const entries: string[] = [];
  let attempt = 1;
  for (const card of lineage) {
    if (card.routedTo !== "reviewer") continue;
    const result = await board.getResult(card.id);
    if (result?.reviewFeedback === undefined) continue;
    entries.push(`Attempt ${attempt}: ${result.reviewFeedback}`);
    attempt++;
  }
  return entries.join("\n\n");
}

/** How an unattended merge attempt ended for the card: `landed` (safe
 *  to move to done), `pushback`/`escalated` (the gate failed and the
 *  pushback loop took it; see pushBackGateFailure), or `review` (any
 *  other miss: a human looks). */
export type AutoMergeOutcome = "landed" | "pushback" | "escalated" | "review";

/** `landed` only when the write-tier success is actually safe to land on
 *  `done` unattended: no worktree to merge (nothing to reconcile — e.g.
 *  an external report with no local execution behind it), or a worktree
 *  that really landed through the merge path (mergeTaskWorktree, same as
 *  a human clicking Merge — never a bare status change masquerading as
 *  one).
 *
 *  A fresh conflict (outcome `conflict`, now left in the worktree, never
 *  in task.repo) is the one moment docs/SDD-crash-recovery.md §3.3
 *  identifies as safe to attempt automatic resolution in — see
 *  maybeSpawnConflictIntegrator below — so it's fired here, right where
 *  the conflict is first discovered. Only for a conflict: a
 *  blocked-local-changes, head-moved or error result isn't one, and an
 *  integrator can't fix it. */
async function tryAutoMerge(board: Board, registry: Registry, result: TaskResult, merge: MergeContext): Promise<AutoMergeOutcome> {
  if (!result.worktree) return "landed";
  const task = await board.get(result.taskId);
  if (!task) return "review";
  // A worktree only ever exists for a write-tier run, which requires
  // `repo` at creation time (see POST /tasks' validation) — never
  // reachable for a repo-less readonly task.
  const res = await mergeTaskWorktree(task.repo!, result.worktree, task, withConflictIntegratorCheck(board, merge), (sha) => board.recordMerge(task.id, sha));
  return afterMergeAttempt(board, registry, task, result.worktree, res);
}

/** Every conflict integrator card spawned for `task`
 *  (conflictIntegratorTitle + CONFLICT_LABEL), oldest first, whatever
 *  its status. One per conflict, so usually one; several once the repo
 *  moved again between conflicts (maybeSpawnConflictIntegrator). */
export async function conflictIntegratorCards(board: Board, task: Pick<TaskCard, "id">): Promise<TaskCard[]> {
  const title = conflictIntegratorTitle(task);
  return (await board.list()).filter((t) => t.title === title && t.labels.includes(CONFLICT_LABEL));
}

/** Whether `card`, a conflict integrator card, is for the conflict
 *  against `conflictHead`: its body's `conflict-head:` line names that
 *  sha. A card without the line (spawned before 2026-10-19, when the
 *  conflict wasn't recorded) matches every head: that is the old
 *  one-per-card rule, kept for those cards so one of them can never be
 *  spawned twice over. An unknown head (undefined) matches every card
 *  for the same reason. */
function forConflict(card: Pick<TaskCard, "body">, conflictHead: string | undefined): boolean {
  const recorded = conflictIntegratorHead(card);
  return recorded === undefined || conflictHead === undefined || recorded === conflictHead;
}

/** Whether `task`'s conflict integrator card for the conflict against
 *  `conflictHead` (the worktree's MERGE_HEAD) has finished: `review` or
 *  `done`. The merge path's second condition for committing a resolved
 *  conflict merge itself (worktree.ts finishResolvedMerge). An
 *  integrator for an earlier conflict of the same card, against another
 *  HEAD, is not this conflict's: it neither finishes nor blocks it, and
 *  the reason says so. Without a head (a caller from before the key
 *  existed), every card of the task counts, as before. */
export async function conflictIntegratorState(board: Board, task: Pick<TaskCard, "id">, conflictHead?: string): Promise<ConflictIntegratorState> {
  const all = await conflictIntegratorCards(board, task);
  if (all.length === 0) return { finished: false, reason: `no conflict integrator card ("${conflictIntegratorTitle(task)}") exists for this task` };
  const cards = all.filter((t) => forConflict(t, conflictHead));
  const finished = cards.find((t) => t.status === "review" || t.status === "done");
  if (finished) return { finished: true, cardId: finished.id };
  if (cards.length === 0) {
    const earlier = all.map((t) => t.id).join(", ");
    return {
      finished: false,
      reason: `no conflict integrator card is for this conflict (HEAD ${shortSha(conflictHead!)}); the earlier ${all.length === 1 ? "one" : "ones"} (${earlier}) handled another HEAD`,
    };
  }
  const latest = cards[cards.length - 1]!;
  return { finished: false, reason: `the conflict integrator card ${latest.id} is ${latest.status}, not finished (review or done)` };
}

/** The merge context every caller with a board hands mergeTaskWorktree:
 *  `conflictIntegrator` answered from that board, unless the context
 *  already carries one (a test's own). */
export function withConflictIntegratorCheck(board: Board, context: CommandRunner | MergeContext): MergeContext {
  const merge = toMergeContext(context);
  if (merge.conflictIntegrator) return merge;
  return { ...merge, conflictIntegrator: (task, conflictHead) => conflictIntegratorState(board, task, conflictHead) };
}

/** What every merge caller does with a failed MergeResult: a gate
 *  failure goes back through the pushback loop, a conflict gets its
 *  integrator (one per conflicting HEAD, MAX_CONFLICT_INTEGRATORS per
 *  card), and a conflict past that cap escalates the card to a human.
 *  Shared by the auto-merge path and the board's Merge button
 *  (board-actions.ts mergeTask), so the two can't drift. */
export async function afterMergeAttempt(board: Board, registry: Registry, task: TaskCard, worktree: TaskWorktree, res: MergeResult): Promise<AutoMergeOutcome> {
  if (res.ok) return "landed";
  if (res.outcome === "gate-failed") return pushBackGateFailure(board, task, res.message);
  if (res.outcome === "conflict") {
    try {
      const spawn = await maybeSpawnConflictIntegrator(board, registry, task, worktree, res.message, res.conflictHead);
      if (spawn.action === "capped") {
        await escalateConflictCap(board, task, worktree, res.message, spawn.cardIds);
        return "escalated";
      }
    } catch (e) {
      console.error(`orchestrator: failed to check/spawn conflict integrator for ${task.id}: ${(e as Error).message}`);
    }
  }
  return "review";
}

/** The conflict cap's escalation: the card moves to `escalated` with an
 *  escalationContext saying a human must resolve this conflict in the
 *  worktree, after the lineage's reviewer history (as pushBackGateFailure
 *  does), so the board's escalation panel reads the same way. The Merge
 *  button still works on the card: a human resolves in the worktree,
 *  `git commit --no-edit`, Merge. */
async function escalateConflictCap(board: Board, task: TaskCard, worktree: TaskWorktree, conflictMessage: string, cardIds: string[]): Promise<void> {
  const history = await buildEscalationContext(board, task.reviewLineageId ?? task.id);
  const note = [
    `${MAX_CONFLICT_INTEGRATORS} conflict integrator cards (${cardIds.join(", ")}) have already been spawned for this card, one per conflict, and the repo's HEAD moved again: ` +
      `this merge conflicted once more and no further integrator is spawned. A human must resolve this conflict in the worktree ${worktree.path} ` +
      `(edit the files, stage them by name with \`git add -- <file>...\`, then \`git commit --no-edit\` there), then Merge again.`,
    "",
    conflictMessage,
  ].join("\n");
  await board.escalate(task.id, history ? `${history}\n\n${note}` : note);
}

/** Tag the auto-spawned conflict follow-up carries — the exact string
 *  "conflict" is also one of `integrator`'s own declared tags in
 *  agents/manifest.yaml (`tags: [merge, rebase, conflict, integration]`),
 *  and no other agent's tags include it, so a task labeled with only
 *  this one tag routes to `integrator` with full confidence (1/1 tag
 *  overlap, no tie). Reused below as the idempotency marker too. */
const CONFLICT_LABEL = "conflict";

/** Deterministic title for the conflict follow-up spawned under
 *  `originalTask` — with CONFLICT_LABEL, how `maybeSpawnConflict
 *  Integrator` and conflictIntegratorState find the card's integrators
 *  (see below), so it's built from `task.id` rather than `task.title`,
 *  which could in principle collide across two different tasks or
 *  change after the follow-up was created. Deliberately the same for
 *  every attempt on one card: the digest's lineage folding
 *  (wissel-digest.ts CONFLICT_TITLE) reads the task id off it, and the
 *  per-conflict key is the body's `conflict-head:` line, not the title. */
function conflictIntegratorTitle(originalTask: Pick<TaskCard, "id">): string {
  return `Resolve merge conflict: ${originalTask.id}`;
}

/** The one machine-readable line in a conflict integrator's body: the
 *  repo HEAD sha the merge conflicted against (MergeResult.conflictHead),
 *  which is the worktree's MERGE_HEAD while the conflict is unfinished.
 *  First line of the body, so a human sees it too. */
const CONFLICT_HEAD_LINE = /^conflict-head: ([0-9a-f]{40,64})$/m;

function conflictHeadLine(sha: string): string {
  return `conflict-head: ${sha}`;
}

/** The HEAD sha a conflict integrator card was spawned for, from its
 *  body's `conflict-head:` line; undefined for a card from before the
 *  line existed (2026-10-19). */
export function conflictIntegratorHead(card: Pick<TaskCard, "body">): string | undefined {
  return CONFLICT_HEAD_LINE.exec(card.body)?.[1];
}

/** Most conflict integrator cards one card gets, one per conflicting
 *  HEAD. A card whose merge conflicts against a fourth HEAD escalates
 *  instead (afterMergeAttempt): three conflicts in a row means the repo
 *  is moving under the card faster than integrators land it, and a human
 *  should look at the card rather than a fourth agent at the files. */
export const MAX_CONFLICT_INTEGRATORS = 3;

/** What maybeSpawnConflictIntegrator did. `exists`: a card for this
 *  same conflict (same HEAD, or an unknown one) is already there, any
 *  status. `capped`: MAX_CONFLICT_INTEGRATORS cards exist, none for this
 *  HEAD, so no card is created and the caller escalates. */
export type ConflictIntegratorSpawn =
  | { action: "spawned"; cardId: string; attempt: number }
  | { action: "exists"; cardId: string }
  | { action: "capped"; cardIds: string[] }
  | { action: "no-integrator-agent" };

function shortSha(sha: string): string {
  return sha.slice(0, 12);
}

/**
 * Auto-creates an `integrator`-routed follow-up, one per conflict, the
 * moment the merge path detects a *fresh* merge conflict — see
 * docs/SDD-crash-recovery.md §3.3 for why this specific moment (and
 * only this moment) is safe to auto-resolve in: nothing else has had a
 * chance to touch a conflict that didn't exist an instant ago, so
 * there's no risk of racing a human's own in-progress manual
 * resolution — unlike reacting to a conflict found lingering at an
 * arbitrary later startup (the separate dangling-merge *visibility*
 * work, which deliberately does not auto-resolve, for exactly that
 * reason).
 *
 * Deliberately does **not** set `parentTaskId` to `originalTask.id`,
 * even though that's the obvious-looking way to link the two cards.
 * `resolveHandoffAllowlist` (above) restricts a follow-up's routing
 * candidates to its parent's routed agent's own declared `handoffs`
 * when `parentTaskId` is set — correct for a real handoff relationship
 * (a reviewer task under an implementer, a pushback re-attempt under a
 * reviewer), but wrong here: `originalTask` is very often routed to
 * `implementer`, whose `handoffs` is `[reviewer]` — setting
 * `parentTaskId` would restrict this follow-up to *only* "reviewer",
 * silently stranding it exactly the way a planner subtask once was
 * (see resolveHandoffAllowlist's own doc comment, and the identical
 * deliberate omission in `POST /tasks/:id/mcp-approval/approve`,
 * src/api/server.ts, which hit this exact trap first). Idempotency and
 * display linkage are instead carried by a deterministic title (see
 * conflictIntegratorTitle) built from `originalTask.id`, plus the id
 * spelled out again in the body for a human reading the card.
 *
 * Keyed on the conflict, not the card (2026-10-19, card 42d2bbfb): the
 * repo HEAD sha the merge conflicted against (`conflictHead`,
 * MergeResult.conflictHead) is recorded as the body's first line
 * (`conflict-head: <sha>`, conflictIntegratorHead) and compared against
 * every earlier integrator card of this task (same title, same label):
 *
 * - A card for the same HEAD exists, whatever its status (inbox,
 *   running, review, done): no duplicate. A retried Merge hitting the
 *   same conflict, or a Merge clicked twice, spawns nothing; mirrors
 *   maybeSpawnIntegrator's own "check before create" discipline.
 * - Every earlier card handled another HEAD: a new conflict, a new
 *   card. Before this, any card with the title blocked, even a finished
 *   one, so the second conflict of card 42d2bbfb (its first integrator
 *   bce0fbe9 already done, the repo moved to a18c3f9 under it) got no
 *   integrator at all and six files were resolved by hand.
 * - MAX_CONFLICT_INTEGRATORS cards exist already and none is for this
 *   HEAD: `capped`, nothing is created, and afterMergeAttempt escalates
 *   the card with an escalationContext saying a human must resolve it.
 * - No `conflictHead` (a caller that doesn't know it): the old rule, any
 *   earlier card blocks, so an unknown conflict is never spawned twice.
 *
 * The new card's body names the current conflict only (this merge's
 * output and HEAD) plus the attempt number and the earlier cards' ids;
 * the earlier cards themselves are never touched or reopened.
 *
 * Deliberately does NOT add `handoffs: [reviewer]` to `integrator`'s
 * own manifest entry (agents/manifest.yaml) to put this follow-up's own
 * attempt through the automated reviewer pushback loop before it lands.
 * `integrator` is shared with a second, unrelated trigger
 * (maybeSpawnIntegrator's subtask-set-completion check above) —
 * `handoffs` is a static per-agent field (see AgentDef.handoffs), so
 * adding it here would turn on the pushback loop for *that* use case
 * too, a behavior change well beyond this one trigger's scope (and the
 * same reasoning `pipeline-reviewer` was given its own separate agent
 * id over, rather than widening `reviewer`, for a similar "two callers
 * want different behavior off one id" shape — see its own manifest
 * comment). The safety net this follow-up actually gets is the
 * existing one every write-tier task without a reviewer handoff
 * already has: it lands on the human `review` queue, where a bad
 * resolution is caught before anyone clicks Merge — same gate, not a
 * weaker one, just not the extra automated pass. Worth revisiting as a
 * dedicated `handoffs`-enabled agent id if conflict-resolution quality
 * in practice ever calls for it.
 *
 * Sets `extraAllowedDirs: [worktree.path]` on the created task —
 * not optional decoration. This follow-up's own write-tier run gets a
 * *fresh* worktree of its own (WriteExecutor/createTaskWorktree, same
 * as every other write-tier task), a different absolute path from
 * the original card's worktree, where the real conflict actually lives
 * (that's where `mergeTaskWorktree` merges the repo's HEAD into the
 * branch; since 2026-10-17 a conflict never reaches `originalTask.repo`
 * at all). Without this grant, the
 * `--add-dir`-gated sandbox that confirmed-live denies file/Bash access
 * outside a run's own worktree (see TaskCard.extraAllowedDirs's own doc
 * comment, docs/SDD-pipeline-automation.md's Subtask 3 smoke-test
 * notes) would make every instruction below to touch
 * that worktree directly fail closed instead of actually
 * resolving anything — a task that *looks* actionable but structurally
 * can't do the one thing it was spawned to do.
 *
 * Also sets `extraAllowedTools` granting the exact `git -C
 * <worktree.path> status/diff` invocations `buildConflictIntegratorBody`
 * below instructs the agent to run — `extraAllowedDirs` alone only
 * grants file-system access to the path (`--add-dir`), it does NOT make
 * `acceptEdits`' own Bash gating reliably allow those specific commands
 * (confirmed live: a real run with only `extraAllowedDirs` set hit
 * repeated Bash permission denials on exactly these commands — see
 * TaskCard.extraAllowedTools' own doc comment).
 *
 * Deliberately no `git add` / `git commit` grant, and the body tells the
 * agent not to try. Until 2026-10-19 both were granted and the body
 * said to `commit --no-edit`; neither could ever succeed. The sandbox
 * denies every git write as a permission rule (GIT_WRITE_DENY,
 * src/executors/sandbox.ts) and, the real boundary, write-denies the
 * repo's `.git`, which holds the worktree's gitdir
 * (`.git/worktrees/<key>`). Cards 32c60ba0 and 42d2bbfb both ended
 * with resolved files, an uncommitted merge, and a Merge refused as
 * "has an unfinished merge". Wissel's own process commits the
 * resolution now, on the next merge attempt, once the files carry no
 * marker and this card has finished (worktree.ts finishResolvedMerge).
 */
export async function maybeSpawnConflictIntegrator(
  board: Board,
  registry: Registry,
  originalTask: TaskCard,
  worktree: TaskWorktree,
  conflictMessage: string,
  conflictHead?: string,
): Promise<ConflictIntegratorSpawn> {
  const integratorAgent = registry.get("integrator");
  if (!integratorAgent) return { action: "no-integrator-agent" }; // no integrator agent registered — nothing to route this to

  const earlier = await conflictIntegratorCards(board, originalTask);
  const same = earlier.find((t) => forConflict(t, conflictHead));
  if (same) return { action: "exists", cardId: same.id };
  if (earlier.length >= MAX_CONFLICT_INTEGRATORS) return { action: "capped", cardIds: earlier.map((t) => t.id) };

  // The conflict lives in the original card's worktree (the merge path
  // merges the repo's HEAD into the branch there, never in task.repo),
  // so that is the one path this follow-up is granted.
  const where = worktree.path;
  const attempt = earlier.length + 1;
  const card = await board.create({
    title: conflictIntegratorTitle(originalTask),
    body: buildConflictIntegratorBody(originalTask, worktree, conflictMessage, conflictHead, attempt, earlier.map((t) => t.id)),
    labels: [CONFLICT_LABEL],
    repo: originalTask.repo,
    ...inheritedPlacement(originalTask),
    extraAllowedDirs: [where],
    extraAllowedTools: [`Bash(git -C ${where} status:*)`, `Bash(git -C ${where} diff:*)`],
  });
  return { action: "spawned", cardId: card.id, attempt };
}

function buildConflictIntegratorBody(
  originalTask: TaskCard,
  worktree: TaskWorktree,
  conflictMessage: string,
  conflictHead: string | undefined,
  attempt: number,
  earlierCardIds: string[],
): string {
  const where = worktree.path;
  const head = conflictHead ? ` (${shortSha(conflictHead)})` : "";
  const again =
    attempt > 1
      ? [
          `This is conflict ${attempt} of at most ${MAX_CONFLICT_INTEGRATORS} for this card: ${earlierCardIds.length === 1 ? "an earlier integrator card" : "earlier integrator cards"}`,
          `(${earlierCardIds.join(", ")}) resolved ${earlierCardIds.length === 1 ? "an earlier conflict" : "earlier conflicts"} of the same branch, and that work is committed and no`,
          "longer in the worktree. Then the repo's HEAD moved again and this merge conflicted once more. Only the",
          "conflict described below is open; it is the only one to resolve.",
          "",
        ]
      : [];
  return [
    ...(conflictHead ? [conflictHeadLine(conflictHead), ""] : []),
    `Merging "${originalTask.title}" (task ${originalTask.id}) hit a conflict merging \`${originalTask.repo}\`'s`,
    `current HEAD${head} into its branch \`${worktree.branch}\`. The merge ran in that card's own worktree, ${where},`,
    `and the conflict is sitting there right now, left exactly as git produced it. ${originalTask.repo} itself`,
    "was never touched: nothing has been committed, aborted, or otherwise cleaned up.",
    "",
    ...again,
    "IMPORTANT — your own working directory for this task is a fresh, separate git worktree checked out clean",
    `from the current HEAD of ${originalTask.repo}. It does NOT contain the conflict — your own files will look`,
    "untouched and your own `git status` will come back clean. The actual conflict markers live only at",
    `${where} (an absolute path, not your own working directory). You've been granted explicit`,
    `access to that path (--add-dir) specifically so this works — use Bash with that absolute path — e.g.`,
    "`git -C " + where + " status`, `git -C " + where + " diff`, editing files" +
      ` by their full path under ${where} — to actually inspect and resolve the conflict there. Do not`,
    "trust or edit your own working directory's copy of the file; it reflects a different, unrelated commit.",
    "",
    "Real git conflict output:",
    "```",
    conflictMessage,
    "```",
    "",
    "The common case for a conflict here is two features additively touching the same section or file — both",
    "sides added real content, nothing contradictory. If that's what this is, resolve it directly in",
    `${where} by combining both sides faithfully: keep everything either side added, drop nothing from either,`,
    "and remove every conflict marker line (`<<<<<<<`, `=======`, `>>>>>>>`) from every file. Then stop.",
    "",
    "You cannot commit, and must not try: `git add` and `git commit` are denied in your sandbox (the repo's",
    "`.git`, which holds that worktree's git state, is read-only to you), so they would only fail. Leave the",
    "files edited and uncommitted, exactly as resolved. Wissel finishes the merge itself once this card is done:",
    "it checks every file for leftover markers, commits with the merge message git already prepared (the one",
    `the board counts the landed card by), runs the merge gate, and lands it in ${originalTask.repo} when task`,
    `${originalTask.id} is merged again. A marker you leave behind makes it refuse, naming the file.`,
    "",
    "But if this looks like a genuine semantic contradiction instead — not just two additions near each other,",
    "but two changes that actually disagree about what the code should do — stop. Leave the conflict exactly as",
    "found. Never guess, and never silently pick one side and discard the other. Report what you found and why",
    "it isn't safely combinable; a human will resolve it from there.",
  ].join("\n");
}

/**
 * Resolves the candidate allowlist a follow-up task is restricted to:
 * its parent's routed agent's declared `handoffs`, if the parent exists
 * and is itself routed. Undefined means unrestricted — no parent, an
 * unrouted parent, or a parent whose agent never declared a handoff
 * graph at all all mean "the whole registry is eligible." A parent
 * agent that declared `handoffs: []` returns that empty array as-is —
 * a deliberate "hands off to no one," not the same as no restriction.
 *
 * A parent whose `outputContractFormat` is `"subtask-plan"` (today, only
 * the planner) is a separate, deliberate exception: its children (see
 * spawnSubtasksFromPlan) and any auto-integrator follow-up spawned under
 * them (see maybeSpawnIntegrator) carry `parentTaskId` purely for
 * grouping/dependency tracking — visibility and `dependsOn` chaining, not
 * a real handoff relationship. The planner's own decomposition can, by
 * design, route a subtask's `labels` to *any* agent in the registry
 * (fixer, integrator, pr-description-writer, ...), not just a fixed
 * graph declared in advance — restricting to a `handoffs` list here would
 * silently strand any subtask whose labels target an agent the planner
 * never happened to list, exactly the bug caught live against the real
 * registry/router (see test/orchestrator.test.ts's sweep()-driven
 * planner test).
 */
export async function resolveHandoffAllowlist(
  board: Board,
  registry: Registry,
  parentTaskId: string | undefined,
): Promise<string[] | undefined> {
  if (!parentTaskId) return undefined;
  const parent = await board.get(parentTaskId);
  if (!parent?.routedTo) return undefined;
  const parentAgent = registry.get(parent.routedTo);
  if (!parentAgent) return undefined;
  if (parentAgent.outputContractFormat === "subtask-plan") return undefined;
  if (parentAgent.handoffs === undefined) return undefined;
  return parentAgent.handoffs;
}

/** Label the auto-created integrator follow-up carries — must overlap
 *  the `integrator` agent's declared tags in agents/manifest.yaml for
 *  the router to dispatch it with confidence, and doubles as the marker
 *  `maybeSpawnIntegrator` checks for to stay idempotent (see below). */
const INTEGRATOR_LABEL = "integration";

/**
 * Watches for every sibling under one `parentTaskId` reaching `done`,
 * and auto-creates a single `integrator` follow-up scoped to the
 * *parent* once they all have — closes a real gap found live in this
 * project's own review-handoff feature (subtasks D/E: D's reviewer
 * never saw board.html, E's reviewer explicitly deferred integration
 * verification pending D, and nothing ever re-checked the pair once
 * both landed — a human had to manually diff both worktrees to find the
 * resulting request-body mismatch). A per-subtask reviewer only ever
 * sees one subtask's diff; this is the check that runs once the whole
 * *set* has landed.
 *
 * Always wired (not gated behind WISSEL_ORCHESTRATOR) — the same way
 * `spawnReviewerTask` always queues its follow-up regardless of whether
 * the automatic sweep loop dispatches it. The integrator card still
 * needs to actually run via `sweep()` or a manual `/run`, same as any
 * other auto-created follow-up; this only guarantees the card exists
 * the moment the set completes, not that it dispatches itself.
 *
 * Listens on every `task.moved` event rather than hooking into
 * `finishResult` specifically: a real completion just as often happens
 * through `POST /tasks/:id/merge` (a human's explicit click, which
 * calls `board.move(id, "done")` directly, never through
 * `finishResult`) as through an automated done-vs-review decision —
 * confirmed against server.ts's own merge handler. Board events are the
 * one place every path that can produce `status: "done"` converges.
 */
export function wireAutoIntegrator(board: Board & { events: EventEmitter }, registry: Registry): void {
  board.events.on("event", (evt: BoardEvent) => {
    if (evt.type !== "task.moved" || evt.task.status !== "done") return;
    void maybeSpawnIntegrator(board, registry, evt.task).catch((e) =>
      console.error(`orchestrator: failed to check/spawn integrator for ${evt.task.id}: ${(e as Error).message}`),
    );
  });
}

async function maybeSpawnIntegrator(board: Board, registry: Registry, task: TaskCard): Promise<void> {
  // `parentTaskId` means two structurally different things depending on
  // which task carries it, and this function must only ever react to
  // one of them. A genuine subtask card (e.g. one of a planner's
  // decomposed pieces) has its parentTaskId point at the planner task.
  // But a reviewer task's parentTaskId points at the implementer it
  // reviewed, and a pushback re-attempt's parentTaskId points at the
  // reviewer that rejected it (see spawnReviewerTask/
  // spawnPushbackImplementer) — review-lineage chaining, not subtask
  // decomposition. A reviewer task reaches `done` on *every* review
  // pass, approve or reject (handleReviewVerdict), which — confirmed
  // live, the first time the sweep loop actually ran this for real —
  // fired this function on every single review completion, spawning a
  // bogus "Integrate: ..." card whose parentTaskId pointed at an
  // implementer task, got its routing candidates wrongly restricted to
  // that implementer's own handoffs (e.g. just `[reviewer]`), and
  // crashed or landed on no-match. Reviewer tasks always carry `labels:
  // ["review"]`; every task in a pushback lineage (the reviewer's own
  // follow-up entry and every re-attempt) always carries a defined
  // `pushbackCount`, including 0 on the very first reviewer pass — a
  // genuine top-level subtask card never has either set at creation.
  if (task.labels.includes("review") || task.pushbackCount !== undefined) return;
  // A pipeline step's parentTaskId is its run's root card: run grouping,
  // not subtask decomposition. pipeline-runner.ts settles the run itself;
  // integrating it spawned a bogus "Integrate: Pipeline: ..." card once
  // every step was done (seen live 2026-10-07, "AI news podcast").
  if (task.pipelineId !== undefined) return;

  const parentId = task.parentTaskId;
  if (!parentId) return;
  const parent = await board.get(parentId);
  if (!parent) return;

  const siblings = (await board.list()).filter((t) => t.parentTaskId === parentId);
  // An integrator card is itself a sibling under the same parentTaskId
  // (see below) — excluded here so it's never counted as one of "the
  // subtasks" that must all be done, and its own presence is what makes
  // this idempotent: multiple siblings reaching `done` in quick
  // succession each fire this listener, but only the first one to
  // observe "no integrator card yet" creates one.
  const subtasks = siblings.filter((t) => !t.labels.includes(INTEGRATOR_LABEL));
  if (subtasks.length === 0) return;
  if (!subtasks.every((t) => t.status === "done")) return;
  if (siblings.some((t) => t.labels.includes(INTEGRATOR_LABEL))) return;

  const integratorAgent = registry.get("integrator");
  if (!integratorAgent) return; // no integrator agent registered — nothing to route this to

  await board.create({
    title: `Integrate: ${parent.title}`,
    body: buildIntegratorBody(parent, subtasks),
    labels: [INTEGRATOR_LABEL],
    repo: parent.repo,
    parentTaskId: parentId,
    ...inheritedPlacement(parent),
  });
}

function buildIntegratorBody(parent: TaskCard, subtasks: TaskCard[]): string {
  const list = subtasks.map((t) => `- ${t.title} (${t.id})`).join("\n");
  return [
    `Every subtask under "${parent.title}" has landed. Verify the set together, not just each piece individually:`,
    "",
    list,
    "",
    "Run the full test suite. Then specifically check for cross-subtask integration defects a per-subtask reviewer" +
      " structurally can't catch — e.g. a UI change calling an endpoint another subtask defined, with mismatched" +
      " request/response shapes (this exact bug shipped once in this project: one subtask's fetch() call sent no" +
      " request body at all for an endpoint another subtask required one for). Grep every fetch()/request call added" +
      " across these subtasks against the endpoint it targets and confirm the shapes actually match.",
    "",
    "Report any defect found, with the specific files/lines on both sides of the mismatch.",
  ].join("\n");
}

export interface OrchestratorOptions {
  /** Why a card's `waitsFor` doesn't hold yet (docs/SDD-coordinator.md
   *  §4.8), or undefined when it all does. The sweep skips the card
   *  until then. */
  startConditions?: (task: TaskCard, byId: Map<string, TaskCard>) => Promise<string | undefined>;
  /** Called just before the sweep starts a card, with the whole board,
   *  for the overlap warning (§4.8). */
  onStart?: (task: TaskCard, tasks: TaskCard[]) => void;
  /** A card run's own credentials (docs/SDD-identity-and-permissions.md
   *  §4.8, card 8): an agent principal and a token that reaches only this
   *  card, put into the run's environment and revoked when it ends. */
  credentials?: (task: TaskCard) => { env: Record<string, string>; revoke: () => void } | undefined;
  /** An account problem a run hit (out of credits, signed out, an
   *  untrusted folder): the server raises one owner task for it. */
  onHarnessLimit?: (e: HarnessLimitEvent, harness: Harness) => void;
  /** Why no new card may start right now (a pending restart when idle,
   *  src/services/restart-when-idle.ts), or undefined. While it says
   *  something the sweep starts nothing and Run is refused; running cards
   *  carry on. */
  holdNewWork?: () => string | undefined;
  /** Off by default — the documented design is "wissel decides, agetor
   *  executes," and every existing deployment keeps that unless it
   *  opts in. When true, a registered write-tier Executor (see
   *  WriteExecutor) runs write-tier work here instead of always handing
   *  it off as `dispatched`. Doesn't change the review gate: a
   *  write-tier success still lands in `review`, never `done` — see
   *  finishResult — regardless of who ran it. */
  executeWriteTier?: boolean;
  /** The merge path's context for every auto-merge this orchestrator
   *  runs: the repo gate lookup and the git runner (see MergeContext).
   *  Undefined means the real git runner and no gate. */
  merge?: MergeContext;
  /** When set, every task wissel runs locally (readonly, or write-tier
   *  with executeWriteTier on) is run under a Harness picked from this
   *  pool instead of the ambient environment. Undefined means "no
   *  harness concept" — identical to wissel's behavior before harnesses
   *  existed. A `dispatched` (handed-off) task never gets a harness:
   *  wissel doesn't execute it, so there's nothing to pick one for. */
  harnesses?: HarnessPool;
  /** Caps how many tasks `sweep()` will have in flight at once — see
   *  docs/SDD-pipeline-automation.md §3.6. Undefined means unlimited
   *  (today's behavior). Only meaningful once WISSEL_ORCHESTRATOR is on;
   *  a human's manual `/run` (runNow) always bypasses this, the same
   *  way it bypasses every other sweep() gate. Exists specifically so
   *  turning on autonomous dispatch doesn't also turn a credit-limited
   *  account's slow, supervised pipeline into a fast, unsupervised one —
   *  built after this project's own pipeline hit real 429s under
   *  entirely manual, one-at-a-time dispatch. */
  maxConcurrentTasks?: number;
  /** Caps total `actualCost` sweep() will let accumulate (from
   *  telemetry's own recorded spend, not estimates) within the current
   *  UTC day before it stops dispatching further work — undefined means
   *  unlimited. Checked once per sweep() call, not per task: a coarse,
   *  same-round guard against runaway multi-day spend, not a
   *  per-dispatch meter (dispatched-but-not-yet-finished tasks in the
   *  same round aren't counted against it, since their real cost isn't
   *  known until they finish). Requires `telemetry` to be set — a no-op
   *  otherwise. */
  spendCeilingUsd?: number;
  /** Chain-only sweeps (WISSEL_AUTO_CHAIN=1, docs/SDD-auto-chain.md):
   *  only a card that belongs to a review lineage (`reviewLineageId` set:
   *  a review, or a rework after changes were requested) is routed and
   *  run by the sweep. A fresh card waits for a human Run, as it does
   *  with the orchestrator off. */
  chainOnly?: boolean;
  /** Passed straight through to every internal `finishResult` call's own
   *  `memoryPath` param — see its doc comment. Undefined defaults to the
   *  real repo-root memory/lessons.md, same as finishResult's own
   *  default; overridable so tests (and src/core/memory-scheduler.ts's
   *  own gather step, kept in sync via the same option at the
   *  createApp/server.ts level) never touch this repo's real file. */
  memoryPath?: string;
  /** Runs a pipeline step card that a 429 sent back to inbox, once its
   *  `retryAfter` has passed, and carries its run on to settlement
   *  (resumePipelineStep, src/core/pipeline-runner.ts; server.ts wires
   *  it with the same context as POST /pipelines/:id/run). Injected
   *  rather than imported because pipeline-runner.ts already imports
   *  this module. Undefined means a rate-limited step waits forever, as
   *  before 2026-10-11. */
  resumePipelineStep?: (task: TaskCard) => Promise<unknown>;
  /** The clock sweep() and the wake timer read `retryAfter` and
   *  `notBefore` against, in ms. Defaults to Date.now; tests pass a fake
   *  one to pin "before" and "after" without waiting. */
  now?: () => number;
  /** The running-work settings (docs/SDD-settings-tab.md §2.1, §4.3), read
   *  at the start of every sweep and every run, not once at construction,
   *  so a change in Setup > Settings applies to the next sweep with no
   *  restart. When given, it replaces `executeWriteTier`, `chainOnly`,
   *  `maxConcurrentTasks` and `spendCeilingUsd` above. With neither
   *  `orchestrator` nor `autoChain` on, a sweep routes nothing; cards
   *  already running carry on (§7). Undefined keeps the fixed options and
   *  a sweep that always routes, as before (tests). */
  settings?: () => SweepSettings;
}

/** What `OrchestratorOptions.settings` gives: the instance settings of the
 *  same names (src/core/instance-settings.ts). */
export interface SweepSettings {
  orchestrator: boolean;
  executeWriteTier: boolean;
  /** Null or undefined: no limit. */
  maxConcurrentTasks?: number | null;
  /** Null or undefined: no limit. */
  sweepSpendCeilingUsd?: number | null;
  autoChain: boolean;
}

/** What a sweep or a run goes by, from the getter or the fixed options. */
interface SweepRules {
  /** False: the sweep routes nothing. */
  routes: boolean;
  chainOnly: boolean;
  executeWriteTier: boolean;
  maxConcurrentTasks?: number;
  spendCeilingUsd?: number;
}

/** The rules a set of running-work settings gives. Auto-chain only narrows
 *  the sweep when the orchestrator isn't already routing everything; its
 *  reworks are write-tier runs, so it runs the write tier too
 *  (docs/SDD-auto-chain.md). */
export function sweepRules(s: SweepSettings): SweepRules {
  const chainOnly = s.autoChain && !s.orchestrator;
  return {
    routes: s.orchestrator || s.autoChain,
    chainOnly,
    executeWriteTier: s.executeWriteTier || chainOnly,
    maxConcurrentTasks: s.maxConcurrentTasks ?? undefined,
    spendCeilingUsd: s.sweepSpendCeilingUsd ?? undefined,
  };
}

/** Midnight UTC on `now`'s calendar day — the window `spendCeilingUsd`
 *  is measured against. A plain top-of-UTC-day boundary, not
 *  timezone-aware to Milton's own clock — simple and unambiguous is
 *  worth more here than perfectly matching a human's sense of "today". */
function startOfUtcDay(now: Date): Date {
  return new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()));
}

/**
 * The loop that makes the rest of the fleet mean anything: watches the
 * board for tasks that are unrouted, unblocked, and sitting in `inbox` or
 * `ready`, and routes each one.
 *
 * wissel decides and dispatches; by default it does not spawn or
 * supervise execution itself. Read-only agents are cheap enough that
 * wissel runs them in-process via an `Executor`. Write-tier agents are
 * handed off — the task moves to `dispatched` and wissel's job for it is
 * done until whatever actually runs the work (agetor) reports back
 * through `POST /tasks/:id/result` — unless `executeWriteTier` is on and
 * a write-tier Executor is registered, in which case wissel runs it the
 * same way it runs read-only work. Either path ends in `finishResult`
 * applying the same review-vs-done policy.
 */
export class Orchestrator {
  private inFlight = new Set<string>();
  /** Tasks held because no harness is available for them, and the reason
   *  last logged. Used only to log once per task (per reason), not on
   *  every sweep. */
  private waitingForHarness = new Map<string, string>();

  /** Why the sweep holds `taskId` for want of a harness, as last logged,
   *  or undefined when it doesn't (the stall watch names it). */
  harnessWait(taskId: string): string | undefined {
    return this.waitingForHarness.get(taskId);
  }
  /** Tasks held by an unmet start condition, and the one last logged. */
  private waitingForCondition = new Map<string, string>();

  constructor(
    private board: Board & { events: EventEmitter },
    private registry: Registry,
    private router: Router,
    private executors: Executor[],
    private telemetry?: TelemetryLog,
    private opts: OrchestratorOptions = {},
  ) {}

  private started = false;
  private onBoardEvent = () => void this.sweep();
  /** The one pending wake-up for the earliest future time a waiting card
   *  becomes eligible: its `retryAfter` (rescheduled after a 429) or its
   *  `notBefore` (a person's start time). Board events alone never fire
   *  when such a time passes, so on a quiet board a rate-limited card
   *  waited until some unrelated event or a restart (seen 2026-10-09:
   *  card d3f87348 sat ~2h past its retry time); a start time would do
   *  the same without this. */
  private retryTimer: ReturnType<typeof setTimeout> | undefined;
  private retryTimerAt: number | undefined;

  private now(): number {
    return this.opts.now ? this.opts.now() : Date.now();
  }

  /** The running-work rules at this moment: the settings getter when
   *  given, else the fixed options. */
  private rules(): SweepRules {
    if (this.opts.settings) return sweepRules(this.opts.settings());
    return {
      routes: true,
      chainOnly: this.opts.chainOnly === true,
      executeWriteTier: this.opts.executeWriteTier === true,
      maxConcurrentTasks: this.opts.maxConcurrentTasks,
      spendCeilingUsd: this.opts.spendCeilingUsd,
    };
  }

  /** Whether start() has been called and stop() hasn't since. */
  get running(): boolean {
    return this.started;
  }

  /** When the wake-up is armed for (ms), or undefined if none is. */
  get nextWakeAt(): number | undefined {
    return this.retryTimer ? this.retryTimerAt : undefined;
  }

  /** Runs an initial sweep, then re-sweeps on every board event that could
   *  make a previously-blocked task eligible, and when the earliest
   *  `retryAfter` or `notBefore` comes due. */
  start(): void {
    // Already listening: just sweep, never a second listener.
    if (this.started) {
      void this.sweep();
      return;
    }
    this.started = true;
    this.board.events.on("event", this.onBoardEvent);
    void this.sweep();
  }

  /** Stops reacting to board events and cancels the retry wake-up. */
  stop(): void {
    this.started = false;
    this.board.events.off("event", this.onBoardEvent);
    if (this.retryTimer) clearTimeout(this.retryTimer);
    this.retryTimer = undefined;
    this.retryTimerAt = undefined;
  }

  /** Arms (or moves earlier) a single timer for the earliest future
   *  retryAfter or notBefore among unrouted, unarchived inbox/ready
   *  cards. Only while started, so a test calling sweep() directly never
   *  leaves a timer behind. A time past the setTimeout cap (~24.8 days;
   *  notBefore may be 30) fires early, sweeps nothing, and re-arms. */
  private scheduleRetryWake(tasks: TaskCard[]): void {
    if (!this.started) return;
    const now = this.now();
    let earliest: number | undefined;
    for (const t of tasks) {
      if (t.routedTo || t.archivedAt || (t.status !== "inbox" && t.status !== "ready")) continue;
      for (const when of [t.retryAfter, t.notBefore]) {
        if (!when) continue;
        const at = new Date(when).getTime();
        if (Number.isNaN(at) || at <= now) continue;
        if (earliest === undefined || at < earliest) earliest = at;
      }
    }
    if (earliest === undefined) return;
    if (this.retryTimer && this.retryTimerAt !== undefined && this.retryTimerAt <= earliest) return;
    if (this.retryTimer) clearTimeout(this.retryTimer);
    this.retryTimerAt = earliest;
    // +1s so the due time has definitely passed when the sweep reads it.
    this.retryTimer = setTimeout(() => {
      this.retryTimer = undefined;
      this.retryTimerAt = undefined;
      void this.sweep();
    }, Math.min(earliest - now + 1000, 2 ** 31 - 1));
    this.retryTimer.unref?.();
  }

  /** Processes every currently-eligible task once, and doesn't resolve
   *  until all of them have finished — callers (including tests) can rely
   *  on `await sweep()` meaning "this round is done," not just "started."
   *  Public so it can also be triggered manually (a future `wissel tick`). */
  async sweep(): Promise<void> {
    // Read once per sweep (docs/SDD-settings-tab.md §4.3): a change in
    // Settings applies from the next sweep. Off routes nothing new; a card
    // already in flight carries on (§7).
    const rules = this.rules();
    if (!rules.routes) return;
    const tasks = await this.board.list();
    const byId = new Map(tasks.map((t) => [t.id, t]));
    this.scheduleRetryWake(tasks);
    if (this.opts.holdNewWork?.()) return;
    const pending: Promise<void>[] = [];

    // Computed once per sweep() call, not per task — see
    // OrchestratorOptions.spendCeilingUsd's own doc comment for why this
    // is a coarse per-round guard, not a precise per-dispatch meter.
    const ceiling = rules.spendCeilingUsd;
    const spentToday = ceiling !== undefined && this.telemetry ? await this.telemetry.sumCostSince(startOfUtcDay(new Date())) : undefined;
    const overSpendCeiling = spentToday !== undefined && ceiling !== undefined && spentToday >= ceiling;

    for (const task of tasks) {
      if (this.inFlight.has(task.id)) continue;
      if (task.routedTo) continue; // already routed — a human or a prior run owns it now
      if (task.status !== "inbox" && task.status !== "ready") continue;
      // Chain-only: the review/rework loop runs on its own, nothing else.
      if (rules.chainOnly && !isChainCard(task)) continue;
      // pipeline-runner.ts owns every card in a run (root and steps) and
      // picks each step's agent from the definition, never the Router.
      // Without this, the board event from creating a card triggered a
      // sweep that routed it before the runner moved it to "running":
      // labels [] matched nothing and the card went to no-match (seen
      // live 2026-10-07 on the first "AI news podcast" run; the root,
      // which stays in inbox, hit it every time).
      // The one exception: a step a 429 sent back to wait. The runner
      // returned long ago, so nothing but this sweep comes back for it.
      if (task.pipelineId !== undefined) {
        if (this.isDuePipelineRetry(task, tasks) && !overSpendCeiling && !this.atConcurrencyCap(rules)) {
          this.inFlight.add(task.id);
          pending.push(this.resumePipelineStep(task).finally(() => this.inFlight.delete(task.id)));
        }
        continue;
      }
      // Archived means put away by a human: never routed or run, even if
      // it was archived while still in inbox (seen 2026-10-09: an
      // archived stray integrator card was re-routed on every sweep).
      if (task.archivedAt) continue;

      // A task Board.scheduleRetry rescheduled after a 429 isn't
      // eligible again until its clock has passed — reads the same as
      // "blocked" below, just on a timer instead of a dependency.
      if (task.retryAfter && new Date(task.retryAfter).getTime() > this.now()) continue;
      // A person's "start at" (TaskCard.notBefore): same wait, their
      // clock instead of the rate limit's. Not cleared on routing.
      if (task.notBefore && new Date(task.notBefore).getTime() > this.now()) continue;

      const deps = task.dependsOn ?? [];
      // A dangling dependency, a not-yet-done one, and one whose id was
      // superseded by a pushback re-attempt that isn't done yet all read
      // as "blocked" — resolveLiveTip follows a supersededBy chain to
      // whatever's actually alive, so a dep id frozen at pending-review
      // forever doesn't block its dependents forever too.
      const blocked = deps.some((depId) => resolveLiveTip(byId.get(depId), byId)?.status !== "done");
      if (blocked) continue;
      if (task.waitsFor?.length && this.opts.startConditions) {
        const unmet = await this.opts.startConditions(task, byId);
        if (unmet) {
          if (this.waitingForCondition.get(task.id) !== unmet) {
            this.waitingForCondition.set(task.id, unmet);
            console.log(`orchestrator: task ${task.id} waiting for ${unmet}`);
          }
          continue;
        }
        this.waitingForCondition.delete(task.id);
      }

      if (this.atConcurrencyCap(rules)) continue;
      if (overSpendCeiling) continue;

      try {
        this.opts.onStart?.(task, tasks);
      } catch (e) {
        console.error(`orchestrator: start hook failed for ${task.id}: ${(e as Error).message}`);
      }
      this.inFlight.add(task.id);
      pending.push(this.process(task).finally(() => this.inFlight.delete(task.id)));
    }

    await Promise.all(pending);
  }

  private atConcurrencyCap(rules: SweepRules): boolean {
    return rules.maxConcurrentTasks !== undefined && this.inFlight.size >= rules.maxConcurrentTasks;
  }

  /** A pipeline step (not a root) waiting in inbox/ready on a
   *  `retryAfter` that has passed, unarchived, with no other step of the
   *  same run in flight here or running on the board. One step per run
   *  at a time keeps the runner's depth-first, one-step-at-a-time
   *  guarantee (startPipelineRun's doc comment): two entry steps of one
   *  run, both rate-limited, resume one after the other. */
  private isDuePipelineRetry(task: TaskCard, tasks: TaskCard[]): boolean {
    if (!this.opts.resumePipelineStep || !task.pipelineRunId || !task.retryAfter || task.archivedAt) return false;
    if (task.status !== "inbox" && task.status !== "ready") return false;
    if (new Date(task.retryAfter).getTime() > this.now()) return false;
    return !tasks.some((t) => t.pipelineRunId === task.pipelineRunId && t.id !== task.id && (this.inFlight.has(t.id) || t.status === "running"));
  }

  private async resumePipelineStep(task: TaskCard): Promise<void> {
    try {
      await this.opts.resumePipelineStep!(task);
    } catch (e) {
      console.error(`orchestrator: resuming pipeline step ${task.id} failed: ${e instanceof Error ? e.message : String(e)}`);
    }
  }

  /**
   * A human clicking "Run" on a specific card in the board UI — bypasses
   * every gate `sweep()` applies (routedTo already set, status, blocked
   * dependencies, a future `notBefore`, which it also clears) and the
   * `executeWriteTier` flag: an explicit per-task
   * click is a different, narrower trust decision than "auto-execute
   * every write-tier task that shows up," so it's always allowed to
   * force through with whatever executor pool the caller hands in (see
   * server.ts's manual executor pool, which includes a WriteExecutor
   * even when the automatic loop's doesn't).
   *
   * Returns once the task is confirmed eligible and marked in-flight —
   * NOT once it's finished. The routing/run itself continues in the
   * background and surfaces through the normal task.moved/task.decided/
   * task.result board events, same as the automatic loop; a caller that
   * needs the outcome watches those (or polls the task), it doesn't await
   * this call. Throws synchronously, before anything starts, if the task
   * doesn't exist, is already in flight, or has been superseded by a
   * pushback re-attempt (see TaskCard.supersededBy) — a click on an
   * abandoned card from a stale board view must never resurrect its
   * worktree/branch out from under whichever re-attempt is now the live
   * one in that lineage.
   */
  async runNow(taskId: string, executors: Executor[]): Promise<void> {
    const hold = this.opts.holdNewWork?.();
    if (hold) throw new Error(hold);
    if (this.inFlight.has(taskId)) throw new Error(`task ${taskId} is already running`);
    const task = await this.board.get(taskId);
    if (!task) throw new Error(`task not found: ${taskId}`);
    if (task.supersededBy) {
      throw new Error(`task ${taskId} was superseded by ${task.supersededBy} — run that task instead`);
    }

    this.inFlight.add(taskId);
    // Run now overrides the person's own start time (TaskCard.notBefore),
    // so the card stops showing one it no longer waits for. Marked
    // in-flight first: the board event this emits must not let a sweep
    // pick the card up a second time.
    let toRun = task;
    if (task.notBefore) {
      try {
        toRun = await this.board.setNotBefore(taskId, undefined);
      } catch (e) {
        this.inFlight.delete(taskId);
        throw e;
      }
    }
    void this.process(toRun, { executors, forceExecute: true }).finally(() => this.inFlight.delete(taskId));
  }

  private async process(task: TaskCard, override?: { executors: Executor[]; forceExecute: boolean }): Promise<void> {
    try {
      let decision: RoutingDecision;
      try {
        const allowIds = await resolveHandoffAllowlist(this.board, this.registry, task.parentTaskId);
        decision = await this.router.route(task, allowIds);
      } catch (e) {
        console.error(`orchestrator: could not route task ${task.id}: ${(e as Error).message}`);
        return;
      }

      // Never auto-dispatch a low-confidence match: record the decision
      // (candidates and all, so it's debuggable) and stop before spend
      // rather than guess.
      if (!decision.confident || !decision.selected) {
        await this.board.recordDecision(decision);
        await this.board.move(task.id, "no-match");
        return;
      }

      const agent = this.registry.get(decision.selected);
      if (!agent) {
        console.error(`orchestrator: routed task ${task.id} to unknown agent "${decision.selected}"`);
        return;
      }

      // Defense in depth alongside POST /tasks' own synchronous check
      // (src/api/server.ts): that check only catches a *confident*
      // routing decision at creation time, so a task created with
      // ambiguous/no-match labels and no repo could still land here
      // later with a real write/bash-capable agent after a label edit.
      // Without this, a repo-less task would reach WriteExecutor/
      // CodexWriteExecutor's createTaskWorktree(task.repo!, ...) with
      // `undefined` for `repo` — never a crash (JS has no runtime type
      // enforcement), but a silently wrong `git worktree add` run
      // against whatever the server process's own cwd happens to be.
      if ((agent.toolAccess.includes("write") || agent.toolAccess.includes("bash")) && !task.repo) {
        console.error(`orchestrator: task ${task.id} routed to "${agent.id}" (file/bash access) but has no repo`);
        return;
      }

      // Write-tier normally has no executor lookup to fail — it's always
      // handed off. `executeWriteTier` (or an explicit runNow override)
      // flips that: a write-tier task then needs a real Executor exactly
      // like read-only does, so a missing one is an error here too rather
      // than silently falling back to handoff (that would be a
      // confusing, decision-dependent surprise).
      const runsHere = agent.tier !== "write" || this.rules().executeWriteTier || override?.forceExecute === true;
      const executorPool = override?.executors ?? this.executors;
      // Resolved but not yet recorded: recordDecision() sets routedTo, and
      // the sweep skips anything already routed — recording before we know
      // an executor can actually run this would strand the task forever on
      // an unrecoverable dead end the moment the executor lookup below
      // fails.
      const executor = runsHere ? executorPool.find((e) => e.canHandle(agent)) : undefined;
      if (runsHere && !executor) {
        console.error(`orchestrator: no executor handles agent "${agent.id}" (tier ${agent.tier})`);
        return;
      }

      // Nothing acquire() would pick right now: hold the task, don't run
      // it. Covers a disabled harness (before this check the executor ran
      // with no harness on ambient credentials, e.g. ANTHROPIC_API_KEY
      // from .env), every harness at its maxConcurrent, and an agent whose
      // own `harnesses` list has nothing available (it waits; it never
      // moves to a harness it didn't list). Returning before
      // recordDecision leaves the task unrouted in its column, so the next
      // sweep retries it: the harness enable endpoint triggers one, and a
      // finishing run frees capacity and moves its own task, whose board
      // event triggers one. An explicit harnessOverride is excluded:
      // acquire() fails it loud below.
      const principalId = cardPrincipal(task);
      if (executor?.harnessTool && this.opts.harnesses && !task.harnessOverride && !this.opts.harnesses.canAcquire(executor.harnessTool, agent.harnesses, principalId)) {
        const pool = this.opts.harnesses;
        const enabled = pool.all().filter((h) => h.enabled && h.tool === executor.harnessTool);
        const usable = enabled.filter((h) => pool.mayRun(h, principalId));
        const reason = agent.harnesses?.length
          ? `none of [${agent.harnesses.join(", ")}] enabled and under capacity${usable.length < enabled.length ? ` for ${principalId}` : ""}`
          : enabled.length > 0 && usable.length === 0
            ? `no enabled ${executor.harnessTool} harness is shared or owned by ${principalId}`
            : enabled.length > 0
              ? `every enabled ${executor.harnessTool} harness at capacity`
              : `no enabled ${executor.harnessTool} harness`;
        if (this.waitingForHarness.get(task.id) !== reason) {
          this.waitingForHarness.set(task.id, reason);
          console.log(`orchestrator: task ${task.id} (${agent.id}) waiting: ${reason}`);
        }
        return;
      }
      this.waitingForHarness.delete(task.id);

      await this.board.recordDecision(decision);
      await this.telemetry?.record({
        type: "dispatch",
        taskId: task.id,
        agentId: agent.id,
        model: agent.costProfile.model,
        estimatedCost: agent.costProfile.estUsdPerTask,
      });

      if (!runsHere) {
        await this.board.move(task.id, "dispatched");
        return;
      }

      // Picked before the move to "running" (not inside the executor)
      // so the board already reflects which harness owns this task the
      // moment a poller/SSE listener sees it running — the same
      // liveness guarantee `routedTo` already gets from recordDecision
      // happening before dispatch. Acquires from whichever tool the
      // executor that's about to run actually needs, not a fixed
      // "claude-cli" — an executor with no declared harnessTool (or no
      // pool configured) simply runs without one, unchanged from
      // wissel's behavior before harnesses existed. Passing
      // task.harnessOverride through as the forced pick means a mismatch
      // between the override and the agent's own routed executor tool
      // (executor!.harnessTool) surfaces as the same tool-mismatch
      // HarnessOverrideError acquire() throws for any other bad override.
      // That path only fires when executor!.harnessTool and
      // this.opts.harnesses are both truthy, though — harnessTool is
      // optional on Executor and a pool isn't guaranteed configured, so
      // an explicit override with either one missing is checked here
      // instead of falling through to a silent `undefined` harness,
      // which would contradict "fail loud on an unresolvable override."
      if (task.harnessOverride && (!executor!.harnessTool || !this.opts.harnesses)) {
        const reason = !executor!.harnessTool
          ? `agent "${agent.id}" runs on an executor with no harness tool`
          : "no harness pool is configured";
        const result: TaskResult = {
          taskId: task.id,
          agentId: agent.id,
          ok: false,
          summary: `harness override '${task.harnessOverride}' can't be honored: ${reason}`,
        };
        await finishResult(this.board, this.registry, result, this.telemetry, undefined, this.opts.memoryPath);
        return;
      }

      let harness: Harness | undefined;
      try {
        harness = executor!.harnessTool ? this.opts.harnesses?.acquire(executor!.harnessTool, task.harnessOverride, agent.harnesses, principalId) : undefined;
      } catch (e) {
        if (!(e instanceof HarnessOverrideError)) throw e;
        const result: TaskResult = {
          taskId: task.id,
          agentId: agent.id,
          ok: false,
          summary: `harness override '${task.harnessOverride}' can't be honored: ${e.message}`,
        };
        await finishResult(this.board, this.registry, result, this.telemetry, undefined, this.opts.memoryPath);
        return;
      }
      // What the check above saw as available is gone by now
      // (recordDecision/telemetry awaited in between): the last harness
      // was disabled, or another task in the same sweep took its last
      // slot under maxConcurrent. Same rule: don't run without one. resetToInbox clears routedTo, and the
      // sweep its event triggers holds the task at the check above
      // without emitting another event, so this can't loop.
      if (executor!.harnessTool && this.opts.harnesses && !harness) {
        await this.board.resetToInbox(task.id);
        return;
      }
      if (harness) await this.board.setHarness(task.id, harness.id);

      await this.board.move(task.id, "running");

      let result: TaskResult;
      // The run's own token rides in the harness env, which every executor
      // hands to the agent's process.
      const cred = harness ? this.opts.credentials?.(task) : undefined;
      const runHarness = harness && cred ? { ...harness, env: { ...(harness.env ?? {}), ...cred.env } } : harness;
      try {
        result = await executor!.run(task, agent, runHarness);
      } catch (e) {
        result = { taskId: task.id, agentId: agent.id, ok: false, summary: `executor threw: ${(e as Error).message}` };
      } finally {
        cred?.revoke();
        if (harness) this.opts.harnesses!.release(harness.id);
      }
      await recordHarnessLimit(this.telemetry, result, harness, principalId, this.opts.onHarnessLimit);
      await finishResult(this.board, this.registry, result, this.telemetry, this.opts.merge, this.opts.memoryPath);
    } catch (e) {
      console.error(`orchestrator: unexpected error processing task ${task.id}: ${(e as Error).message}`);
    }
  }
}
