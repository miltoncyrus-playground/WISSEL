import type { CardTemplateKind } from "./card-templates.ts";
import type { Delivery } from "../services/delivery.ts";
import type { DecisionOutput } from "../services/decisions.ts";

export type AgentTier = "service" | "readonly" | "write";
export type TrustLevel = "low" | "medium" | "high";
/** "agent" is a full task handler (triage, plan, implement); "skill" is a
 *  narrower, more mechanical capability (draft a commit message, fix
 *  lint). Both route and dispatch identically — kind is a fleet-view/CLI
 *  label, not a separate code path. */
export type FleetKind = "agent" | "skill";

/** What running this agent is expected to cost. Estimates are fine —
 *  the spec only requires that a dispatch always carries a number.
 *
 *  `model` here is only the last-resort default in the model-resolution
 *  precedence order, most specific wins:
 *    executor constructor override (tests/evals only)
 *    > TaskCard.model
 *    > Harness.model
 *    > AgentDef.costProfile.model
 *  An explicit override at any level that can't actually be resolved
 *  (unknown model id, harness that doesn't support it) fails loud —
 *  never silently falls through to the next level. This is distinct
 *  from the pre-existing "harness pool has zero enabled candidates for
 *  this tool" case (HarnessPool.acquire returning undefined), which
 *  stays silently-tolerant by existing design — that's "no harness
 *  available," not "an explicit override couldn't be honored." */
export interface CostProfile {
  model: string;
  estUsdPerTask: number;
}

export interface AgentDef {
  id: string;
  name: string;
  kind: FleetKind;
  tier: AgentTier;
  /** What this agent is. */
  description: string;
  /** What kind of task should land here. Read by the router. */
  whenToUse: string;
  tags: string[];
  executor: string;
  /** Agents this one may hand off to. Read by the router to restrict a
   *  follow-up task's (`TaskCard.parentTaskId`) candidates to exactly
   *  this list. Undefined means "never declared a handoff graph" — the
   *  router falls back to the full registry, unrestricted. `[]` is a
   *  different, deliberate thing: "declared, and hands off to no one" —
   *  a follow-up task under this agent has zero eligible candidates. */
  handoffs?: string[];
  /** Capability contract, data-first: what this agent consumes, what it
   *  produces, what running it costs, how much it's trusted to act
   *  unsupervised, and what it's allowed to touch. Routing logic reads
   *  this; nothing here is inferred from tier or tags. */
  inputs: string[];
  outputs: string[];
  costProfile: CostProfile;
  trustLevel: TrustLevel;
  /** Values: `read`, `write`, `bash`, `web`. `write`/`bash` mean the
   *  agent needs a real repo (worktree). `web` grants WebSearch and
   *  WebFetch to a readonly agent under plan mode (ReadOnlyExecutor's
   *  WEB_ALLOWED_TOOLS); the registry rejects it on any other agent.
   *  See docs/SDD-ai-news-podcast.md §3.1. */
  toolAccess: string[];
  /** Which specific tools on which specific MCP servers this agent may
   *  call — an open-ended axis alongside toolAccess's closed enum,
   *  additive and orthogonal to both toolAccess and tier (a readonly-tier
   *  agent can carry this with zero file access — e.g. "read a ticket via
   *  an MCP server, answer a question," still dispatched through
   *  ReadOnlyExecutor, still zero git/worktree involvement; a write-tier
   *  agent can carry both). No new tier value — tier stays exactly
   *  "file/bash blast radius." Resolved against the real McpServerPool at
   *  dispatch time by the claude-cli/codex-cli executors, which build the
   *  MCP config for ONLY these exact server+tool pairs — never "attach
   *  every registered server." Undefined (the default, every agent in
   *  agents/manifest.yaml today) means no MCP grants at all — a pure
   *  addition with zero effect on any agent that doesn't declare it. See
   *  docs/SDD-mcp-orchestration.md §3.2. */
  mcpAccess?: { server: string; tools: string[] }[];
  /** What a reviewer following this agent's handoffs is judging:
   *  `"diff"` (the default — undefined means `"diff"`, today's unchanged
   *  behavior for every agent in agents/manifest.yaml) means the review
   *  task's body is a plain copy of the implementer's own body, same as
   *  always, with the reviewer discovering the diff itself at runtime via
   *  its own `repo` (see spawnReviewerTask, src/core/orchestrator.ts).
   *  `"tool-calls"` means this agent's run has no worktree/file-change
   *  state for a reviewer to discover on its own (no `repo`, no diff) —
   *  so spawnReviewerTask instead embeds the run's own
   *  `TaskResult.mcpCalls`, formatted by `formatMcpTranscript`
   *  (src/services/mcp-transcript.ts), directly into the review task's
   *  body. See docs/SDD-mcp-orchestration.md §3.4. */
  reviewTarget?: "diff" | "tool-calls";
  /** The agent's face in the wissel app (docs/SDD-wissel-app.md §3.6):
   *  an avatar `color` (`#RRGGBB`) and a `glyph` of one or two
   *  characters. Either may be left out; the app derives the missing one
   *  from the agent id (app/src/persona.ts), stable across reloads.
   *  Display only: nothing in routing or running reads it. The registry
   *  rejects a malformed one at load. */
  persona?: { color?: string; glyph?: string };
  /** Narrow, explicit exception to wissel's one non-negotiable
   *  write-tier policy — a human reviews every write-tier success
   *  before it's "done" (see finishResult). Setting this true lets THIS
   *  agent's successful write-tier runs skip that stop and land straight
   *  on `done` instead. Only takes effect when `trustLevel` is also
   *  `"high"` — the two conditions are required together on purpose, so
   *  a manifest typo (or a copy-pasted entry) on a lower-trust agent
   *  can't silently bypass review. A worktree-run result still gets
   *  merged for real (git merge --no-ff, same as a human clicking
   *  Merge); a merge conflict falls back to the normal `review` stop
   *  rather than pretending to succeed. Undefined (the default) means
   *  no exception — every write-tier success from this agent stops for
   *  a human, unchanged. See docs/SDD-worktree-isolation.md §6. */
  autoMerge?: boolean;
  /** Agent-specific output contract, appended verbatim to the end of the
   *  prompt by buildAgentPrompt when present. Two agents set this today
   *  (see agents/manifest.yaml): reviewer, whose final message must end
   *  with a ```review-verdict``` fenced block, and memory-curator, whose
   *  final message becomes the literal, wholesale replacement for
   *  memory/lessons.md (see finishResult's `outputs.includes
   *  ("memory-entries")` hook, src/core/orchestrator.ts) and so must
   *  contain nothing but the curated content itself — no preamble, no
   *  sign-off. Plain prose instructions by default; whether the raw
   *  output additionally gets machine-parsed and rejected when
   *  non-conforming is controlled separately by outputContractFormat
   *  below. Undefined means "no contract beyond description/whenToUse"
   *  — the prior behavior. */
  outputContract?: string;
  /** Discriminates *how* outputContract (above) is enforced, not just
   *  displayed. `"review-verdict"` is what makes runClaude
   *  (src/executors/claude-cli.ts) route the raw final message through
   *  parseReviewVerdict and fail the run outright on a missing/malformed
   *  block, instead of trusting it as plain prose. `"subtask-plan"` is
   *  the same idea for the planner: routes the raw final message through
   *  parseSubtaskPlan (src/executors/parse-subtask-plan.ts) and fails
   *  the run on a missing/malformed block. Deliberately a separate field
   *  from outputContract itself — an agent can have prose-only
   *  formatting instructions (memory-curator) without being forced
   *  through either parser, which would reject every one of its runs for
   *  lacking a block it was never asked to produce. Undefined means "no
   *  machine parsing beyond the is_error the harness itself reports" —
   *  outputContract text still reaches the prompt, its content just
   *  isn't validated downstream. */
  outputContractFormat?: "review-verdict" | "subtask-plan" | "pipeline-handoff" | "decision";
  /** Agent-specific self-verification instructions, appended to the
   *  prompt by buildAgentPrompt when present — same mechanism as
   *  outputContract, different purpose: tells the agent to actually run
   *  something (e.g. `bun run typecheck` && `bun test test/`) and fix
   *  failures before reporting done, instead of shipping unverified
   *  code. Verbatim, except for two tokens a write-tier contract may
   *  carry, `{{verification.run}}` and `{{verification.commands}}`,
   *  which render the project's own check commands
   *  (Project.verification, src/core/verification.ts) or the Bun
   *  defaults when it has none. Pair it with the matching Bash allowlist
   *  on whatever executor runs this agent (see WriteExecutor's
   *  `allowedTools`, the same setting's `allowedTools`) so the commands
   *  it's told to run are guaranteed to actually run, rather than
   *  depending on the permission mode's own (empirically inconsistent —
   *  see allowedTools' doc comment) Bash gating. Undefined means no
   *  self-verification instruction is added — today's behavior. */
  verificationContract?: string;
  /** Harness ids (from the HarnessPool) this agent may run on, in
   *  preference order: each run takes the first one that's enabled and
   *  under its `maxConcurrent`. When none qualifies the task waits; it
   *  never moves to an unlisted harness. Undefined or `[]` means no
   *  preference (least-loaded pick across every enabled harness for the
   *  executor's tool). Checked at startup by createApp: an unknown id or
   *  a harness of the wrong tool stops the server. See
   *  docs/SDD-agent-harness-preference.md. */
  harnesses?: string[];
}

/** The reviewer agent's mandated final-message contract: a
 *  ```review-verdict``` fenced block containing exactly this shape,
 *  nothing more permissive. See parseReviewVerdict, which is the only
 *  code allowed to construct one from raw text — never hand-roll a
 *  fallback verdict elsewhere. */
export interface ReviewVerdict {
  verdict: "approve" | "changes_requested";
  feedback: string;
  /** Optional: grant patterns ("Bash(<command>:*)") the required changes
   *  need and the implementer was refused. See TaskResult.reviewGrants. */
  grants?: string[];
  /** Optional: how many findings of each severity the review found
   *  (docs/SDD-coordinator.md §4.6). A project's reviewPolicy.blocks says
   *  which ones stop an approval. */
  severity?: ReviewSeverity;
}

/** Counts of review findings by severity. `medWithScenario` counts the
 *  MED findings that came with a concrete failing scenario. */
export interface ReviewSeverity {
  high: number;
  med: number;
  medWithScenario?: number;
  low?: number;
}

/** A project's review policy (docs/SDD-coordinator.md §4.6, §3.2). */
export interface ReviewPolicy {
  /** Pushback rounds a lineage gets before `atCap` decides. Default
   *  MAX_PUSHBACKS. */
  maxRounds?: number;
  /** Severities that turn an approval into changes requested. */
  blocks?: ("HIGH" | "MED" | "MED-with-scenario")[];
  /** At the cap: escalate for a decider (the default, today's
   *  behaviour), escalate as a question about the spec, or accept the
   *  work for a human to merge. */
  atCap?: "ask-decider" | "spec-question" | "accept";
  /** Review tiers (§4.6): who reviews a card, and how many rounds it
   *  gets. The tier is the card's `reviewTier`, else the first tier whose
   *  `when` matches the card, else today's single reviewer. */
  tiers?: ReviewTier[];
  /** Where a passing review's non-blocking findings go: a backlog card
   *  ("card"), the ticket ("ticket", through the tracker's ticket.comment,
   *  which refuses while tracker writes are off; then a card), or nowhere
   *  ("drop", the default). */
  carryForward?: "ticket" | "card" | "drop";
  /** After a PASS, a change that touches only these kinds of files keeps
   *  the PASS instead of starting a new review: "text" (Markdown, text and
   *  docs/) and "test" (test/, e2e/, *.test.* and *.spec.*). */
  keepPass?: ("text" | "test")[];
  /** Models a reviewer set to "other-than-coder" may run on: the first
   *  one that isn't the coder's. Unset or all equal: the reviewer's own
   *  model, and the review card says so. */
  otherModels?: string[];
}

/** One review tier (§4.6). `when` is "always", "label:<name>" or
 *  "files>=<n>" (the card names at least n files). */
export interface ReviewTier {
  id: string;
  when?: string;
  reviewers: ReviewerSpec[];
  /** Overrides the policy's maxRounds for cards in this tier. */
  maxRounds?: number;
}

export interface ReviewerSpec {
  /** "other-than-coder", or a model id. */
  model: string;
  /** "adversarial" asks the reviewer to look for the way the change
   *  fails, not to confirm that it works. */
  mode: "standard" | "adversarial";
}

/** What a review card knows about the review it is part of. */
export interface CardReview {
  /** The tier, set on the card under review (by a template, plan-batch
   *  or the API). */
  tier?: string;
  /** Shared by the review cards of one round when a tier has several
   *  reviewers: the verdict is read once all of them have reported. */
  panel?: string;
  /** "standard" or "adversarial", on a review card from a tier. */
  mode?: ReviewerSpec["mode"];
  /** A re-review of a delivered PR (§4.7): the reviewed head and the head
   *  it moved to. Its verdict never merges anything: a PASS makes `to`
   *  the reviewed head, a FAIL escalates the delivered card. */
  reReview?: { from: string; to: string; files: string[] };
}

/** Token use of one `claude -p` run, from the `usage` and `num_turns`
 *  fields of its result JSON. Every turn re-reads the conversation so
 *  far from cache, so cost grows with turns times context
 *  (docs/proposal-agent-run-efficiency.md): `cacheReadTokens / turns` is
 *  the average context a turn carried. */
export interface RunUsage {
  inputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  outputTokens: number;
  /** Absent when the result JSON had no `num_turns`. */
  turns?: number;
}

/** The planner agent's mandated final-message contract: a
 *  ```subtask-plan``` fenced block containing a JSON array of exactly
 *  this shape, nothing more permissive. See parseSubtaskPlan, which is
 *  the only code allowed to construct one from raw text — never
 *  hand-roll a fallback plan elsewhere. `dependsOnIndex`, when present,
 *  is the index of another item earlier in the same array (never forward,
 *  never self) — how the orchestrator chains a spawned subtask's
 *  `dependsOn` against the sibling ids it just created in this same call. */
export interface SubtaskPlanItem {
  title: string;
  body: string;
  labels: string[];
  dependsOnIndex?: number;
}

/** A single step in a `PipelineGraph` — bound to exactly one agent
 *  (chosen by the canvas editor's agent picker), never resolved by the
 *  fuzzy router: pipeline-runner.ts looks the agent up directly by id,
 *  since the whole point of authoring a pipeline is naming exactly which
 *  agent runs each step. See docs/SDD-pipelines.md §3.4/§3.6. */
export interface PipelineStepDef {
  id: string;
  name: string;
  agentId: string;
  /** "choose": this step's own pipeline-handoff `next` field picks
   *  exactly one outgoing edge. "all": every outgoing edge activates
   *  regardless of what `next` says (fan-out) — `next` isn't required
   *  at all for an "all" step. */
  transition: "choose" | "all";
  /** Only meaningful for a step with more than one incoming edge. "any"
   *  fires the moment the first predecessor completes; "all" waits for
   *  every predecessor under the same pipelineRunId to reach a terminal
   *  state first. Undefined defaults to "any". */
  joinMode?: "any" | "all";
}

/** A labelled connection between two steps. `label` is the last-resort
 *  match a "choose" step's `next` field resolves against — name, then
 *  id, then this label, first match wins (see resolveNext,
 *  pipeline-runner.ts). */
export interface PipelineEdgeDef {
  id: string;
  from: string;
  to: string;
  label?: string;
}

/** The full step/edge graph a pipeline definition's `graph` column
 *  stores — opaque to everything except the canvas editor and
 *  pipeline-runner.ts (see docs/SDD-pipelines.md §3.7). */
export interface PipelineGraph {
  steps: PipelineStepDef[];
  edges: PipelineEdgeDef[];
}

/** A stored, reusable pipeline definition — see src/services/pipelines.ts
 *  (storage) and src/core/pipeline-runner.ts (execution). */
export interface PipelineDef {
  id: string;
  name: string;
  description: string;
  graph: PipelineGraph;
  createdAt: string;
  updatedAt: string;
}

/** What a task schedule creates on every fire: the same fields `POST
 *  /tasks` takes, validated by the same rules (validateNewTask,
 *  src/services/task-input.ts). Stored as JSON in `schedules.taskTemplate`. */
export interface ScheduleTaskTemplate {
  title: string;
  body: string;
  labels: string[];
  repo?: string;
  harnessOverride?: string;
  model?: string;
}

export type ScheduleKind = "pipeline" | "task";

/** started: the run began (a pipeline root card or a task card exists).
 *  skipped-overlap: the previous run (`lastRunId`) wasn't finished.
 *  skipped-stale: the fire time was more than `catchUpHours` ago.
 *  error: the run couldn't start; see `lastError`. */
export type ScheduleOutcome = "started" | "skipped-overlap" | "skipped-stale" | "error";

/** A stored schedule: runs a pipeline, or creates a card from
 *  `taskTemplate`, on a 5-field cron in an IANA timezone. CRUD in
 *  src/services/schedules.ts, cron/timezone rules in
 *  src/core/schedule-time.ts. See docs/SDD-schedules.md §3.2. */
export interface ScheduleDef {
  id: string;
  name: string;
  kind: ScheduleKind;
  /** kind "pipeline" only. */
  pipelineId?: string;
  /** Pipeline input, kind "pipeline" only. */
  input?: string;
  /** The pipeline's repo, or the task's repo when `taskTemplate.repo`
   *  is unset. */
  repo?: string;
  /** kind "task" only. */
  taskTemplate?: ScheduleTaskTemplate;
  cron: string;
  timezone: string;
  enabled: boolean;
  /** How late a fire may still happen, in hours; 0 = never catch up. */
  catchUpHours: number;
  /** ISO UTC. Undefined when disabled. */
  nextRunAt?: string;
  /** When it last fired or skipped. */
  lastRunAt?: string;
  lastOutcome?: ScheduleOutcome;
  lastError?: string;
  /** Pipeline root card id, or the created card id. */
  lastRunId?: string;
  createdAt: string;
  updatedAt: string;
}

/** The shape of one described-but-blocked MCP tool call — both the
 *  agent's own request (TaskResult.mcpApprovalRequest, parsed by
 *  parse-mcp-approval-request.ts out of a trailing ```mcp-approval-
 *  request``` fenced block) and the durable record of it a human acts on
 *  (TaskCard.pendingMcpApproval) share this exact shape, so there's
 *  never a lossy translation between "what the agent asked for" and
 *  "what the board shows a human." See docs/SDD-mcp-orchestration.md
 *  §3.5. */
export interface McpApprovalRequest {
  server: string;
  tool: string;
  args: unknown;
  reason: string;
}

/** A pipeline step's mandated final-message contract: a
 *  ```pipeline-handoff``` fenced block containing this shape. See
 *  parsePipelineHandoff, the only code allowed to construct one from raw
 *  text. `next` is required for a "choose" step, optional (and ignored)
 *  for an "all" (fan-out) step — the parser doesn't know which kind of
 *  step produced this, so it accepts either shape; pipeline-runner.ts is
 *  what enforces the per-step requirement. `data` is a free-form object
 *  the next step's composed prompt is built from — see
 *  docs/SDD-pipelines.md §3.4/§3.5. */
export interface PipelineHandoff {
  next?: string;
  data?: Record<string, unknown>;
  note?: string;
}

/** A registered project/repo — the durable backing for what
 *  `TaskCard.repo` today is just a free-typed string for. See
 *  src/services/projects.ts (storage/CRUD, two creation paths: a local
 *  folder already on disk, or a fresh GitHub clone). */
export interface Project {
  id: string;
  name: string;
  path: string;
  source: "local" | "github";
  sourceUrl?: string;
  createdAt: string;
  /** A cached, one-paragraph plain-language summary of what this project
   *  does — see src/services/project-eli5.ts. Generated lazily (on the
   *  first `GET /projects/:id/eli5` that finds it missing) and cached
   *  here rather than regenerated on every board render — an LLM call
   *  per page load would be both slow and a real, avoidable cost.
   *  Undefined until first generated. */
  eli5?: string;
  /** When `eli5` was last (re)generated — undefined alongside `eli5`
   *  itself. Lets the UI show staleness and offer a manual refresh
   *  rather than silently trusting a summary that may predate the
   *  project's current state. */
  eli5UpdatedAt?: string;
  /** The checks a card's work must pass in its worktree before it lands
   *  in this repo (src/services/merge-gate.ts): argv arrays, run in
   *  order. Undefined or empty means no gate (recorded as `gate:
   *  "none"`). Seeded for wissel's own checkout. */
  mergeGate?: string[][];
  /** Per-command gate timeout; default DEFAULT_GATE_TIMEOUT_MS (10 min). */
  mergeGateTimeoutMs?: number;
  // Per-project execution settings (src/services/project-settings.ts,
  // docs/SDD-project-settings.md), set with POST /projects/:id/settings.
  // Undefined means today's Bun/TypeScript defaults. Read per run by
  // ProjectStore.settingsFor(task.repo) / worktreeSetupFor(task.repo):
  // `verification` (WriteExecutor/CodexWriteExecutor), `sandboxAllowedDomains`
  // (WriteExecutor) and `worktreeSetup` (worktree creation) are consumed so
  // far; `protectedPaths` is stored only.
  /** Hosts added to SANDBOX_ALLOWED_DOMAINS for this repo's sandboxed
   *  commands (mergeAllowedDomains, src/executors/sandbox.ts): bare
   *  hostnames, `*.` prefix allowed, at most 20. */
  sandboxAllowedDomains?: string[];
  /** The checks an implementer must run (argv arrays), and the
   *  command-scoped Bash grants that let it (each passes grantError).
   *  When set, `allowedTools` replaces WriteExecutor's BASE_ALLOWED_TOOLS
   *  and `commands` render the write-tier contract's tokens
   *  (src/core/verification.ts). */
  verification?: { commands: string[][]; allowedTools: string[] };
  /** Argv commands run once in a new worktree (e.g. `uv sync`), before
   *  the agent starts. Read: runWorktreeSetup (src/services/worktree.ts). */
  worktreeSetup?: string[][];
  /** Repo-relative globs agents may not modify. */
  protectedPaths?: string[];
  /** The harness every new card in this repo asks to run on, when the
   *  card names none of its own (`POST /tasks` fills
   *  `TaskCard.harnessOverride` from it). A card's own `harnessOverride`
   *  wins. Derived cards (reviews, retries, planner subtasks,
   *  integrators) inherit their parent's. docs/SDD-project-harness.md. */
  harness?: string;
  /** Regular expression sources that find a ticket key (`ABC-123`) in a
   *  card title, branch name or commit subject; the first match wins.
   *  Unset means any `PROJ-123`-shaped key. src/services/ticket-refs.ts. */
  ticketPatterns?: string[];
  /** Patterns for references that are not tickets (a decision or spec
   *  id): shown as plain labels next to a branch, never linked. */
  referencePatterns?: string[];
  /** Appended to the body of every card started with POST /tasks in
   *  this repo (src/core/card-templates.ts, docs/SDD-coordinator.md
   *  §3.2, §4.16). */
  cardRules?: string;
  /** A markdown brief per kind of card, with {placeholders}; POST /tasks
   *  with `template` renders one and refuses empty required ones. */
  cardTemplates?: Partial<Record<CardTemplateKind, string>>;
  /** Environment for this repo's card runs, merge gate and worktree
   *  setup, such as TMPDIR on a disk with room (docs/SDD-coordinator.md
   *  §3.2, §4.12). Never credentials: validateProjectEnv refuses names
   *  that look like one, and anything that would change which account
   *  or which tools run. */
  env?: Record<string, string>;
  /** How a finished card lands: unset is a local merge into the
   *  checkout; "pull-request" pushes and opens a PR
   *  (src/services/delivery.ts, docs/SDD-coordinator.md §4.5). */
  delivery?: Delivery;
  /** How reviews decide (§4.6): rounds, blocking severities, the cap. */
  reviewPolicy?: ReviewPolicy;
}

/** Which needs-me state a card is in. See NeedsYou. */
export type NeedsYouKind = "mcp-approval" | "grant-tools" | "escalated" | "merge-after" | "merge" | "blocked-on" | "review" | "report" | "failed" | "no-match" | "owner-task" | "conflict-landed" | "stalled";

/** Where a waiting card belongs. `human`: a decision only Milton can
 *  make; it always carries `why` and a non-empty `checklist`. `next-step`:
 *  finished work waiting on one mechanical step (an approved merge, a
 *  dependency landing, closing a passed review report), no reading
 *  needed. */
export type NeedsYouLane = "human" | "next-step";

/** What a card that needs Milton wants, and the one button that resolves
 *  it. Derived on read by deriveNeedsYou (src/services/needs-you.ts),
 *  never stored. */
export interface NeedsYou {
  kind: NeedsYouKind;
  lane: NeedsYouLane;
  /** Machine form: "merge", "merge-after:1a2b3c4d", "escalated",
   *  "mcp-approval", "grant-tools", "blocked-on:1a2b3c4d escalated",
   *  "review", "report", "failed", "no-match". */
  value: string;
  /** One human line for the Needs me row. */
  line: string;
  /** Why the card is waiting, in full sentences: what happened, and why
   *  it can't move on its own. */
  why: string;
  /** human lane: the steps to resolve it, in order, each one a tick-box. */
  checklist?: string[];
  /** escalated/grant-tools: the full reason text. */
  reason?: string;
  reasonSource?: "escalation" | "reviewer" | "implementer" | "none";
  /** escalated/grant-tools: (pushbackCount ?? 0) + 1, the reviewer
   *  rejections so far (same rule as board-lanes.js needsYouReason). */
  rounds?: number;
  /** grant-tools: task.suggestedGrants. */
  grants?: string[];
  blocker?: { id: string; id8: string; status: TaskCard["status"] | "missing" };
  action: { label: string; href: string; method: "GET" | "POST" };
}

export interface TaskCard {
  id: string;
  /** The principal that created this card (docs/SDD-identity-and-
   *  permissions.md §3.6). Unset for a card the system spawned. */
  createdByPrincipalId?: string;
  /** The principal whose authority this card runs under: its creator,
   *  or for a spawned card the parent's. */
  authorizedByPrincipalId?: string;
  title: string;
  body: string;
  labels: string[];
  /** Required only for a task that will route to a write- or
   *  bash-capable agent (checked against `toolAccess`, not `tier`
   *  directly, at `POST /tasks` time — see src/api/server.ts). A task
   *  that resolves to a readonly, no-file-access agent (e.g. "check
   *  Jira, post to Slack") can omit this entirely; its run's `cwd`
   *  falls back to a scratch directory instead — see
   *  resolveScratchWorkspace, src/services/scratch-workspace.ts, and
   *  docs/SDD-mcp-orchestration.md §3.3/§4 (Subtask 5). Undefined means
   *  "no repo named," never "unknown" — a task that's never been
   *  routed yet can still legitimately have no repo. */
  repo?: string;
  /** dispatched: routed to a write-tier agent and handed off — wissel
   *  isn't the one running it, so it waits for an external result.
   *  no-match: routing stopped before spend because nothing matched
   *  confidently; see the task's recorded RoutingDecision for why.
   *  pending-review: an implementer's result is queued for a reviewer
   *  agent's automated pass, distinct from `review` (a human's queue).
   *  escalated: a reviewer requested changes `pushbackCount` times
   *  without resolution and kicked it to a human — see
   *  `escalationContext`. */
  status: "inbox" | "ready" | "running" | "dispatched" | "review" | "done" | "failed" | "no-match" | "pending-review" | "escalated";
  routedTo?: string;
  /** Task ids this one is blocked on. Absent/empty means unblocked. */
  dependsOn?: string[];
  /** Set when this task is a follow-up spawned by another — distinct
   *  from dependsOn, which only means "blocked until." When present,
   *  routing restricts candidates to the parent's routed agent's
   *  declared `handoffs`, if it has any (see AgentDef.handoffs). */
  parentTaskId?: string;
  /** Which Harness actually ran this — set once wissel starts executing
   *  it locally (readonly, or write-tier with executeWriteTier on),
   *  before the run finishes, so the board can show it as active live.
   *  Never set for a `dispatched` task: wissel hands those to agetor and
   *  has no visibility into which harness agetor runs them under. */
  harness?: string;
  /** Per-task model override — see the precedence order documented next
   *  to CostProfile. Undefined means "no task-level override," falling
   *  through to Harness.model / AgentDef.costProfile.model. An
   *  unresolvable explicit value here fails the run loud, never
   *  silently falls back to a lower-precedence model. */
  model?: string;
  /** A human/API request for which Harness this task should run under —
   *  distinct from `harness` above: `harnessOverride` is a request set
   *  before the task runs, `harness` is a fact stamped once it actually
   *  starts running and is never read back for dispatch. Undefined
   *  means "no request," so routing/dispatch picks a harness the normal
   *  way (HarnessPool.acquire). An id that doesn't resolve to a real,
   *  enabled harness fails the run loud rather than silently falling
   *  back to the normal pick. */
  harnessOverride?: string;
  /** The branch this card's work is built on and lands on, instead of
   *  whatever branch happens to be checked out in `repo`. Set at
   *  creation (POST /tasks) and validated by `validateMergeTarget`
   *  (src/services/worktree.ts). Undefined keeps today's behaviour: the
   *  worktree branches off the repo's HEAD and the merge fast-forwards
   *  HEAD. docs/SDD-merge-target.md. */
  mergeTarget?: string;
  /** A short name people use for this piece of work, such as "A4"
   *  (docs/SDD-coordinator.md §3.3). Unique per project among live cards
   *  until workstreams exist; every attempt and review of the same work
   *  carries it. */
  key?: string;
  /** The workstream this card belongs to (docs/SDD-coordinator.md §3.1).
   *  Within a workstream, `key` is unique across all its projects. */
  workstreamId?: string;
  /** Which attempt this is within its review lineage: 1 for the first,
   *  and one more for each pushback re-attempt. A review card carries
   *  the round it reviews. Unset on cards made before rounds were
   *  recorded: read it with `roundOf`. */
  round?: number;
  /** The pull request this card's work was delivered as
   *  (docs/SDD-coordinator.md §4.5). `head` is the full commit sha the
   *  PR pointed at when it was recorded. */
  pr?: TaskPullRequest;
  /** Review tier and review-card details (docs/SDD-coordinator.md §4.6).
   *  Only `review.tier` is set from outside; the rest is Wissel's. */
  review?: CardReview;
  /** Start conditions (docs/SDD-coordinator.md §4.8): the sweep leaves
   *  the card alone until every one holds, as it does for dependsOn. */
  waitsFor?: StartCondition[];
  /** Repo-relative paths the work will touch, as its brief or plan names
   *  them. Used to warn when another open card or PR touches the same
   *  ones (src/services/start-conditions.ts findOverlaps). */
  files?: string[];
  /** A task-level override of the routed agent's own declared
   *  `mcpAccess` — same "task override beats the manifest-level default"
   *  shape as `harnessOverride`/`model` above, just for MCP grants
   *  instead of harness/model choice. Read by every executor as
   *  `task.mcpAccessOverride ?? agent.mcpAccess` (see readonly.ts/
   *  write.ts/codex-readonly.ts/codex-write.ts) — undefined (every task
   *  before this field existed) falls straight through to the routed
   *  agent's own manifest declaration, byte-identical to today.
   *
   *  This is this subtask's own concrete mechanism for §3.5/§6's
   *  "narrow follow-up run scoped to exactly the one named tool call" —
   *  the SDD names the *shape* ("whose mcpAccess is scoped to exactly
   *  the one server+tool") but TaskCard itself has no `mcpAccess` field
   *  to scope (only AgentDef does); routing a follow-up to an existing
   *  agent and narrowing just *that task's* grant via this override,
   *  rather than fabricating a one-off AgentDef per approval, is the
   *  cleanest fit with the override pattern this codebase already
   *  established for harness/model. See `POST
   *  /tasks/:id/mcp-approval/approve`, src/api/server.ts.
   *
   *  Presence of this field (not its contents) is also the exact signal
   *  readonly.ts/write.ts use to set RunClaudeOptions.mcpAccessPreApproved
   *  — the one named server+tool pair here is, by construction, the one
   *  a human just approved, so it's treated as `auto` for this run
   *  regardless of the server's own still-`approval-required`
   *  declaration (see mcpAccessPreApproved's own doc comment in
   *  claude-cli.ts). Without that bypass, the follow-up would re-resolve
   *  the same tool against the same server declaration and land right
   *  back in `pendingApproval` — an approval that can never actually
   *  execute. */
  mcpAccessOverride?: { server: string; tools: string[] }[];
  /** Set when a result for this task carried `TaskResult
   *  .mcpApprovalRequest` (see finishResult, src/core/orchestrator.ts) —
   *  the durable, human-facing record of the one blocked MCP call an
   *  agent described wanting to make, landed on the existing `"review"`
   *  human queue rather than a new status value (mirrors how
   *  `escalationContext` reuses `"escalated"` instead of inventing a
   *  parallel status). Like `escalationContext`, this is never cleared
   *  once resolved (approve/deny) — `status` moving off `"review"` is
   *  what the board UI actually gates showing the approval panel on, not
   *  this field's presence alone. See `POST /tasks/:id/mcp-approval/
   *  {approve,deny}`, docs/SDD-mcp-orchestration.md §3.5/§6. */
  pendingMcpApproval?: McpApprovalRequest;
  /** How many times a reviewer has sent this task's lineage back with
   *  `changes_requested`. Incremented each pushback round; distinct from
   *  a plain retry count because it's scoped to the review loop, not to
   *  execution failures. Undefined/0 means never pushed back. */
  pushbackCount?: number;
  /** Groups every attempt in one review-pushback chain (original attempt
   *  plus every re-attempt spawned by `changes_requested`) under a single
   *  id, set on the first attempt and carried forward by each
   *  `supersededBy` re-attempt — how a human or the board reconstructs
   *  "everything that happened trying to land this card" across rows
   *  that are otherwise separate TaskCards. */
  reviewLineageId?: string;
  /** Id of the re-attempt TaskCard spawned to replace this one after a
   *  pushback — set on the superseded (old) card, never on the new one.
   *  Undefined means either this card hasn't been superseded, or it IS
   *  the newest attempt in its lineage. */
  supersededBy?: string;
  /** Why a task landed on `escalated` instead of another pushback round
   *  — e.g. pushbackCount hit its limit, or the reviewer's feedback was
   *  the same unresolved issue twice in a row. Set only when
   *  status === "escalated"; a human reads this instead of replaying the
   *  whole reviewLineageId chain to find out why it stalled. */
  escalationContext?: string;
  /** Set when a claude-cli run failed with a detected session-limit
   *  (429) error whose reset time could be parsed — see
   *  parseSessionLimitReset and runClaude in
   *  src/executors/claude-cli.ts. `finishResult` reschedules the task
   *  (Board.scheduleRetry) instead of failing it outright; `sweep()`
   *  treats a task with a future `retryAfter` as ineligible, the same
   *  way a blocked `dependsOn` is. ISO timestamp; undefined means no
   *  pending retry. */
  retryAfter?: string;
  /** "Start at": a person's choice that this card isn't routed or run
   *  before this time (docs/SDD-schedules.md §4). ISO timestamp, UTC,
   *  validated by validateNotBefore (src/core/not-before.ts). `sweep()`
   *  skips the card until it passes and the wake timer comes back for it
   *  on a quiet board. Separate from `retryAfter` on purpose: that one is
   *  the system's, cleared on routing and paired with `resumeSessionId`;
   *  this one stays on the card, visible, and is NOT cleared on routing.
   *  Only a manual Run (Orchestrator.runNow) clears it, as the person
   *  overriding their own earlier choice. */
  notBefore?: string;
  /** The ScheduleDef that made this card: a card created by a task
   *  schedule, or a scheduled pipeline run's root card. Its schedule's
   *  `lastRunId` points back here, so the two link both ways
   *  (docs/SDD-schedules.md §3.2). Undefined for every card a person or
   *  agent made. */
  scheduleId?: string;
  /** The `claude -p` session a session limit (429) cut off, set with
   *  `retryAfter` by Board.scheduleRetry. The retry runs `claude
   *  --resume <id>` and carries on from where it stopped instead of
   *  starting over (runClaude); a session that can't be found falls back
   *  to a fresh run. Cleared once a run finishes without another 429.
   *  docs/proposal-agent-run-efficiency.md item 2. */
  resumeSessionId?: string;
  /** Tool grants the reviewer said the work needs and the implementer
   *  was refused, offered on an escalated card as one-click "Grant and
   *  retry" (POST /tasks/:id/escalation/grant-and-retry). Each passed
   *  validateExtraAllowedTools. Set only with status "escalated". */
  suggestedGrants?: string[];
  /** Stamped by Board.move every time this task's status transitions to
   *  `"done"` — the one reliable "became done" marker, since every path
   *  that can produce `done` (finishResult's several branches,
   *  resumeAfterApproval, a human's `POST /tasks/:id/merge`) goes
   *  through `move()`. Re-entering `done` refreshes it — last time in
   *  wins, no special-casing for a hypothetical re-open. What
   *  `findArchivableRoots` (src/core/archive-scheduler.ts) measures the
   *  24h auto-archive threshold against. ISO timestamp; undefined means
   *  this task has never been `done`. See docs/SDD-task-archiving.md
   *  §3.2. */
  doneAt?: string;
  /** Set by Board.archive — a visibility concern layered on top of
   *  `status`, exactly like `supersededBy`: an archived task keeps
   *  whatever status it had, is never deleted, and stays queryable by
   *  id. Only the default board/swimlane views stop showing it (UI-layer
   *  filtering, not a `Board.list()` behavior change — see
   *  docs/SDD-task-archiving.md §3.1). Archiving cascades down the
   *  `parentTaskId` tree from whatever id was archived; `Board.unarchive`
   *  clears this on exactly one row and never cascades (§3.6). ISO
   *  timestamp; undefined means not archived. */
  archivedAt?: string;
  /** Which stored PipelineDef this task belongs to — set on the root
   *  pipeline task and every one of its step tasks, undefined for every
   *  non-pipeline task. See docs/SDD-pipelines.md §3.7. */
  pipelineId?: string;
  /** Groups every task under one pipeline run — the root task and every
   *  step task it spawned. Undefined on the root task itself (its own id
   *  IS the run id, the same "reuse the originating id" pattern
   *  `reviewLineageId` already established — see resolveRunId,
   *  src/core/pipeline-runner.ts); always explicitly set on every step
   *  task. */
  pipelineRunId?: string;
  /** Which step in the pipeline definition's graph this task is a live
   *  instance of. Undefined on the root task (which isn't a step
   *  instance itself). */
  pipelineStepId?: string;
  /** Absolute directory paths a write-tier run grants its `claude`
   *  subprocess access to, beyond its own isolated worktree — passed
   *  straight through as `--add-dir` (see WriteExecutor,
   *  src/executors/claude-cli.ts's `runClaude`). Every write-tier task
   *  otherwise only ever touches its own worktree path (`task.repo` is
   *  overridden to it before the subprocess spawns — see
   *  createTaskWorktree's own doc comment on why: isolating from a
   *  live, possibly-watched source tree); `claude`'s own sandbox denies
   *  file/Bash access to anything outside that, confirmed live (see
   *  docs/SDD-pipeline-automation.md's Subtask 3 smoke-test notes: "a
   *  `cat` on a file outside the worktree was correctly denied"). The
   *  one task that genuinely needs to reach outside its own worktree is
   *  the auto-spawned conflict-resolution follow-up
   *  (`maybeSpawnConflictIntegrator`, src/core/orchestrator.ts): the
   *  real conflict it's resolving sits in the *original* repo's own
   *  working tree (where `mergeTaskWorktree`'s `git merge` actually
   *  ran), a different absolute path from this follow-up's own fresh
   *  worktree. Undefined (every task before this field existed) passes
   *  no `--add-dir` at all — byte-identical argv to today. */
  extraAllowedDirs?: string[];
  /** Extra `--allowedTools` entries (Bash command-prefix grants, e.g.
   *  `"Bash(git -C /some/repo status:*)"`) a write-tier run gets beyond
   *  WriteExecutor's own fixed `Bash(bun test:*)`/`Bash(bun run
   *  typecheck:*)` pair — see src/executors/write.ts. `extraAllowedDirs`
   *  (above) only grants file-system/`--add-dir` access to a path
   *  outside a run's own worktree; it does NOT make `claude`'s own
   *  `acceptEdits` Bash gating reliably allow a specific command against
   *  that path — confirmed live (see RunClaudeOptions.allowedTools' own
   *  doc comment): `--add-dir` and `--allowedTools` are separate gates,
   *  and granting one never implies the other. `maybeSpawnConflictIntegrator`
   *  (src/core/orchestrator.ts) is the one caller that sets this today —
   *  its follow-up task's entire job is to run `git -C <originalRepo>
   *  status/diff/add/commit` against a path outside its own worktree,
   *  which needs both grants together to actually succeed. Undefined
   *  (every task before this field existed) adds nothing to
   *  `allowedTools` — byte-identical argv to today. */
  extraAllowedTools?: string[];
  /** What this card wants from Milton, when it needs him. Derived on
   *  read (GET /tasks, GET /tasks/:id) by needsYouFor
   *  (src/services/needs-you.ts) and never stored: Board never writes
   *  it, and a card read straight from Board never carries it. */
  needsYou?: NeedsYou;
}

/** A named execution backend wissel can run work under — a tool (which
 *  CLI, or the raw API) plus an account (which authenticated identity).
 *  Distinct from AgentDef: an agent is a routing-target descriptor
 *  ("what kind of work is this"); a Harness is "which credentialed
 *  process actually runs it." See docs/SDD-execution-harnesses.md.
 *
 *  "anthropic-api" calls the Anthropic Messages API directly — no
 *  subprocess, no file/tool access, just a prompt in and an answer out
 *  (see ApiExecutor). It exists for agents/skills that genuinely don't
 *  need claude-cli's full agentic harness. "codex-cli" is OpenAI's Codex
 *  CLI (binary `codex`) — a second full agentic subprocess harness,
 *  same shape as claude-cli, just a different tool/account pair (see
 *  docs/SDD-codex-cli-harness.md). */
export type HarnessTool = "claude-cli" | "anthropic-api" | "codex-cli";

/** One TaskCard.waitsFor condition. `pr-merged` names the PR on GitHub
 *  (`org/repo`); `path-on-main` names a registered project's checkout. */
export type StartCondition =
  | { kind: "card-done"; cardId: string }
  | { kind: "pr-merged"; repo: string; number: number }
  | { kind: "path-on-main"; repo: string; path: string }
  /** Held from the coordinator window (docs/SDD-coordinator.md §4.14):
   *  never met. Releasing the card removes it. */
  | { kind: "held"; at?: string };

/** TaskCard.pr. */
export interface TaskPullRequest {
  number: number;
  url: string;
  /** Full 40-character commit sha. */
  head: string;
  /** The head a review passed on. Unset on a PR recorded before this
   *  existed: then `head` is taken as reviewed. A merge-forward moves
   *  `head` and leaves this, so the PR can't be armed until a re-review
   *  (or the policy's keepPass) catches it up. */
  reviewedHead?: string;
  /** What the PR watcher last saw (src/services/pr-watcher.ts,
   *  docs/SDD-coordinator.md §4.7). Unset until its first look. */
  watch?: PrWatch;
}

/** A card's life past `done` once it is a PR: open, ready to merge
 *  (the reviewed head, checks green, nothing in the way), merged, or
 *  closed without merging. */
export type PrLifecycle = "landed" | "ready" | "merged" | "closed";

export interface PrWatch {
  lifecycle: PrLifecycle;
  /** Checks on the PR's current head. */
  checks: { state: "passing" | "failing" | "pending" | "none"; headSha: string; failing: string[] };
  mergeable: "clean" | "dirty" | "blocked" | "behind" | "unknown";
  /** Auto-merge is on for the PR. */
  armed: boolean;
  draft: boolean;
  base: string;
  /** Why the PR may not be armed now, or null when it may be (§4.7). */
  armBlockedBy: string | null;
  observedAt: string;
}

/** The attempt number of a card, for cards made before `round` was
 *  stored too: one more than its pushback count. */
export function roundOf(task: Pick<TaskCard, "round" | "pushbackCount">): number {
  return task.round ?? (task.pushbackCount ?? 0) + 1;
}

export interface Harness {
  id: string;
  tool: HarnessTool;
  label: string;
  enabled: boolean;
  /** claude-cli and codex-cli only: env overrides applied to the spawned
   *  process — how a harness picks an already-authenticated account
   *  without wissel holding a secret itself. A pointer (e.g.
   *  CLAUDE_CONFIG_DIR, CODEX_HOME) to credentials that already live
   *  somewhere else, never a raw API key/token value. */
  env?: Record<string, string>;
  /** anthropic-api only: the NAME of the environment variable holding
   *  the API key (e.g. "ANTHROPIC_API_KEY_PERSONAL") — read at request
   *  time, never stored on the Harness itself. Same "pointer, not
   *  secret" contract as `env` above, since an API key is a real secret
   *  and can't live inline in a checked-in harnesses.yaml the way a
   *  config-dir path can. Undefined means "resolve ambiently" — the
   *  SDK's own ANTHROPIC_API_KEY / ANTHROPIC_AUTH_TOKEN resolution. */
  apiKeyEnv?: string;
  /** Why `enabled` is false, when it's false for a reason other than a
   *  human's own choice — e.g. "not authenticated" (set by
   *  validateHarness/discovery). Undefined when enabled is true, OR
   *  when a human explicitly disabled it themselves (see
   *  HarnessPool.setEnabled) — the "Manage harnesses" panel needs to
   *  tell "disabled because you turned it off" apart from "disabled
   *  because it can't work right now" without guessing from context.
   *  See docs/SDD-harness-enable-disable.md §4. */
  disabledReason?: string;
  /** Per-harness default model — only meaningful once resolved through
   *  the precedence order documented next to CostProfile (it sits below
   *  TaskCard.model and above AgentDef.costProfile.model). Undefined
   *  means "no harness-level default," falling through to
   *  costProfile.model. */
  model?: string;
  /** Most tasks this harness runs at once. Once `HarnessPool.activeCount`
   *  reaches it, the harness counts as busy and `acquire()` skips it (an
   *  explicit `harnessOverride` onto it fails loud instead). Undefined
   *  means unlimited. Must be a positive integer. See
   *  docs/SDD-agent-harness-preference.md §3.3. */
  maxConcurrent?: number;
  /** Whose account this is (docs/SDD-identity-and-permissions.md §4.7):
   *  a principal id. Undefined means no owner is named, and the harness
   *  runs any card, as every harness did before ownership existed. */
  ownerPrincipalId?: string;
  /** True lets a harness with an owner run cards anyone authorized.
   *  Otherwise a harness with an owner runs only cards its owner
   *  authorized (HarnessPool.mayRun). */
  shared?: boolean;
}

/** An external tool surface an agent can reach once it's running — Slack,
 *  a database, a ticketing system, etc. Distinct from Harness on purpose:
 *  a Harness answers "whose account does the CLI process run as"
 *  (identity/auth); an McpServer answers "what capability can the agent
 *  reach" (capability). Orthogonal axes — never bolted onto Harness
 *  itself. See docs/SDD-mcp-orchestration.md §3.1.
 *
 *  Unlike HarnessPool.acquire(), which picks exactly one harness per
 *  task (only one account can drive a given CLI process), a single
 *  agent run may use multiple MCP servers at once — each one
 *  independently acquired/released as its own tools get called. See
 *  McpServerPool in mcp-server-pool.ts. */
export interface McpServer {
  id: string;
  label: string;
  transport: { kind: "stdio"; command: string; args: string[] } | { kind: "sse" | "http"; url: string };
  /** Name-the-env-var-never-the-value — same pointer convention
   *  Harness.env/apiKeyEnv already hold. */
  env?: Record<string, string>;
  /** Enforced by `splitGrantsByTrust` (mcp-config.ts) at dispatch time —
   *  an `approval-required` tool is excluded from `--allowedTools`
   *  regardless of the agent's own `mcpAccess` grant, triggering the
   *  describe-don't-execute approval flow instead of a real call (see
   *  docs/SDD-mcp-orchestration.md §3.5/§6 Subtask 3). Editable per-tool
   *  after registration via `POST /mcp-servers/:id/tools/:tool/trust`
   *  (§6 Subtask 6) — `McpServerPool.setToolTrust`/
   *  `setMcpServerToolTrust` in mcp-manifest.ts. */
  tools: { name: string; trust: "auto" | "approval-required" }[];
  enabled: boolean;
  /** Why `enabled` is false, when it's false for a reason other than a
   *  human's own choice — e.g. "not reachable" (set by a failed
   *  reachability check). Mirrors Harness.disabledReason's own role. */
  disabledReason?: string;
}

export interface Candidate {
  agentId: string;
  score: number;
  reason: string;
}

export interface RoutingDecision {
  taskId: string;
  matchedTags: string[];
  /** Every candidate considered, ranked. The rejected ones and their
   *  scores are the debugging surface for a wrong route. */
  candidates: Candidate[];
  /** Null when nothing was confident enough to dispatch — a zero match,
   *  a weak match, or an unresolved tie. Never a guess. */
  selected: string | null;
  /** False stops the task before spend: no executor runs, no cost is
   *  incurred. See `reason` for which no-confident-match case this was. */
  confident: boolean;
  reason: string;
  strategy: "rule" | "embedding" | "llm" | "manual";
  decidedAt: string;
}

export interface TaskResult {
  taskId: string;
  agentId: string;
  ok: boolean;
  summary: string;
  artifacts?: string[];
  /** Actual spend, when known. Estimated cost is logged at dispatch time
   *  regardless; this fills in the real number once the run is over. */
  actualCost?: number;
  /** Which Harness actually ran this, when one was picked. */
  harnessId?: string;
  /** Set by WriteExecutor/CodexWriteExecutor when the run happened
   *  inside an isolated git worktree instead of editing task.repo
   *  directly — see docs/SDD-worktree-isolation.md. `GET /tasks/:id/diff`
   *  reads this path instead of task.repo when present; `POST
   *  /tasks/:id/merge`/`/discard` act on it. Never set for a read-only
   *  run, or a dispatched task wissel never executed itself. */
  worktree?: { path: string; branch: string; base?: string };
  /** The commit the merge path fast-forwarded task.repo to when this
   *  result's worktree landed (mergeTaskWorktree), with `mergedAt`.
   *  Written by Board.recordMerge, never by recordResult. Crash recovery
   *  proves "merged" from this (`git merge-base --is-ancestor`), not
   *  from the commit log. Undefined until landed, and on rows from
   *  before the field existed. */
  mergedSha?: string;
  mergedAt?: string;
  /** Subagents this run spawned — claude-cli only (see
   *  docs/SDD-subagent-visibility.md; no codex-cli equivalent has been
   *  checked). Undefined when the harness/executor doesn't report this,
   *  or when it's exactly zero — set only when count > 0, so absence
   *  always means "nothing to show," never "unknown." */
  subagents?: { count: number; failed: number; byType: Record<string, number> };
  /** Set when this result came from a reviewer agent pass — same shape
   *  as ReviewVerdict, flattened onto TaskResult so the board/orchestrator
   *  can read a review outcome without a second lookup. Undefined for a
   *  non-review run. */
  verdict?: "approve" | "changes_requested";
  /** The reviewer's feedback text, paired with `verdict`. Undefined
   *  whenever `verdict` is. */
  reviewFeedback?: string;
  /** The review's severity counts, when it gave them (ReviewVerdict.severity). */
  reviewSeverity?: ReviewSeverity;
  /** A decision card's parsed output (src/services/decisions.ts). */
  decision?: DecisionOutput;
  /** Set when this result came from a planner pass that produced a
   *  decomposition — same shape as SubtaskPlanItem[], flattened onto
   *  TaskResult so the orchestrator can spawn the real subtask cards
   *  without a second lookup. Undefined for every other run. */
  subtaskPlan?: SubtaskPlanItem[];
  /** Set by runClaude when a failure was specifically a detected
   *  claude-cli session-limit (429) error with a parseable reset time —
   *  see parseSessionLimitReset. `ok` is still `false` alongside this;
   *  `finishResult` checks `retryAfter` before the plain `!ok` branch
   *  and reschedules instead of failing the task outright. ISO
   *  timestamp; undefined for every other kind of failure (or a
   *  success). */
  retryAfter?: string;
  /** What `claude -p` refused this run, as comparable keys
   *  ("Bash: bun install"; see src/core/permission-denials.ts).
   *  Undefined when nothing was refused. The next attempt and its
   *  reviewer are told (spawnPushbackImplementer, spawnReviewerTask). */
  permissionDenials?: string[];
  /** How many raw `permission_denials` this `claude -p` run's result
   *  JSON carried (not deduplicated, unlike permissionDenials). On the
   *  telemetry result event; docs/SDD-write-tier-sandbox.md's target is
   *  a median <= 1 per implementer run. Undefined when no result JSON
   *  was parsed and for non-claude executors. */
  denials?: number;
  /** Whether this `claude -p` run's Bash ran in the OS sandbox ("on"),
   *  under the allowlist ("off"), or under the allowlist because the
   *  startup preflight found the sandbox can't start ("unavailable").
   *  See src/executors/sandbox.ts. Undefined for non-claude executors. */
  sandbox?: "on" | "off" | "unavailable";
  /** Token use of this `claude -p` run, from its result JSON (see
   *  RunUsage). Recorded on the telemetry result event; `bun run
   *  usage:report` reads it. Undefined for a run that produced no result
   *  JSON (spawn failure, unparseable output) and for non-claude
   *  executors. docs/proposal-agent-run-efficiency.md item 1. */
  usage?: RunUsage;
  /** The `claude -p` session this run used. On a session-limit (429)
   *  result, finishResult stores it on the card so the retry resumes the
   *  same conversation (TaskCard.resumeSessionId). */
  sessionId?: string;
  /** True when this run resumed an earlier session cut off by a session
   *  limit (`claude --resume`), instead of starting over. */
  resumed?: boolean;
  /** The claude.ai/code URL of this run's Remote Control session, when
   *  the run had Remote Control on and claude accepted it
   *  (RunClaudeOptions.remoteControl). Stored in task_results. */
  remoteSessionUrl?: string;
  /** Commands the reviewer says the next attempt needs and was refused
   *  (the optional `grants` field of its review-verdict block), as tool
   *  grant patterns like "Bash(bun run build:*)". Read by
   *  resumeAfterReviewVerdict, which escalates with them as suggested
   *  grants instead of pushing back again. */
  reviewGrants?: string[];
  /** Set when this result came from a pipeline step's own
   *  pipeline-handoff contract — see PipelineHandoff, parsePipelineHandoff.
   *  Nested (unlike verdict/reviewFeedback's flat fields) because every
   *  one of its own fields is independently optional (an "all"/fan-out
   *  step's handoff has no `next` at all) — a single nested field is
   *  what lets finishResult/pipeline-runner.ts tell "this is a genuine,
   *  parsed pipeline-handoff result" apart from "not a pipeline result at
   *  all" unambiguously, which no combination of optional flat fields
   *  could. Undefined for every non-pipeline-step run. */
  pipelineHandoff?: PipelineHandoff;
  /** What MCP tools were actually called during this run — server id,
   *  tool name, the arguments Claude sent, the result that came back, and
   *  whether that call succeeded. Parsed out of the same stream-json
   *  tool-call/tool-result event pair the live-output pipe already
   *  carries (see docs/SDD-live-task-output.md), filtered to only the
   *  tool_use blocks whose name matches one of this run's granted
   *  mcpAccess tools — see parseMcpCalls, src/executors/parse-mcp-calls.ts.
   *  Lets a later review step read "were the right tool calls made"
   *  instead of only ever a diff. Undefined means no MCP calls happened,
   *  or this run didn't declare mcpAccess at all — same "absence always
   *  means nothing to show, never unknown" discipline
   *  TaskResult.subagents already holds. See
   *  docs/SDD-mcp-orchestration.md §3.4. */
  mcpCalls?: { server: string; tool: string; args: unknown; result: unknown; ok: boolean }[];
  /** When the board recorded this result (ISO), stamped by
   *  Board.recordResult. Undefined for results recorded before the
   *  column existed; the feed (src/services/feed.ts) falls back to the
   *  task's telemetry for those. */
  finishedAt?: string;
  /** Set when this run had at least one pending-approval MCP grant (see
   *  splitGrantsByTrust, src/executors/mcp-config.ts) and the agent's
   *  final message ended with a well-formed ```mcp-approval-request```
   *  block naming one of them — see parseMcpApprovalRequest,
   *  src/executors/parse-mcp-approval-request.ts. Unlike mcpCalls, this
   *  is never a call that actually happened — the tool was excluded from
   *  --allowedTools, so the agent physically could not call it; this is
   *  only the agent's own description of the one call it would have
   *  made. Undefined whenever this run had zero pending-approval grants
   *  at all (same "absence always means nothing to show" discipline
   *  every other optional TaskResult field holds) — also undefined when
   *  the agent simply had nothing to request (the block is optional, not
   *  mandatory, unlike verdict/subtaskPlan/pipelineHandoff's contracts;
   *  see parse-mcp-approval-request.ts's own doc comment). `ok` is set
   *  to `false` instead when a pending-approval grant existed and the
   *  agent attempted the block but produced something malformed, or
   *  named a server/tool this run wasn't actually blocked on — fails
   *  closed, never guesses. See docs/SDD-mcp-orchestration.md §3.5. */
  mcpApprovalRequest?: McpApprovalRequest;
}

export interface Executor {
  readonly id: string;
  /** Which HarnessTool this executor needs a Harness picked from —
   *  read by Orchestrator before it calls `harnesses.acquire()`, so
   *  each executor gets a harness for the backend it actually runs
   *  under instead of every executor being assumed to want claude-cli.
   *  Undefined means "doesn't use the harness concept at all." */
  readonly harnessTool?: HarnessTool;
  canHandle(agent: AgentDef): boolean;
  /** `harness`, when given, is the Harness the caller (normally the
   *  Orchestrator) already picked for this run — the executor's job is
   *  to run under it (pass its `env` through) and report back which one
   *  it used, not to pick one itself. Omitted entirely when no
   *  HarnessPool is configured; behavior is then identical to before
   *  harnesses existed. */
  run(task: TaskCard, agent: AgentDef, harness?: Harness): Promise<TaskResult>;
}
