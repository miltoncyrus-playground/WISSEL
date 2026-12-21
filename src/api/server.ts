import { randomUUID } from "node:crypto";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { mkdirSync } from "node:fs";
import type { Board, BoardEvent } from "../services/board.ts";
import { SqliteBoard } from "../services/board.ts";
import type { PipelineStore } from "../services/pipelines.ts";
import { SqlitePipelineStore } from "../services/pipelines.ts";
import type { ProjectStore } from "../services/projects.ts";
import { SqliteProjectStore } from "../services/projects.ts";
import { TelemetryLog } from "../services/telemetry.ts";
import { HarnessPool, validateAgentHarnesses } from "../core/harness-pool.ts";
import { McpServerPool, checkMcpServerReachable, parseMcpServerCreateInput, type CheckMcpServerReachableOptions } from "../core/mcp-server-pool.ts";
import { addMcpServer } from "../core/mcp-manifest.ts";
import { Registry } from "../core/registry.ts";
import { buildAccountStatus } from "../core/account-status.ts";
import { Router } from "../core/router.ts";
import {
  Orchestrator,
  startReReview,
  carriedCardSettings,
  grantAndRetry,
  finishResult,
  pushBackGateFailure,
  resolveHandoffAllowlist,
  resolveLiveTip,
  sweepRules,
  type SweepSettings,
  wireAutoIntegrator,
} from "../core/orchestrator.ts";
import { liveSettings, setLiveFlags, setLiveSettings, type SettingsGetter } from "../core/live-flags.ts";
import { everyInterval, HOUR_MS, restartable, type LiveSettingsSource, type Restartable } from "../services/restartable.ts";
import { reconcileOrphanedTasks, reconcileInterruptedReviewVerdicts, reconcileLandedMerges } from "../core/crash-recovery.ts";
import { worktreeHasChanges, type MergeContext } from "../services/worktree.ts";
import { validateMergeGate } from "../services/merge-gate.ts";
import { validateProjectSettings } from "../services/project-settings.ts";
import { PipelineHeldError, PipelineNotFoundError, PipelineRepoRequiredError, resumePipelineStep, runPipelineNow, type PipelineRunDeps } from "../core/pipeline-runner.ts";
import { detectSupervisor, RestartWhenIdle } from "../services/restart-when-idle.ts";
import { HostGuard, readHost, thresholdsFromEnv, hostGuardOn } from "../services/host-guard.ts";
import { PR_WATCH_INTERVAL_MS, PrWatcher } from "../services/pr-watcher.ts";
import { MERGE_FORWARD_LABEL, mergeForward } from "../services/merge-forward.ts";
import { CONFLICT_KEY_LABEL_PREFIX, conflictCapTask, conflictDecisionGate, conflictQuestionOpen } from "../services/conflict-decisions.ts";
import { ConflictResume } from "../services/conflict-resume.ts";
import { ConflictClose } from "../services/conflict-close.ts";
import { StallWatch } from "../services/stall-watch.ts";
import { docCommentReader, readOwnerComments, type CommentReader } from "../services/owner-comments.ts";
import { isHeld, holdCard, planHoldMinutes, planStartsAt, plannedCards, releaseCard } from "../services/plan-hold.ts";
import { buildDigest, DigestRuns, dueDigests } from "../services/digests.ts";
import { LessonDecisions, lessonsForFiles, parseLessons, proposals, ruleText } from "../services/lessons.ts";
import { importItems, parseItems, type ImportBody, type ImportReport } from "../services/import.ts";
import { isForward, loadChatConfig, moveComment, slackAdapter, ticketStage, TrackerState, transitionFor, workCards, type ChatAdapter, type TicketStage } from "../services/tracker-rules.ts";
import { ChannelOutbox, channelMessageError, docScribeAdapter, flushChannel, type ChannelAdapter, type ChannelMessage } from "../services/channel.ts";
import { DECISION_LABEL, DecisionStore, decisionBrief, IMPLEMENTED_KINDS, plannedLabels, type DecisionOutput, type ImplementedKind, type PlannedCard } from "../services/decisions.ts";
import { startPlan } from "../services/plan-start.ts";
import { ACTION_KINDS, workstreamCheck, WorkstreamStore, type Workstream, type WorkstreamInput } from "../services/workstreams.ts";
import { DEFAULT_HARD_LIMITS, GateLog, loadHardLimits, type Duty, type HardLimits } from "../services/policy-gate.ts";
import { DUTIES, DutyStore, shadowReport } from "../services/duties.ts";
import { ActionExecutor, EXECUTOR_FLUSH_MS, OutboundQueue, type ExecutorAction } from "../services/executor.ts";
import { boardInboxEvent, InboxDispatcher, InboxStore, prInboxEvents, sessionStage, triageRedTurn, type InboxHandler, type SessionInbox } from "../services/inbox.ts";
import { coordinatorCredentials, CoordinatorSessionHost, CoordinatorSessionStore, scriptedSessionDeps, TICK_MS as COORDINATOR_TICK_MS, type CoordinatorSessionDeps } from "../services/coordinator-session.ts";
import { attachCommand, coordinatorToolAllowed, preToolUseDeny, tmuxSessionName, Tmux, type SessionHookInput } from "../services/coordinator-tmux.ts";
import { noTerminalReason, TerminalBridge, terminalSockets, type TerminalSocketData } from "../services/terminal-bridge.ts";
import { CoordinatorTranscript, TRANSCRIPT_PAGE, type TranscriptEntry } from "../services/coordinator-transcript.ts";

/** What each inbox kind does today. Until the gate (card 14) and decision
 *  cards (card 16) take them, most kinds are recorded only. A dirty PR is
 *  already brought up to date by the PR watcher itself (merge-forward). */
function inboxHandlers(extra: Record<string, InboxHandler> = {}): Record<string, InboxHandler> {
  return {
    "owner.message": async (e) => console.log(`inbox: owner message ${e.id}${e.workstreamId ? ` for ${e.workstreamId}` : ""}`),
    ...extra,
  };
}
import { describeCondition, findOverlaps, overlapWarning, StartConditionChecker } from "../services/start-conditions.ts";

/** How often the host guard reads the host. */
const HOST_GUARD_INTERVAL_MS = 30_000;
import { ScheduleRunner, type ScheduleRunnerOptions } from "../core/schedule-runner.ts";
import { SqliteScheduleStore, type ScheduleStore } from "../services/schedules.ts";
import { startMemoryScheduler, getMemoryCurationHistory } from "../core/memory-scheduler.ts";
import { startArchiveScheduler } from "../core/archive-scheduler.ts";
import { startModelRefreshScheduler, readModelsCache, DEFAULT_MODELS_CACHE_PATH } from "../core/model-refresh-scheduler.ts";
import { startMergeHealthScheduler } from "../core/merge-health-scheduler.ts";
import { readMemoryLessons, DEFAULT_MEMORY_PATH } from "../services/memory.ts";
import { appendTaskOutput, getBufferedOutput, getTaskOutput, TASK_OUTPUT_EVENTS } from "../services/task-output.ts";
import { parseSubagentRuns, settleSubagentRuns, summarizeSubagentRuns } from "../services/subagent-runs.ts";
import { buildPipelineRunSummary } from "../services/pipeline-run-summary.ts";
import { ReadOnlyExecutor } from "../executors/readonly.ts";
import { WriteExecutor } from "../executors/write.ts";
import { harnessConfigDirs, probeSandbox, type SandboxStatus } from "../executors/sandbox.ts";
import { realSetupProbes, runSetupChecks, setupStartupLines, syncSetupOwnerTask, writeSandboxTurnedOff, type SetupProbes } from "../services/setup-checks.ts";
import { ApiExecutor } from "../executors/anthropic-api.ts";
import { CodexReadOnlyExecutor } from "../executors/codex-readonly.ts";
import { CodexWriteExecutor } from "../executors/codex-write.ts";
import { TtsExecutor, defaultAudioDir, isSafeRunId } from "../executors/tts.ts";
import { DigestExecutor } from "../executors/digest.ts";
import { pipelineAudioBytes, pipelineAudioResponse } from "../services/pipeline-audio.ts";
import { getRepoDiff } from "../services/repo-diff.ts";
import { getProjectGitStatus } from "../services/project-status.ts";
import { getProjectGitOverview, groupWork } from "../services/project-git.ts";
import { getProjectPrs, getProjectRuns, parseGithubRemote, withPrCache } from "../services/github-status.ts";
import { loadTicketProvider, type TicketsSetup } from "../services/integrations.ts";
import { KEY_RE, TicketError } from "../services/ticket-provider.ts";
import { generateProjectEli5 } from "../services/project-eli5.ts";
import { prepareCardStart, taskTemplateValidator, validateNewTask, type CardStart, type NewTask } from "../services/task-input.ts";
import type { AnthropicMessagesClient } from "../executors/anthropic-api.ts";
import { runViaBun, type CommandRunner } from "../executors/claude-cli.ts";
import {
  abandonEscalation,
  approveMcpRequest,
  denyMcpRequest,
  disableHarness,
  disableMcpServer,
  discardTask,
  closeReport,
  enableHarness,
  enableMcpServer,
  mergeTask,
  setAllowedTools,
  setHarnessDefaultModel,
  setMcpToolTrust,
  setTaskHarnessOverride,
  editTask,
  setTaskNotBefore,
  setTaskPullRequest,
  createSchedule,
  deleteSchedule,
  getSchedule,
  listSchedules,
  previewSchedule,
  runScheduleNow,
  updateSchedule,
  type HarnessControlDeps,
  type McpControlDeps,
  type Outcome,
  type ScheduleControlDeps,
} from "../services/board-actions.ts";
import { SqlitePendingActionStore } from "../services/pending-actions.ts";
import { getVersionInfo } from "../core/version.ts";
import { installShutdownHandlers, onShutdown } from "../executors/child-processes.ts";
import { DEFAULT_APP_DIST, isAppPath, serveAppAsset } from "./serve-app.ts";
import { createFeedSource } from "../services/feed-sources.ts";
import { buildWrapped, WRAPPED_DEFAULT_PERIOD, WRAPPED_PERIOD_MAX_CHARS } from "../services/wrapped.ts";
import { parseCursor } from "../services/feed.ts";
import { AskError, createConcierge, type AskEvent } from "../services/concierge.ts";
import { SqliteConversationStore } from "../services/conversations.ts";
import { SttClient, SttError, transcribeVoiceRequest } from "../services/stt.ts";
import { createReplyAudio, ReplyAudioError } from "../services/reply-audio.ts";
import { loadScriptedConciergeRunner } from "../services/concierge-script.ts";
import { needsYouFor, needsYouLogLine, type NeedsYouOptions } from "../services/needs-you.ts";
import { OwnerTaskStore, ownerTaskError, type NewOwnerTask, type OwnerTaskStatus } from "../services/owner-tasks.ts";
import { isLoopback, resolveBind } from "../core/bind.ts";
import { harnessLimitTask, type HarnessLimitEvent } from "../core/harness-limit.ts";
import { describeProposal } from "../services/proposal.ts";
import { coordinatorHostOf, workstreamPolicyChanges } from "../services/workstreams.ts";
import { authMode, IdentityStore } from "../services/identity.ts";
import { requestGuard } from "./request-guard.ts";
import { callerOf, principalOf, withIdentityRoutes, withSignIn } from "./sign-in.ts";
import { wasPermitted, withPermissions } from "./permission-door.ts";
import { GrantStore } from "../services/permissions.ts";
import { APPROVAL_REFUSAL_TEXT, ApprovalStore, refusalStatus } from "../services/approvals.ts";
import { ghCodeHost } from "../services/delivery.ts";
import { leaverTask, stopCardsOf } from "../services/leavers.ts";
import { raiseOpenBindTask } from "../services/open-bind-task.ts";
import { AuthorizationLog, OWNER_PRINCIPAL_ID, withAuthorizationRecords } from "../services/authorization.ts";
import { PolicyRevisions } from "../services/policy-revision.ts";
import { APPLIES_TEXT, isSettingKey, settingDef, STARTUP_ONLY, STARTUP_WHY, type SettingKey, type SettingValues } from "../core/instance-settings.ts";
import { envLockedError, InstanceSettings } from "../services/instance-settings.ts";
import type { Executor, NeedsYou, PipelineGraph, RoutingDecision, TaskCard, TaskResult } from "../core/types.ts";

const PUBLIC_DIR = new URL("./public/", import.meta.url);
/** This checkout: the setup checks read its package.json, manifest and
 *  front-end builds. */
const REPO_ROOT = Bun.fileURLToPath(new URL("../../", import.meta.url));

/** A setting's value in the confirm message's words. */
function settingText(v: unknown): string {
  if (v === null || v === undefined) return "empty";
  if (typeof v === "boolean") return v ? "on" : "off";
  return typeof v === "string" ? JSON.stringify(v) : String(v);
}

/** /user-mode.js: src/api/public/user-mode-client.js and the src/core
 *  modules it imports, bundled into one classic script on first request
 *  and kept for the life of the process. A failed build serves a stub
 *  that leaves operator mode, the default, exactly as it is. */
let userModeScript: Promise<string> | undefined;
export function buildUserModeScript(): Promise<string> {
  userModeScript ??= Bun.build({
    entrypoints: [Bun.fileURLToPath(new URL("user-mode-client.js", PUBLIC_DIR))],
    format: "iife",
    target: "browser",
  }).then(async (r) => {
    const out = r.success ? r.outputs[0] : undefined;
    if (!out) throw new Error(r.logs.map(String).join("\n") || "no output");
    return out.text();
  });
  return userModeScript;
}
async function userModeScriptResponse(): Promise<Response> {
  const headers = { "Content-Type": "text/javascript; charset=utf-8" };
  try {
    return new Response(await buildUserModeScript(), { headers });
  } catch (e) {
    userModeScript = undefined;
    console.error(`/user-mode.js: bundling failed, serving the operator-mode stub: ${(e as Error).message}`);
    return new Response(`console.error("user mode unavailable: bundling failed");`, { headers });
  }
}
// src/api/server.ts -> ../../pipeline-editor/dist/ = <repo root>/pipeline-editor/dist/
const DEFAULT_PIPELINE_EDITOR_DIST = new URL("../../pipeline-editor/dist/", import.meta.url);

export interface CreateAppOptions {
  /** Identity phase 2 (docs/SDD-identity-and-permissions.md §3.4,
   *  §4.10): the authorization log `GET /audit` reads, and the principal
   *  `GET /me` names. The bootstrap wraps the app with
   *  withAuthorizationRecords so every write is recorded; unset (most
   *  tests) means no audit routes. */
  authorization?: { log: AuthorizationLog; principalFor: (req: Request) => string; policy?: PolicyRevisions; permitted?: (req: Request) => boolean };
  /** Owner tasks (docs/SDD-coordinator.md §3.4): defaults to a store in
   *  the board's own database when the board is a SqliteBoard. */
  ownerTasks?: OwnerTaskStore;
  /** Instance settings (docs/SDD-settings-tab.md): defaults to a store
   *  in the board's own database when the board is a SqliteBoard. */
  instanceSettings?: InstanceSettings;
  /** The environment the start-up-only list (§2.2) shows, read once;
   *  process.env unless a test passes its own. */
  startupEnv?: Record<string, string | undefined>;
  /** Runs an owner task's `check`; runViaBun unless a test fakes it. */
  ownerTaskRunner?: CommandRunner;
  /** Restart when idle (docs/SDD-coordinator.md §4.12). Defaults to one
   *  that reads the supervisor from the environment and exits the
   *  process; tests pass their own. */
  restart?: RestartWhenIdle;
  /** The channel adapter for every workstream with a claude-docs
   *  channel, and the runner its scribe uses; tests pass fakes. */
  channelAdapter?: ChannelAdapter;
  channelRunner?: CommandRunner;
  /** The owner review doc's comment reader (tests); else the claude-docs
   *  read-only scribe. */
  commentReader?: CommentReader;
  /** The coordinator session host (docs/SDD-coordinator-session.md
   *  §4.3), as the inbox and the messages route see it. Unset: one is
   *  made on a SQLite board. Tests pass their own. */
  coordinatorSession?: SessionInbox;
  /** Overrides for the server's own session host (when
   *  `coordinatorSession` is unset): tests and e2e point `command` at the
   *  stand-in claude. */
  coordinatorSessionDeps?: Partial<CoordinatorSessionDeps>;
  /** A card run's own credentials (identity card 8), for the orchestrator. */
  cardCredentials?: (task: TaskCard) => { env: Record<string, string>; revoke: () => void } | undefined;
  /** The host guard (docs/SDD-coordinator.md §4.12). Unset: one is made
   *  that reads the host every 30 s while the `hostGuard` setting is on
   *  (WISSEL_HOST_GUARD=1 at start, or Setup > Settings), its thresholds
   *  read at each reading. A test's own is refreshed by the test. */
  hostGuard?: HostGuard;
  /** The hard limits (hard-limits.yaml, docs/SDD-coordinator.md §6),
   *  read once at start. Defaults when absent. */
  hardLimits?: HardLimits;
  /** Look at every delivered card's PR once a minute (src/services/
   *  pr-watcher.ts). A value given fixes it; left undefined, the
   *  `prWatch` setting of `instanceSettings` turns it on and off live
   *  (on by default, off with WISSEL_PR_WATCH=0), and with no store it
   *  is off. Tests leave it off and tick a watcher of their own through
   *  POST /admin/pr-watch. */
  prWatch?: boolean;
  /** Run the digests and the executor's flush, which belong to the real
   *  server only. The bootstrap sets it from the start-up env
   *  (WISSEL_PR_WATCH !== "0"), never from the stored `prWatch` setting,
   *  so turning the PR watcher off in Settings leaves them running.
   *  Tests leave it off. */
  backgroundTimers?: boolean;
  /** The runner the PR watcher calls `git` and `gh` with (runViaBun). */
  prWatchRunner?: CommandRunner;
  /** Starts the automatic sweep-on-every-event loop. Off by default —
   *  matches the pre-existing WISSEL_ORCHESTRATOR gate. This and the
   *  four options below fix their value when given; left undefined, each
   *  sweep reads the instance setting of the same name
   *  (docs/SDD-settings-tab.md §4.3: `orchestrator`, `autoChain`,
   *  `executeWriteTier`, `maxConcurrentTasks`, `sweepSpendCeilingUsd`),
   *  so a change in Settings applies with no restart. */
  orchestratorEnabled?: boolean;
  /** WISSEL_AUTO_CHAIN=1: a chain-only orchestrator (docs/SDD-auto-chain.md).
   *  Reviews, and the rework a reviewer asks for, run on their own,
   *  write tier included; every other card waits for a human Run. Has no
   *  effect when `orchestratorEnabled` already routes everything. */
  autoChain?: boolean;
  /** Lets the automatic loop itself run write-tier work (see
   *  Orchestrator's option of the same name) instead of only
   *  dispatching it. Off by default. Doesn't affect the manual
   *  `/tasks/:id/run` endpoint below, which always can. */
  executeWriteTier?: boolean;
  /** Passed straight through to Orchestrator's option of the same name
   *  — see its own doc comment. Undefined means unlimited. */
  maxConcurrentTasks?: number;
  /** Passed straight through to Orchestrator's option of the same name
   *  — see its own doc comment. Undefined means unlimited. */
  spendCeilingUsd?: number;
  /** Executor pool the manual `/tasks/:id/run` endpoint uses — defaults
   *  to a real ReadOnlyExecutor + WriteExecutor pair. Overridable so
   *  tests can inject fakes instead of spawning a real `claude`
   *  process. */
  manualExecutors?: Executor[];
  /** Harnesses wissel can run local work under — see
   *  docs/SDD-execution-harnesses.md. Defaults to an empty pool (no
   *  harness concept in play), matching wissel's behavior before
   *  harnesses existed. */
  harnesses?: HarnessPool;
  /** Path to the harnesses.yaml manifest — where `POST
   *  /harnesses/:id/enable`/`/disable`/`/model` persist a human's
   *  decision (see docs/SDD-harness-enable-disable.md and
   *  docs/SDD-model-selection.md). Defaults to the same "harnesses.yaml"
   *  relative path HarnessPool.load()/autoload() already default to.
   *  The `WISSEL_HARNESSES_PATH` env override is read once at the
   *  `src/api/server.ts` bootstrap entrypoint (same convention as every
   *  other `WISSEL_*_PATH` var) and passed straight through here — this
   *  option itself never reads `process.env`. */
  harnessesPath?: string;
  /** Used only by `POST /harnesses/:id/enable`'s re-validation check —
   *  injectable so tests never spawn a real `claude`/`codex` process.
   *  Defaults to the real one. */
  harnessRunner?: CommandRunner;
  /** MCP servers (external tool surfaces — Slack, a database, a
   *  ticketing system) an agent can reach once it's running — orthogonal
   *  to `harnesses` (which answers "whose account runs the process," not
   *  "what capability can it reach"). See
   *  docs/SDD-mcp-orchestration.md §3.1. Defaults to an empty pool (no
   *  MCP servers registered), same "injectable, sensible empty default"
   *  convention `harnesses` above follows. */
  mcpServers?: McpServerPool;
  /** Path to the mcp-servers.yaml manifest — where `POST
   *  /mcp-servers/:id/enable`/`/disable` persist a human's decision. Same
   *  convention as `harnessesPath` above. */
  mcpServersPath?: string;
  /** The ticket tracker GET /tickets reads and writes back to
   *  (src/services/integrations.ts): a provider, or the reason there is
   *  none. Injectable so tests never reach a real tracker. Undefined is
   *  "not set up". */
  tickets?: TicketsSetup;
  /** The chat adapter (integrations.yaml `chat:`), for chat.post. */
  chat?: ChatAdapter;
  /** Used only by `POST /mcp-servers/:id/enable`'s re-validation check —
   *  injectable so tests never hit a real filesystem PATH lookup or
   *  network probe. Defaults to the real environment/fetch. */
  mcpServerReachabilityOpts?: CheckMcpServerReachableOptions;
  /** Starts the in-process memory-curation scheduler (see
   *  src/core/memory-scheduler.ts) — off by default, same gate pattern
   *  as orchestratorEnabled. A no-op if `telemetry` isn't also given:
   *  due-ness is read from the telemetry log, so there's nothing to
   *  schedule against without one. */
  memoryCurationEnabled?: boolean;
  /** Passed straight through to startMemoryScheduler's option of the
   *  same name — see its own doc comment. Defaults to 24 there. */
  memoryIntervalHours?: number;
  /** Where the global memory file lives — see
   *  src/services/memory.ts's DEFAULT_MEMORY_PATH. Overridable so tests
   *  never touch this repo's own real memory/lessons.md. */
  memoryPath?: string;
  /** Gates whether `memoryPath`'s content is folded into every
   *  claude-cli/codex-cli agent prompt — see
   *  docs/SDD-memory-injection-toggle.md. Off by default: memory
   *  curation (memoryCurationEnabled above, `writeMemoryLessons`, `GET
   *  /memory`) keeps running exactly as before regardless of this flag;
   *  this only controls whether the result ever reaches an agent's
   *  prompt. A value given here fixes it (tests); left undefined, the
   *  `memoryInjection` setting of `instanceSettings` is read on each run
   *  (docs/SDD-settings-tab.md §2.1; WISSEL_MEMORY_INJECTION still wins
   *  when set at start). Threaded into every executor built below and
   *  from there into `runClaude`/`runCodex`; no executor or run function
   *  ever reads `process.env` itself. */
  injectMemory?: boolean | (() => boolean);
  /** Turns on Remote Control for every claude-cli card run (board cards
   *  and pipeline steps, not Ask's chat), so each can be followed and
   *  steered from claude.ai/code or the Claude app — see
   *  RunClaudeOptions.remoteControl. The bootstrap entrypoint passes a
   *  function reading the `remoteControl` setting (WISSEL_REMOTE_CONTROL
   *  wins when set at start), read on each run. Undefined here (tests,
   *  other callers) means off. */
  remoteControl?: boolean | (() => boolean);
  /** The startup Bash sandbox preflight (probeSandbox,
   *  src/executors/sandbox.ts), handed to every WriteExecutor and shown
   *  on GET /version as `writeSandbox`. Undefined (tests, other
   *  callers) means "off": write-tier Bash uses the allowlist. */
  writeSandbox?: SandboxStatus;
  /** The setup checks' probes for GET /setup/checks
   *  (docs/SDD-first-users.md §3.2). Defaults to the real host, with
   *  harnessesPath as the harness manifest. */
  setupProbes?: SetupProbes;
  /** Extra read-denied paths for that sandbox (every harness's config
   *  dir, the board database). See WriteExecutorOptions.sandboxDenyRead. */
  writeSandboxDenyRead?: string[];
  /** Starts the in-process auto-archive scheduler (see
   *  src/core/archive-scheduler.ts) — off by default, same gate pattern
   *  as memoryCurationEnabled. Unlike memory curation, needs no
   *  telemetry: due-ness is read straight off TaskCard.doneAt. */
  autoArchiveEnabled?: boolean;
  /** Passed straight through to startArchiveScheduler's option of the
   *  same name — see its own doc comment. Defaults to 1 there. Distinct
   *  from the fixed 24h auto-archive threshold itself
   *  (AUTO_ARCHIVE_AFTER_HOURS), which is not configurable. */
  archiveCheckIntervalHours?: number;
  /** Starts the in-process model-catalog refresh scheduler (see
   *  src/core/model-refresh-scheduler.ts) — off by default, same gate
   *  pattern as memoryCurationEnabled/autoArchiveEnabled. A no-op if
   *  `harnesses` isn't also given anything to resolve. */
  modelRefreshEnabled?: boolean;
  /** Passed straight through to startModelRefreshScheduler's option of
   *  the same name — see its own doc comment. Defaults to 24 there. */
  modelRefreshIntervalHours?: number;
  /** Passed straight through to startModelRefreshScheduler's `cachePath`
   *  option — see its own doc comment. Defaults to
   *  `DEFAULT_MODELS_CACHE_PATH` (`~/.wissel/models-cache.json`) there. */
  modelsCachePath?: string;
  /** Storage for pipeline definitions (see docs/SDD-pipelines.md §3.7) —
   *  injectable so tests never share a real on-disk pipelines table.
   *  Defaults to a SqlitePipelineStore sharing `board`'s own connection
   *  (see SqliteBoard.db's doc comment for why it has to be the *same*
   *  connection, not a second one opened against the same path). */
  pipelines?: PipelineStore;
  /** Storage for registered projects/repos (see src/services/projects.ts
   *  for the store's CRUD/clone contract) — injectable so tests never
   *  share a real on-disk projects table. Defaults to a SqliteProjectStore
   *  sharing `board`'s own connection, same reasoning as `pipelines` above. */
  projects?: ProjectStore;
  /** The `CommandRunner` used for `POST /projects/local`'s git checks,
   *  `POST /projects/clone`'s git clone, `GET /projects/:id/status`'s
   *  real git state lookup (src/services/project-status.ts), and the
   *  merge-health scheduler's own git checks (src/services/merge-health.ts)
   *  — same shared-real-runner convention `harnessRunner` above already
   *  established (defaults to `runViaBun`), kept as its own option rather
   *  than reusing `harnessRunner` itself since that one's doc comment
   *  scopes it specifically to `POST /harnesses/:id/enable`'s
   *  re-validation check. Overridable so tests never spawn a real `git`
   *  subprocess for the failure-path cases (bad URL, auth failure). */
  commandRunner?: CommandRunner;
  /** Overrides for the merge path's context (a fake gate runner, a test
   *  seam); merged over the real one createApp builds. */
  mergeContext?: Partial<MergeContext>;
  /** Injectable Anthropic client factory for `GET /projects/:id/eli5`
   *  (src/services/project-eli5.ts) — same convention as ApiExecutor's
   *  own `clientFactory` option (src/executors/anthropic-api.ts):
   *  defaults to a real client using ambient credentials, overridable so
   *  tests never spend a real token generating a summary. */
  projectEli5ClientFactory?: (apiKey?: string) => AnthropicMessagesClient;
  /** Where a task's durable raw-output JSONL lives (see
   *  src/services/task-output.ts's own DEFAULT_TASK_OUTPUT_DIR). Defaults
   *  to `~/.wissel/task-output`; overridable so tests never touch that
   *  real directory — same "injectable so a fixture run can't pollute
   *  the real thing" convention memoryPath/modelsCachePath already use. */
  taskOutputDir?: string;
  /** Directory pipeline-editor's built static output is served from at
   *  `GET /pipelines/edit` — see docs/SDD-pipelines.md §3.2/§4. Defaults
   *  to `pipeline-editor/dist/` at the repo root, resolved the same way
   *  PUBLIC_DIR resolves board.html (relative to this file, not cwd).
   *  Overridable so tests point it at a fixture directory instead of
   *  requiring a real `vite build` to exist on disk. */
  pipelineEditorDist?: URL;
  /** Directory the wissel app (app/) is served from at `/app` — see
   *  src/api/serve-app.ts. Defaults to `app/dist/` at the repo root;
   *  overridable so tests use a fixture directory, same as
   *  pipelineEditorDist. */
  appDist?: URL;
  /** Starts the in-process dangling-merge detection scheduler (see
   *  src/core/merge-health-scheduler.ts and
   *  docs/SDD-crash-recovery.md §3.2/§4) — off by default, same gate
   *  pattern as memoryCurationEnabled/autoArchiveEnabled/
   *  modelRefreshEnabled. Detection and board visibility only — never
   *  auto-resolution. */
  mergeHealthEnabled?: boolean;
  /** Passed straight through to startMergeHealthScheduler's option of
   *  the same name — see its own doc comment. Defaults to
   *  DEFAULT_MERGE_HEALTH_CHECK_INTERVAL_HOURS there (matches
   *  archive-scheduler's own default). */
  mergeHealthIntervalHours?: number;
  /** The local Kokoro text-to-speech service the "Make audio" pipeline
   *  step calls (TtsExecutor, docs/SDD-ai-news-podcast.md §3.7). Fixed
   *  values for tests; a field left undefined is read from
   *  `instanceSettings` (`ttsUrl`, `ttsVoice`) on each request. */
  tts?: { url?: string; voice?: string };
  /** Where a run's MP3 is written and served from (`WISSEL_AUDIO_DIR`).
   *  Defaults to `~/.wissel/audio`; tests point it at a temp dir. */
  audioDir?: string;
  /** Runs Ask's concierge agent (docs/SDD-wissel-app.md §3.4). Defaults
   *  to a real ReadOnlyExecutor (local `claude -p`); tests pass one built
   *  on a scripted runner. */
  conciergeExecutor?: Executor;
  /** The harnesses Ask picks the concierge's account from. Defaults to
   *  `harnesses`. Only the scripted e2e concierge
   *  (WISSEL_CONCIERGE_SCRIPT) passes its own, since nothing real runs. */
  conciergeHarnesses?: HarnessPool;
  /** Home for Ask's shared scratch cwd; tests use a temp dir. */
  conciergeHomeDir?: string;
  /** Ask's clock: the "now" its context shows the model and that its
   *  actions validate against (create_task's notBefore, pending expiry).
   *  Defaults to the real clock; eval/ask-schedules.eval.ts pins it so
   *  "tonight at 11" is measured at any hour. */
  conciergeNow?: () => Date;
  /** The local speaches speech-to-text service `POST /voice` calls
   *  (src/services/stt.ts, docs/SDD-wissel-app.md §3.5). Fixed values
   *  for tests; url, model and language left undefined are read from
   *  `settings` (`sttUrl`, `sttModel`, `sttLanguage`) on each request. */
  stt?: { url?: string; model?: string; language?: string; timeoutMs?: number; healthTimeoutMs?: number };
  /** Spoken replies (`POST /ask/:messageId/audio`) use the `tts` Kokoro
   *  with shorter waits than a podcast: Milton is waiting on the button.
   *  Tests shorten them further. */
  replyAudio?: { healthWaitMs?: number; healthRetryMs?: number; timeoutMs?: number; queueWaitMs?: number };
  /** Starts the schedule ticker (src/core/schedule-runner.ts,
   *  docs/SDD-schedules.md §3.4). Off by default here because tests build
   *  many apps per process; the bootstrap always turns it on. The
   *  `/schedules` routes, run-now included, work either way. */
  schedulesEnabled?: boolean;
  /** The ticker's clock, timers and logger, for tests. `now` is also the
   *  schedule store's and the preview's clock, so all agree on what is due. */
  scheduleClock?: Pick<ScheduleRunnerOptions, "now" | "setInterval" | "clearInterval" | "setTimeout" | "clearTimeout" | "logger">;
}

/** The bit of Bun's Server that createApp's fetch uses: lifting the idle
 *  timeout for a request that legitimately takes long. */
interface ServerLike {
  timeout(req: Request, seconds: number): void;
}

/**
 * Board API. One SSE stream per board carries card moves and routing
 * decisions, so the fleet view, the routing decision panel, and whatever
 * actually runs write-tier work (agetor, or wissel itself when opted in)
 * all watch the same feed.
 *
 * Exported as a plain fetch handler (not bound to a port) so tests can
 * exercise routing without opening a socket.
 */
export function createApp(
  board: Board & { events?: import("node:events").EventEmitter },
  registry: Registry,
  telemetry?: TelemetryLog,
  opts: CreateAppOptions = {},
) {
  // Stateless wrapper over the registry — safe to build once per app
  // regardless of whether the orchestrator loop is running, so the New
  // Task tab's live preview works even with WISSEL_ORCHESTRATOR unset.
  const router = new Router(registry);
  const harnesses = opts.harnesses ?? HarnessPool.from([]);
  const harnessesPath = opts.harnessesPath ?? "harnesses.yaml";
  const harnessRunner = opts.harnessRunner ?? runViaBun;
  const mcpServers = opts.mcpServers ?? McpServerPool.from([]);
  const mcpServersPath = opts.mcpServersPath ?? "mcp-servers.yaml";
  const mcpServerReachabilityOpts = opts.mcpServerReachabilityOpts ?? {};
  // Same default the refresh scheduler itself falls back to — read here
  // too so `GET /harnesses`/`POST /harnesses/:id/model`/`POST /tasks`
  // validate against exactly the file the scheduler (or a real refresh
  // run) actually wrote, whether or not `modelRefreshEnabled` is on.
  const modelsCachePath = opts.modelsCachePath ?? DEFAULT_MODELS_CACHE_PATH;

  // Every claude-cli/codex-cli executor streams its subprocess's raw
  // JSONL straight into the durable task-output store as it runs — see
  // docs/SDD-live-task-output.md §3.2/§4. ApiExecutor is excluded: it
  // calls the Messages API directly, not a CLI subprocess, so there's
  // nothing to stream (§5's explicit non-goal).
  const onTaskOutputChunk = (taskId: string, line: unknown) => {
    appendTaskOutput(taskId, line, opts.taskOutputDir);
  };
  // ApiExecutor and CodexReadOnlyExecutor are unconditional, like
  // ReadOnlyExecutor — all three are tier-gated to "readonly" agents
  // (see their canHandle), so there's no write risk to gate behind
  // executeWriteTier the way WriteExecutor/CodexWriteExecutor are.
  // TtsExecutor too: it only writes an MP3 under audioDir, never a repo.
  const audioDir = opts.audioDir ?? defaultAudioDir();
  // Audio and voice read Settings on each request (docs/SDD-settings-tab.md
  // §2.1, §4.3): a changed URL, voice or model is used next time, no restart.
  // Instance settings (docs/SDD-settings-tab.md), shared with the
  // /settings routes below.
  const instanceSettings = opts.instanceSettings ?? (board instanceof SqliteBoard ? new InstanceSettings(board.db) : undefined);
  // Running work (docs/SDD-settings-tab.md §4.3): read at each sweep. An
  // option given to createApp fixes the value (tests); otherwise the
  // setting, which its env var still wins over when set at start. Only a
  // store passed in (the entrypoint's) is read here, never the fallback
  // one above: that one reads process.env, and a test run inside a board
  // with WISSEL_ORCHESTRATOR=1 must not start routing its own cards.
  const sweepStore = opts.instanceSettings;
  const sweepSettings = (): SweepSettings => ({
    orchestrator: opts.orchestratorEnabled ?? sweepStore?.get("orchestrator") ?? false,
    executeWriteTier: opts.executeWriteTier ?? sweepStore?.get("executeWriteTier") ?? false,
    autoChain: opts.autoChain ?? sweepStore?.get("autoChain") ?? false,
    maxConcurrentTasks: opts.maxConcurrentTasks ?? sweepStore?.get("maxConcurrentTasks"),
    sweepSpendCeilingUsd: opts.spendCeilingUsd ?? sweepStore?.get("sweepSpendCeilingUsd"),
  });
  /** Whether the automatic loop routes anything right now. */
  const sweepOn = () => sweepRules(sweepSettings()).routes;
  // Background jobs and coordinator timers (§4.3, build plan item 4): each
  // timer is `restartable`, re-armed when its interval or switch changes.
  // As with the sweep, an option given to createApp fixes the value
  // (tests), else the store passed in. With no store, the jobs that only
  // ever started from an option stay off; the rest read what they read
  // before Settings: the registered getter, else process.env.
  const fixedTimerSettings: Partial<SettingValues> = {
    memoryCuration: opts.memoryCurationEnabled,
    memoryIntervalHours: opts.memoryIntervalHours,
    autoArchive: opts.autoArchiveEnabled,
    archiveCheckIntervalHours: opts.archiveCheckIntervalHours,
    modelRefresh: opts.modelRefreshEnabled,
    modelRefreshIntervalHours: opts.modelRefreshIntervalHours,
    mergeHealth: opts.mergeHealthEnabled,
    mergeHealthIntervalHours: opts.mergeHealthIntervalHours,
    prWatch: opts.prWatch,
    ...(typeof opts.injectMemory === "boolean" ? { memoryInjection: opts.injectMemory } : {}),
  };
  const offWithoutStore = new Set<SettingKey>(["memoryCuration", "autoArchive", "modelRefresh", "mergeHealth", "prWatch", "memoryInjection"]);
  const timerSetting: SettingsGetter = <K extends SettingKey>(key: K): SettingValues[K] => {
    const fixed = fixedTimerSettings[key];
    if (fixed !== undefined) return fixed as SettingValues[K];
    if (sweepStore) return sweepStore.get(key);
    if (offWithoutStore.has(key)) return false as SettingValues[K];
    const live = liveSettings();
    if (live) return live(key);
    const def = settingDef(key);
    const raw = process.env[def.env];
    return (raw === undefined ? undefined : def.parse(raw)) ?? def.default;
  };
  const timerSource: LiveSettingsSource = { get: timerSetting, ...(sweepStore ? { onChanged: (fn) => sweepStore.onChanged(fn) } : {}) };
  /** Memory injection (§2.1), read on each run. */
  const injectMemory = () => (typeof opts.injectMemory === "function" ? opts.injectMemory() : timerSetting("memoryInjection"));
  const ttsUrl = () => opts.tts?.url ?? instanceSettings?.get("ttsUrl");
  const ttsVoice = () => opts.tts?.voice ?? instanceSettings?.get("ttsVoice");
  const ttsExecutor = () => new TtsExecutor({ baseUrl: ttsUrl, voice: ttsVoice, audioDir });
  // DigestExecutor too: it only reads (this board, telemetry, lessons,
  // docs, read-only git) for the Wissel retrospective podcast's collect
  // step (docs/SDD-wissel-retro-podcast.md §3.1).
  const digestExecutor = () =>
    new DigestExecutor({
      board,
      telemetryPath: telemetry?.filePath,
      lessonsPath: opts.memoryPath,
      runner: opts.commandRunner ?? runViaBun,
      agentModel: (id) => registry.get(id)?.costProfile.model,
    });
  // Registered projects, defined here (before the executors) because the
  // write-tier executors read a project's execution settings per run
  // (docs/SDD-project-settings.md §7); the routes further down use the
  // same store.
  const projects: ProjectStore = opts.projects ?? new SqliteProjectStore((board as SqliteBoard).db);
  // The owner-only coordinator switches (roles, duties, Shadow, flips,
  // imports, lessons): the owner, or anyone the permission check let
  // through for that route (docs/SDD-identity-and-permissions.md §4.3).
  // Approvals bound to content (identity card 9): arming a PR first.
  const approvals = board instanceof SqliteBoard ? new ApprovalStore(board.db) : undefined;
  // The start-up-only variables as they were at start (§2.2): a secret
  // says only whether it is set.
  const startupEnv = opts.startupEnv ?? process.env;
  const startupOnly = STARTUP_ONLY.map((s) => {
    const text = startupEnv[s.env];
    return { env: s.env, label: s.label, kind: s.kind, why: STARTUP_WHY[s.kind], set: text !== undefined, ...(text !== undefined && !s.secret ? { value: text } : {}), ...(s.secret ? { secret: true } : {}) };
  });
  const ownerOrPermitted = (req: Request) => opts.authorization?.permitted?.(req) ?? opts.authorization?.principalFor(req) === OWNER_PRINCIPAL_ID;
  const settingsFor = (repo: string) => projects.settingsFor(repo);
  // The harness a project asks its new cards to run on (docs/SDD-project-harness.md).
  const projectHarnessFor = async (repo: string) => (await projects.settingsFor(repo))?.harness;
  // A new worktree runs its project's worktreeSetup (e.g. `uv sync`)
  // before the agent starts; looked up per run, like the merge gate.
  const worktreeSetupFor = (repo: string) => projects.worktreeSetupFor(repo);
  const writeSandbox: SandboxStatus = opts.writeSandbox ?? { state: "off", problems: [] };
  let setupProbes = opts.setupProbes;
  const writeExecutor = () =>
    new WriteExecutor({
      memoryPath: opts.memoryPath,
      injectMemory,
      mcpServers,
      onChunk: onTaskOutputChunk,
      remoteControl: opts.remoteControl,
      sandbox: writeSandbox,
      sandboxDenyRead: opts.writeSandboxDenyRead,
      settingsFor,
      worktreeSetupFor,
    });
  const codexWriteExecutor = () =>
    new CodexWriteExecutor({ memoryPath: opts.memoryPath, injectMemory, mcpServers, onChunk: onTaskOutputChunk, settingsFor, worktreeSetupFor });
  const autoExecutors: Executor[] = [
    new ReadOnlyExecutor({ memoryPath: opts.memoryPath, injectMemory, mcpServers, onChunk: onTaskOutputChunk, remoteControl: opts.remoteControl }),
    new ApiExecutor(),
    new CodexReadOnlyExecutor({ memoryPath: opts.memoryPath, injectMemory, mcpServers, onChunk: onTaskOutputChunk }),
    ttsExecutor(),
    digestExecutor(),
  ];
  // Always in the pool: `executeWriteTier` (or auto-chain) can be turned on
  // without a restart, and the orchestrator checks it per run, handing
  // write-tier work off while it is off (Orchestrator.process).
  autoExecutors.push(writeExecutor(), codexWriteExecutor());
  const manualExecutors: Executor[] = opts.manualExecutors ?? [
    new ReadOnlyExecutor({ memoryPath: opts.memoryPath, injectMemory, mcpServers, onChunk: onTaskOutputChunk, remoteControl: opts.remoteControl }),
    new ApiExecutor(),
    new CodexReadOnlyExecutor({ memoryPath: opts.memoryPath, injectMemory, mcpServers, onChunk: onTaskOutputChunk }),
    writeExecutor(),
    codexWriteExecutor(),
    ttsExecutor(),
    digestExecutor(),
  ];
  // Fail loud before serving anything if an agent's `harnesses` list names
  // an unknown id or a harness of the wrong tool (a typo would otherwise
  // hold that agent's tasks forever). See
  // docs/SDD-agent-harness-preference.md §3.2.
  validateAgentHarnesses(registry.all(), harnesses, [autoExecutors, manualExecutors]);

  // A pipeline run always executes every step in-process, the same way
  // a human's manual "Run" click does — a pipeline never hands a step
  // off to agetor in this phase (see docs/SDD-pipelines.md §3.3), so it
  // reuses this exact pool rather than the automatic loop's
  // executeWriteTier-gated one.
  const storedPipelines: PipelineStore = opts.pipelines ?? new SqlitePipelineStore((board as SqliteBoard).db);
  // Schedules (docs/SDD-schedules.md §3.2) live in the board's DB; a task
  // schedule's template meets the same checks as POST /tasks.
  const validateTaskTemplate = taskTemplateValidator({ board: board as Board, registry, router, harnesses, modelsCachePath });
  const schedules: ScheduleStore = new SqliteScheduleStore((board as SqliteBoard).db, {
    now: opts.scheduleClock?.now,
    pipelineExists: async (id) => (await storedPipelines.get(id)) !== undefined,
    validateTaskTemplate,
  });
  // Every path that deletes a pipeline (DELETE /pipelines/:id, Ask's
  // delete_pipeline) goes through this, so none leaves a schedule firing
  // a pipeline that's gone.
  const pipelines: PipelineStore = {
    create: (def) => storedPipelines.create(def),
    get: (id) => storedPipelines.get(id),
    list: () => storedPipelines.list(),
    update: (id, def) => storedPipelines.update(id, def),
    delete: async (id) => {
      await storedPipelines.delete(id);
      await schedules.disableForPipeline(id, "pipeline deleted");
    },
  };
  // Start conditions and overlap warnings (docs/SDD-coordinator.md §4.8).
  const conditionChecker = new StartConditionChecker({ runner: opts.prWatchRunner ?? runViaBun });
  const warnOverlaps = (task: TaskCard, tasks: TaskCard[]) => {
    const list = findOverlaps(task, tasks);
    const line = overlapWarning(task, list);
    if (!line) return list;
    console.warn(`overlap: ${line}`);
    void telemetry?.record({ type: "card.overlap", taskId: task.id, with: list.map((o) => o.id), files: [...new Set(list.flatMap((o) => o.files))] });
    return list;
  };
  // Restart when idle: while one is pending, nothing new starts (the
  // sweep, Run, pipeline runs), and the process exits 75 once no card
  // is running.
  const restart =
    opts.restart ??
    new RestartWhenIdle({
      runningCount: async () => (await board.list({ status: "running" })).length,
      supervisor: detectSupervisor(process.env),
      exit: (code) => process.exit(code),
    });
  board.events?.on("event", () => void restart.check());
  // The host guard (the `hostGuard` setting, or a test's own) holds new
  // work while the host is short of room; set up below, once owner
  // tasks exist.
  let hostGuard: HostGuard | undefined;
  const holdNewWork = () => restart.holding() ?? hostGuard?.holding();
  // What every pipeline run starts with: POST /pipelines/:id/run, Ask and
  // the schedule ticker all go through runPipelineNow with this.
  const pipelineRunDeps: PipelineRunDeps = { board: board as Board, registry, executors: manualExecutors, pipelines, harnesses, telemetry, memoryPath: opts.memoryPath, holdNewWork };
  const scheduleRunner = new ScheduleRunner({
    store: schedules,
    board: board as Board,
    runPipelineNow: (pipelineId, repo, input, o) => runPipelineNow(pipelineRunDeps, pipelineId, repo, input, o),
    validateTaskTemplate,
    telemetry,
    ...opts.scheduleClock,
  });
  const scheduleControl: ScheduleControlDeps = { schedules, runner: scheduleRunner, now: opts.scheduleClock?.now };
  const pipelineEditorDist = opts.pipelineEditorDist ?? DEFAULT_PIPELINE_EDITOR_DIST;
  const appDist = opts.appDist ?? DEFAULT_APP_DIST;
  const commandRunner = opts.commandRunner ?? runViaBun;
  const prsOf = withPrCache((path) => getProjectPrs(path, commandRunner));
  const runsOf = withPrCache((path) => getProjectRuns(path, commandRunner));
  // The merge path's context (docs/SDD-worktree-isolation.md §7): the
  // one every merge goes through, the Merge button, Ask's
  // merge and the orchestrator's auto-merge alike. The gate is the
  // project's (Project.mergeGate), looked up per merge so an edit takes
  // effect without a restart.
  const mergeContext: MergeContext = {
    runner: runViaBun,
    gateFor: (repo) => projects.mergeGateFor(repo),
    settingsFor,
    // Pull-request delivery (docs/SDD-coordinator.md §4.5): the project's
    // setting, the PR's attribution chain, and the PR recorded on the card.
    deliveryFor: async (repo) => {
      const s = await projects.settingsFor(repo);
      return s ? { delivery: s.delivery, ticketPatterns: s.ticketPatterns } : undefined;
    },
    prContext: async (task) => ({ principalId: task.authorizedByPrincipalId ?? OWNER_PRINCIPAL_ID, ...(opts.authorization?.policy ? { policyRevision: opts.authorization.policy.current() } : {}) }),
    recordPullRequest: async (taskId, pr) => void (await board.setPullRequest(taskId, pr)),
    // A decision card's output is one gated action (§4.4).
    onDecision: async (card, output) => {
      if (!executor || !card.workstreamId) return;
      const project = (await projects.list()).find((x) => x.path === card.repo);
      const subject = card.labels.find((l) => l.startsWith("subject:"))?.slice("subject:".length);
      const r = await executor.execute({ kind: "decision", decisionKind: output.kind, workstreamId: card.workstreamId, ...(project ? { projectId: project.id } : {}), payload: { output, sourceCardId: card.id, ...(subject ? { subjectId: subject } : {}) } });
      console.log(`decision ${card.id} (${output.kind}): ${r.status}${"detail" in r ? `: ${r.detail}` : ""}`);
    },
    reviewPolicyFor: async (repo) => {
      const s = await projects.settingsFor(repo);
      return s ? { policy: s.reviewPolicy, fixRoundTemplate: s.cardTemplates?.["fix-round"], cardRules: s.cardRules } : undefined;
    },
    ...(telemetry ? { telemetry } : {}),
    ...opts.mergeContext,
  };
  // Needs you's "does this worktree change anything" check
  // (src/services/needs-you.ts): a few git calls per review card, so
  // each answer is kept for 30s. Nothing runs in a worktree while its
  // card waits in review, so a short-lived answer stays true.
  const worktreeChangedCache = new Map<string, { at: number; value: boolean | undefined }>();
  const ownerTasks = opts.ownerTasks ?? (board instanceof SqliteBoard ? new OwnerTaskStore(board.db, board) : undefined);
  const lessonDecisions = board instanceof SqliteBoard ? new LessonDecisions(board.db) : undefined;
  // Workstreams and roles (docs/SDD-coordinator.md §3.1, §4.13).
  const workstreams = board instanceof SqliteBoard ? new WorkstreamStore(board.db) : undefined;
  // The event inbox (§4.1): every coordinator trigger, once each.
  const inbox = board instanceof SqliteBoard ? new InboxStore(board.db) : undefined;
  // The policy gate's append-only log (§4.2); the executor (card 15)
  // writes to it through GateLog.decide.
  const gateLog = board instanceof SqliteBoard ? new GateLog(board.db) : undefined;
  const decisions = board instanceof SqliteBoard ? new DecisionStore(board.db) : undefined;
  // The coordinator session host (docs/SDD-coordinator-session.md §4.1,
  // §4.3, §4.4, §4.6). A session runs for a workstream whose
  // coordinator.mode is `session`, once started (POST .../session/start)
  // with sign-in on; decision cards run whenever it can't (judgment()).
  // Its transcript is kept in coordinator_transcript.
  const coordinatorTranscript = board instanceof SqliteBoard ? new CoordinatorTranscript(board.db) : undefined;
  const coordinatorSession: SessionInbox | undefined =
    opts.coordinatorSession ??
    (board instanceof SqliteBoard && workstreams && ownerTasks && decisions
      ? new CoordinatorSessionHost({
          store: new CoordinatorSessionStore(board.db),
          workstreams,
          projects: () => projects.list(),
          board: board as Board,
          ownerTasks,
          decisions,
          harnesses,
          transcript: coordinatorTranscript,
          // Its clock (the UTC rollover, the 04:00 fresh start) is a
          // background job like the others: off unless backgroundTimers.
          tickMs: opts.backgroundTimers === true ? COORDINATOR_TICK_MS : 0,
          ...opts.coordinatorSessionDeps,
        })
      : undefined);
  // The controls and the transcript need the real host, not a stand-in inbox.
  const sessionHost = coordinatorSession instanceof CoordinatorSessionHost ? coordinatorSession : undefined;
  // docs/SDD-coordinator-tmux.md §4.1: tmux sessions outlive the board;
  // this one picks up every one still running (no tmux call without any).
  void sessionHost?.reconnect();
  const sessionTranscript = opts.coordinatorSessionDeps?.transcript ?? coordinatorTranscript;
  // Red checks on a workstream card's PR start a triage-red decision card
  // (docs/SDD-coordinator.md §4.4), once per head (the event id), or,
  // while the workstream's session is in use, a turn for the session.
  const dispatcher = inbox
    ? new InboxDispatcher(
        inbox,
        inboxHandlers({
          // Wissel's own channel lines (§4.9): a claim when a workstream
          // card starts, ready-to-merge when its PR is ready. Through the
          // gate, so Shadow records them and a duty switched to the
          // external coordinator denies them.
          "card.running": async (e) => {
            const p = e.payload as { taskId?: string };
            const card = p.taskId ? await board.get(p.taskId) : undefined;
            const ws = card?.workstreamId ? workstreams?.get(card.workstreamId) : undefined;
            if (!card || !ws?.channel || !executor || card.labels.includes(DECISION_LABEL) || card.labels.includes(MERGE_FORWARD_LABEL) || card.labels.includes("review")) return;
            const project = (await projects.list()).find((x) => x.path === card.repo);
            await executor.execute({ kind: "channel.post", message: "claim", workstreamId: ws.id, ...(project ? { projectId: project.id } : {}), target: { channel: ws.channel.target }, payload: { message: { kind: "claim", text: `Taking ${card.key ?? card.title}`, cardId: card.id, ...(card.key ? { key: card.key } : {}) } } });
          },
          "pr.ready": async (e) => {
            const p = e.payload as { taskId?: string; headSha?: string };
            const card = p.taskId ? await board.get(p.taskId) : undefined;
            const ws = card?.workstreamId ? workstreams?.get(card.workstreamId) : undefined;
            if (!card?.pr || !ws?.channel || !executor || !p.headSha) return;
            const project = (await projects.list()).find((x) => x.path === card.repo);
            await executor.execute({ kind: "channel.post", message: "ready-to-merge", workstreamId: ws.id, ...(project ? { projectId: project.id } : {}), target: { channel: ws.channel.target }, payload: { message: { kind: "ready-to-merge", text: `${card.key ?? card.title} is ready to merge`, cardId: card.id, ...(card.key ? { key: card.key } : {}), pr: { number: card.pr.number, url: card.pr.url }, headSha: p.headSha } } });
          },
          "pr.checks-failing": async (e) => {
            const p = e.payload as { taskId?: string; number?: number; headSha?: string };
            const card = p.taskId ? await board.get(p.taskId) : undefined;
            const ws = card?.workstreamId ? workstreams?.get(card.workstreamId) : undefined;
            if (!card || !ws) return;
            // A turn of its own, not batched, so a failed send (the
            // session went failed) falls back to the decision card (§4.6).
            if (coordinatorSession?.inUse(ws.id)) {
              const sent = await coordinatorSession.sendTurn(ws.id, triageRedTurn({ cardId: card.id, title: card.title, body: card.body, ...(card.key ? { key: card.key } : {}), ...(p.number !== undefined ? { prNumber: p.number } : {}), ...(p.headSha ? { headSha: p.headSha } : {}) }));
              if (sent.ok) return;
              console.log(`inbox: triage-red for ${card.id} not sent to the coordinator session (${sent.error}); starting a decision card`);
            }
            const project = (await projects.list()).find((x) => x.path === card.repo);
            await startDecisionCard("triage-red", ws.id, project?.id, `The checks on PR #${p.number} (head ${p.headSha}) of "${card.title}" are failing after their retry. The card's brief:\n${card.body.slice(0, 3000)}`, card.id);
          },
        }),
        console.log,
        // Every event of a workstream whose session is in use also goes
        // to the session (§4.3); the handlers above still run.
        coordinatorSession ? [sessionStage(coordinatorSession)] : [],
      )
    : undefined;
  // The decisions channel (§4.9): Wissel's outbox, copied out by the
  // workstream's adapter, batched per interval.
  const channelOutbox = board instanceof SqliteBoard ? new ChannelOutbox(board.db) : undefined;
  const channelAdapterFor = (workstreamId: string) => {
    const ws = workstreams?.get(workstreamId);
    if (ws?.channel?.adapter !== "claude-docs") return undefined;
    const harness = harnesses.all().find((h) => h.enabled && h.tool === "claude-cli");
    const cwd = join(homedir(), ".wissel", "scratch", "channel-scribe");
    mkdirSync(cwd, { recursive: true });
    return { adapter: opts.channelAdapter ?? docScribeAdapter(opts.channelRunner ?? runViaBun, { cwd, ...(harness?.env ? { env: harness.env } : {}) }), target: ws.channel.target };
  };
  /** The owner review doc's reader (§4.4), for a claude-docs reviewDoc. */
  const commentReaderFor = (workstreamId: string): CommentReader | undefined => {
    const ws = workstreams?.get(workstreamId);
    if (ws?.reviewDoc?.adapter !== "claude-docs") return undefined;
    if (opts.commentReader) return opts.commentReader;
    const harness = harnesses.all().find((h) => h.enabled && h.tool === "claude-cli");
    const cwd = join(homedir(), ".wissel", "scratch", "comment-reader");
    mkdirSync(cwd, { recursive: true });
    return docCommentReader(opts.channelRunner ?? runViaBun, { cwd, ...(harness?.env ? { env: harness.env } : {}) });
  };
  const readOwnerCommentsFor = async (workstreamId: string, force: boolean) => {
    const ws = workstreams?.get(workstreamId);
    const reader = commentReaderFor(workstreamId);
    if (!ws || !reader || !dutyStore) return { status: "failed" as const, error: "this workstream has no claude-docs reviewDoc" };
    return readOwnerComments(
      {
        reader,
        getSetting: (k) => dutyStore.setting(k),
        setSetting: (k, v) => dutyStore.setSetting(k, v),
        startDecision: (context) => startDecisionCard("read-owner-comments", ws.id, ws.projects[0]?.projectId, context),
      },
      ws,
      force,
    );
  };
  // Once a day per workstream with a review doc (checked hourly); off
  // with the `ownerComments` setting (WISSEL_OWNER_COMMENTS=0).
  /** Every restartable timer this app started, by name. */
  const timers: Record<string, Restartable> = {};
  timers.ownerComments = restartable(
    everyInterval(() => {
      for (const ws of workstreams?.list() ?? []) {
        if (!ws.reviewDoc) continue;
        void readOwnerCommentsFor(ws.id, false).then(
          (r) => r.status !== "not-due" && console.log(`owner comments: ${ws.name}: ${r.status}${"error" in r ? ` (${r.error})` : ""}`),
          (e) => console.error(`owner comments: ${ws.name}: ${(e as Error).message}`),
        );
      }
    }),
    HOUR_MS,
    "ownerComments",
    timerSource,
  );
  const raiseHarnessLimitTask = async (e: HarnessLimitEvent, harness: { env?: Record<string, string> }) => {
    const task = harnessLimitTask(e, harness.env?.CLAUDE_CONFIG_DIR);
    if (!task || !ownerTasks) return;
    if (ownerTasks.list("open").some((t) => t.title === task.title)) return;
    const r = await ownerTasks.create({ ...task, blocks: [] });
    if (!r.ok) console.error(`harness limit: owner task not raised: ${r.error}`);
  };
  /** Starts a decision card: the router sends it to the decider agent. */
  const startDecisionCard = async (kind: ImplementedKind, workstreamId: string, projectId: string | undefined, context: string, subjectId?: string, extraLabels: string[] = []) => {
    const project = projectId ? (await projects.list()).find((x) => x.id === projectId) : undefined;
    return board.create({
      title: `Decide ${kind}${subjectId ? ` for ${subjectId.slice(0, 8)}` : ""}`,
      body: decisionBrief(kind, context),
      labels: [DECISION_LABEL, `decision:${kind}`, ...(subjectId ? [`subject:${subjectId}`] : []), ...extraLabels],
      ...(project ? { repo: project.path } : {}),
      workstreamId,
    });
  };
  // The conflict integrator gave up on a merge-forward (§4.4): one
  // resolve-conflict decision per give-up, none while the owner is
  // already asked, and at most MAX_CONFLICT_DECISIONS per card
  // (src/services/conflict-decisions.ts).
  const onConflictGaveUp = async (card: TaskCard, reason: string, detail: string, key: string) => {
    const ws = card.workstreamId ? workstreams?.get(card.workstreamId) : undefined;
    if (!ws) return;
    const open = ownerTasks?.list("open") ?? [];
    const gate = conflictDecisionGate(await board.list(), card.id, key, conflictQuestionOpen(open, card));
    if (!gate.start) {
      if (gate.reason === "capped" && ownerTasks) {
        const task = conflictCapTask(card, gate.count);
        if (!open.some((t) => t.title === task.title)) await ownerTasks.create({ ...task, blocks: [card.id] });
      }
      return;
    }
    const project = (await projects.list()).find((x) => x.path === card.repo);
    await startDecisionCard("resolve-conflict", ws.id, project?.id, `Merging main into the PR${card.pr ? ` #${card.pr.number}` : ""} of "${card.title}" conflicts, and ${reason}.\n\nWhat the merge said:\n${detail.slice(0, 6000)}\n\nThe card's brief:\n${card.body.slice(0, 3000)}`, card.id, [`${CONFLICT_KEY_LABEL_PREFIX}${key}`]);
  };
  board.events?.on("event", (e: BoardEvent) => {
    const ev = boardInboxEvent(e);
    if (ev) dispatcher?.push(ev);
  });
  // Made whenever owner tasks exist, and switched by the `hostGuard`
  // setting at each reading (§2.1: "next reading"); its thresholds are
  // read at each reading too.
  hostGuard =
    opts.hostGuard ??
    (ownerTasks
      ? new HostGuard({
          enabled: () => hostGuardOn(timerSetting),
          thresholds: () => thresholdsFromEnv(timerSetting),
          tempDirs: async () => {
            const running = await board.list({ status: "running" });
            const dirs = new Map<string, string[]>([[tmpdir(), []]]);
            for (const p of await projects.list()) {
              const dir = p.env?.TMPDIR ?? tmpdir();
              dirs.set(dir, [...(dirs.get(dir) ?? []), ...running.filter((t) => t.repo === p.path).map((t) => t.title)]);
            }
            return [...dirs].map(([path, runningCards]) => ({ path, runningCards }));
          },
          raise: async (title, why, steps) => {
            dispatcher?.push({ id: `host:short:${new Date().toISOString()}`, source: "host", kind: "host.short", payload: { why } });
            if (ownerTasks.list("open").some((t) => t.title === title)) return;
            await ownerTasks.create({ title, why, steps, check: ["bun", "run", "host:check"] });
          },
        })
      : undefined);
  // A conflict card closes itself once its work has landed, and the stall
  // watch tells someone about a card nothing has moved for
  // (docs/SDD-first-users.md §3.5). Both run on the PR watcher's clock.
  const conflictClose = new ConflictClose({ board: board as Board, runner: mergeContext.runner });
  // The orchestrator is made further down; until then no card waits on a harness.
  let harnessWaitOf: (id: string) => string | undefined = () => undefined;
  const stallWatch = new StallWatch({
    cards: () => board.list(),
    stallAfterMinutes: () => timerSetting("stallAfterMinutes"),
    unmetCondition: (card, byId) => conditionChecker.firstUnmet(card.waitsFor ?? [], byId, (t) => resolveLiveTip(t, byId)),
    harnessWait: (id) => harnessWaitOf(id),
    activity: async (card) => (await board.getResult(card.id))?.finishedAt,
  });
  board.events?.on("event", (e: BoardEvent) => {
    if ("task" in e) stallWatch.touch(e.task.id);
    else if (e.type === "task.archived") for (const t of e.tasks) stallWatch.touch(t.id);
    else if (e.type === "task.result") stallWatch.touch(e.result.taskId);
    else if (e.type === "task.decided") stallWatch.touch(e.decision.taskId);
  });
  const prWatcher = new PrWatcher({
    cards: () => board.list(),
    closeConflicts: () => conflictClose.tick(),
    setPullRequest: (id, pr) => board.setPullRequest(id, pr),
    runner: opts.prWatchRunner ?? runViaBun,
    mainBranchFor: async (repo) => {
      const base = (await projects.settingsFor(repo))?.delivery;
      if (base?.mode === "pull-request" && base.base) return base.base;
      const head = await (opts.prWatchRunner ?? runViaBun)(["git", "symbolic-ref", "-q", "--short", "HEAD"], { cwd: repo }).catch(() => undefined);
      return head && head.exitCode === 0 ? head.stdout.trim() : undefined;
    },
    record: async (e) => {
      await telemetry?.record(e);
      const ws = (await board.get(e.taskId))?.workstreamId;
      for (const ev of prInboxEvents(e, ws)) dispatcher?.push(ev);
    },
    // A dirty PR is brought up to date with main (card 10).
    onDirty: (card) => mergeForward({ board: board as Board, registry, merge: mergeContext, onGaveUp: (c, r, d, k) => onConflictGaveUp(c, r, d, k) }, card),
  });
  // An auto-merge that conflicted, with no PR yet, merges again once its
  // conflict integrator has finished (src/services/conflict-resume.ts).
  // Runs on the PR watcher's clock.
  const conflictResume = new ConflictResume({ board: board as Board, registry, merge: mergeContext, conflictClose });
  timers.prWatch = restartable(
    everyInterval(() => {
      void prWatcher.tick().catch((e) => console.error(`pr watcher: ${(e as Error).message}`));
      void conflictResume.tick().catch((e) => console.error(`conflict resume: ${(e as Error).message}`));
      void stallWatch.tick().catch((e) => console.error(`stall watch: ${(e as Error).message}`));
    }),
    PR_WATCH_INTERVAL_MS,
    "prWatch",
    timerSource,
  );
  // Digests and the executor's flush run on the real server only: a
  // start-up signal, not the live `prWatch` setting (tests leave it off).
  const serverTimers = opts.backgroundTimers === true;
  // The executor (docs/SDD-coordinator.md §4.3): what the gate allows is
  // done by a performer per kind. Channel, chat and tracker performers
  // come with their adapters (cards 17, 18).
  const outbound = board instanceof SqliteBoard ? new OutboundQueue(board.db) : undefined;
  const dutyStore = board instanceof SqliteBoard ? new DutyStore(board.db) : undefined;
  const executor =
    gateLog && outbound && workstreams
      ? new ActionExecutor({
          gateLog,
          queue: outbound,
          // Duty switches and Shadow (§4.13) feed the gate's context.
          ...(dutyStore ? { duties: (id: string | undefined) => dutyStore.owners(id), shadow: () => dutyStore.shadow() } : {}),
          workstream: (id) => (id ? workstreams.get(id) : undefined),
          hardLimits: opts.hardLimits ?? DEFAULT_HARD_LIMITS,
          mainBranchFor: async (a) => {
            const project = a.projectId ? (await projects.list()).find((p) => p.id === a.projectId) : undefined;
            if (!project) return "main";
            const d = project.delivery;
            if (d?.mode === "pull-request" && d.base) return d.base;
            const head = await runViaBun(["git", "symbolic-ref", "-q", "--short", "HEAD"], { cwd: project.path }).catch(() => undefined);
            return head && head.exitCode === 0 ? head.stdout.trim() : "main";
          },
          performers: {
            "card.start": async (a) => {
              // A workstream's ticket comes before its first card, when a
              // tracker is set up (§4.10).
              const startWs = a.workstreamId ? workstreams.get(a.workstreamId) : undefined;
              if (startWs && !startWs.ticket && opts.tickets?.provider) throw new Error(`workstream "${startWs.name}" needs a ticket before its first card`);
              const started = prepareCardStart((a.payload?.card ?? {}) as CardStart, undefined);
              if (!started.ok) throw new Error(started.error);
              const card = { ...started.task, ...(a.workstreamId ? { workstreamId: a.workstreamId } : {}) };
              const check = await validateNewTask(card, { board: board as Board, registry, router, harnesses, modelsCachePath, now: new Date(), projectHarnessFor, workstreamExists: (id) => workstreams.get(id) !== undefined });
              if (!check.ok) throw new Error(check.error);
              const settings = check.task.repo ? await projects.settingsFor(check.task.repo) : undefined;
              const withRules = prepareCardStart(check.task, settings);
              const made = await board.create(withRules.ok ? withRules.task : check.task);
              return `started card ${made.id}`;
            },
            "owner.task": async (a) => {
              const p = (a.payload ?? {}) as { title?: unknown; why?: unknown; steps?: unknown };
              const error = ownerTaskError({ title: p.title, why: p.why, steps: p.steps });
              if (error || !ownerTasks) throw new Error(error ?? "no owner tasks on this board");
              const r = await ownerTasks.create({ title: p.title as string, why: p.why as string, steps: p.steps as string[] });
              if (!r.ok) throw new Error(r.error);
              return `raised owner task ${r.task.id}`;
            },
            "host.restart-when-idle": async () => {
              const r = await restart.request();
              if (!r.ok) throw new Error(r.error);
              return "restart when idle requested";
            },
            // The tracker (§4.10): only with writeBack on, which the
            // handover keeps off until the owner turns it on.
            "ticket.transition": async (a) => {
              const provider = opts.tickets?.provider;
              const key = a.payload?.key;
              const stage = a.payload?.stage as TicketStage | undefined;
              if (!provider) throw new Error("no ticket tracker is set up");
              if (!provider.writeBack) throw new Error("tracker writeBack is off, so the ticket was not moved");
              if (typeof key !== "string" || !stage) throw new Error("ticket.transition needs payload.key and payload.stage");
              const id = await transitionFor(provider, key, stage);
              if (!id) throw new Error(`${key} has no transition to "${stage}"`);
              await provider.transition(key, id);
              return `moved ${key} to ${stage}`;
            },
            "ticket.comment": async (a) => {
              const provider = opts.tickets?.provider;
              if (!provider) throw new Error("no ticket tracker is set up");
              if (!provider.writeBack) throw new Error("tracker writeBack is off, so nothing was commented");
              if (typeof a.payload?.key !== "string" || typeof a.payload?.text !== "string") throw new Error("ticket.comment needs payload.key and payload.text");
              await provider.comment(a.payload.key, a.payload.text);
              return `commented on ${a.payload.key}`;
            },
            "chat.post": async (a) => {
              if (!opts.chat) throw new Error("no chat adapter is set up (integrations.yaml chat:)");
              const ws = a.workstreamId ? workstreams.get(a.workstreamId) : undefined;
              const channel = a.target?.channel;
              if (!ws?.chat || channel !== ws.chat.channel || typeof a.payload?.text !== "string") throw new Error("chat.post needs the workstream's chat channel and payload.text");
              const { ts } = await opts.chat.post(channel, a.payload.text);
              return `posted to ${channel} (${ts})`;
            },
            // A channel message joins the outbox; the adapter posts the
            // batch at the next interval (§4.9).
            "channel.post": async (a) => {
              const ws = a.workstreamId ? workstreams.get(a.workstreamId) : undefined;
              if (!ws?.channel || !channelOutbox) throw new Error("this workstream has no channel");
              const error = channelMessageError(a.payload?.message);
              if (error) throw new Error(error);
              const row = channelOutbox.add(ws.id, a.payload!.message as ChannelMessage);
              return `queued for the ${ws.channel.adapter} channel (${row.id})`;
            },
            // An allowed decision takes effect (§4.4).
            decision: async (a) => {
              const out = a.payload?.output as DecisionOutput | undefined;
              if (!out || !a.workstreamId) throw new Error("a decision action needs payload.output and a workstream");
              const sourceCardId = typeof a.payload?.sourceCardId === "string" ? a.payload.sourceCardId : undefined;
              if (out.kind === "plan-batch") {
                const project = a.projectId ? (await projects.list()).find((x) => x.id === a.projectId) : undefined;
                // Plans start unless held (§4.14): each card waits a few
                // minutes, shown in the coordinator window with Hold.
                const startsAt = planStartsAt(new Date(), planHoldMinutes(timerSetting));
                // In order, with each sibling key a card waits for turned
                // into card-done on that sibling's new card (plan-start.ts).
                const lines = await startPlan(out.cards, async (pc, waitsFor) => {
                  const c = pc as PlannedCard;
                  const r = await executor!.execute({ kind: "card.start", workstreamId: a.workstreamId, ...(a.projectId ? { projectId: a.projectId } : {}), payload: { card: { title: c.title, body: c.body, labels: plannedLabels(c.labels), ...(project ? { repo: project.path } : {}), ...(c.key ? { key: c.key } : {}), ...(c.files ? { files: c.files } : {}), ...(waitsFor ? { waitsFor } : {}), ...(c.tier ? { review: { tier: c.tier } } : {}), ...(startsAt ? { notBefore: startsAt } : {}) } } });
                  if (r.status === "done") {
                    const id = /started card ([0-9a-f-]{36})/.exec(r.detail)?.[1];
                    return id ? { ok: true, id } : { ok: false, error: `started, but its id is not in "${r.detail}"` };
                  }
                  return { ok: false, error: r.status === "failed" ? r.error : `card start was ${r.status}` };
                });
                const missed = lines.filter((l) => !l.ok);
                // A plan that started only in part says so where the owner
                // looks, not only in the decision's result line.
                if (missed.length && ownerTasks) {
                  const ws = workstreams.get(a.workstreamId);
                  await ownerTasks.create({
                    title: `Plan started in part: ${missed.length} of ${lines.length} card(s) in ${ws?.name ?? a.workstreamId}`,
                    why: missed.map((l) => `${l.key ?? l.title}: ${l.error}`).join("\n").slice(0, 3000),
                    steps: ["Start the missing cards by hand, or run plan-batch again", "Press Done"],
                  }).catch((e) => console.error(`plan-batch: owner task failed: ${(e as Error).message}`));
                }
                return `planned ${out.cards.length} card(s): ${lines.map((l) => `${l.key ?? l.title}: ${l.ok ? "done" : `failed (${l.error})`}`).join("; ")}`;
              }
              if (out.kind === "decide-default") {
                const d = decisions!.add({ workstreamId: a.workstreamId, text: out.text, alternative: out.alternative, lean: out.lean, by: "wissel", ...(sourceCardId ? { sourceCardId } : {}) });
                return `took decision ${d.id}: ${out.text}`;
              }
              if (out.kind === "read-owner-comments") {
                // Answers go to the channel as gated `answer` lines;
                // follow-ups start as cards, unless held, like a plan.
                const ws = workstreams.get(a.workstreamId);
                const where = { workstreamId: a.workstreamId, ...(a.projectId ? { projectId: a.projectId } : {}) };
                const said: string[] = [];
                for (const x of out.answers) {
                  if (!ws?.channel) {
                    said.push("answer: no channel");
                    continue;
                  }
                  const text = `"${x.comment.slice(0, 300)}": ${x.answer}`.slice(0, 2000);
                  const r = await executor!.execute({ kind: "channel.post", message: "answer", ...where, target: { channel: ws.channel.target }, payload: { message: { kind: "answer", text } } });
                  said.push(`answer: ${r.status}`);
                }
                const project = a.projectId ? (await projects.list()).find((x) => x.id === a.projectId) : undefined;
                const startsAt = planStartsAt(new Date(), planHoldMinutes(timerSetting));
                for (const f of out.followUps) {
                  const r = await executor!.execute({ kind: "card.start", ...where, payload: { card: { title: f.title, body: f.body, labels: plannedLabels(undefined), ...(project ? { repo: project.path } : {}), ...(startsAt ? { notBefore: startsAt } : {}) } } });
                  said.push(`follow-up "${f.title}": ${r.status}`);
                }
                return `owner comments: ${out.answers.length} answer(s), ${out.followUps.length} follow-up(s): ${said.join("; ")}`;
              }
              const subject = typeof a.payload?.subjectId === "string" ? await board.get(a.payload.subjectId) : undefined;
              if (out.kind === "resolve-conflict") {
                if (!subject) throw new Error("resolve-conflict needs the card it is about");
                // A resolution is a fix round on the same branch, in the
                // card's worktree; it is reviewed and delivered again.
                if (out.verdict === "card") return `resolution: ${await pushBackGateFailure(board as Board, subject, `Resolve the conflict with main. The resolve-conflict decision says how:\n\n${out.resolution}`)}`;
                const r = await ownerTasks!.create({ title: `Merge conflict: ${subject.title}`, why: `Main conflicts with this card's PR and the conflict integrator gave up. ${out.reason}\n\nThe question: ${out.question}`, steps: ["Answer the question in the card's brief", "Retry the card, or dismiss this"], blocks: [] });
                return r.ok ? `conflict question raised: owner task ${r.task.id}` : `conflict question: ${r.error}`;
              }
              if (!subject) throw new Error("triage-red needs the card it is about");
              if (out.verdict === "retry") return `retry: ${await mergeForward({ board: board as Board, registry, merge: mergeContext, onGaveUp: (c, r, d, k) => onConflictGaveUp(c, r, d, k) }, subject)}`;
              if (out.verdict === "fix-round") return `fix round: ${await pushBackGateFailure(board as Board, subject, `Triage: ${out.reason}`)}`;
              const r = await ownerTasks!.create({ title: `Spec question: ${subject.title}`, why: `The gates stay red and triage says the brief can't be met as written: ${out.reason}`, steps: ["Answer the question in the card's brief", "Retry the card, or dismiss this"], blocks: [] });
              return r.ok ? `spec question raised: owner task ${r.task.id}` : `spec question: ${r.error}`;
            },
            "pr.merge-forward": async (a) => {
              const card = typeof a.payload?.taskId === "string" ? await board.get(a.payload.taskId) : undefined;
              if (!card) throw new Error("pr.merge-forward needs payload.taskId of a delivered card");
              return `merge forward: ${await mergeForward({ board: board as Board, registry, merge: mergeContext, onGaveUp: (c, r, d, k) => onConflictGaveUp(c, r, d, k) }, card)}`;
            },
          },
          ask: async (a, record, forWhom) => {
            if (!ownerTasks) return undefined;
            // What it would do, in words: the decider's proposal and its
            // reason, not the action's JSON.
            // A decision's subject card goes in blocks, so a later give-up
            // on the same card can see the question is still open.
            const subject = a.kind === "decision" && typeof a.payload?.subjectId === "string" ? [a.payload.subjectId] : [];
            const r = await ownerTasks.create({
              blocks: subject,
              title: `Wissel asks ${forWhom}: ${a.kind}${a.decisionKind ? ` (${a.decisionKind})` : ""}`,
              why: [`The gate (rule: ${record.rule}) wants ${forWhom} to decide before Wissel does this:`, ...describeProposal(a as never)].join("\n"),
              steps: [
                "Read what Wissel proposes",
                `To let Wissel do this kind itself from now on, add ${a.decisionKind ?? a.kind} to the project's ${a.decisionKind ? "decideAlone" : "role"} (Settings in the coordinator window)`,
                "Otherwise do it yourself and press Done, or Dismiss to drop it",
              ],
            });
            return r.ok ? r.task.id : undefined;
          },
        })
      : undefined;
  if (channelOutbox) {
    // Posting and reading follow `channelIntervalMs` and `channelReadMs`
    // (0 is off) live, whatever the PR watcher's switch says.
    const post = () => void flushChannel(channelOutbox, channelAdapterFor).catch((e) => console.error(`channel: ${(e as Error).message}`));
    timers.channelPost = restartable(everyInterval(post), "channelIntervalMs", undefined, timerSource);
    // Reading the channel costs a scribe run per workstream each time, so
    // it is off unless an interval is set. The cursor is kept, so a
    // restart (or an import, §7) picks up where reading stopped.
    const read = async () => {
      for (const ws of workstreams?.list() ?? []) {
        const a = channelAdapterFor(ws.id);
        if (!a) continue;
        const got = await a.adapter.read(a.target, dutyStore?.setting(`channelCursor:${ws.id}`)).catch((e) => (console.error(`channel: reading ${ws.name}: ${(e as Error).message}`), undefined));
        if (!got) continue;
        if (got.cursor) dutyStore?.setSetting(`channelCursor:${ws.id}`, got.cursor);
        for (const entry of got.entries) dispatcher?.push({ id: `channel:${ws.id}:${entry.entryId}`, source: "channel", kind: "channel.entry", workstreamId: ws.id, payload: entry });
      }
    };
    timers.channelRead = restartable(everyInterval(() => void read()), "channelReadMs", undefined, timerSource);
  }
  // A passing review's carry-forward (§4.6) to the workstream's ticket,
  // through the gate and the tracker's ticket.comment, which refuses
  // while writeBack is off; the orchestrator then makes a card instead.
  mergeContext.commentOnTicket = async (card, text) => {
    const ws = card.workstreamId ? workstreams?.get(card.workstreamId) : undefined;
    if (!ws?.ticket || !executor) return false;
    const out = await executor.execute({ workstreamId: ws.id, ...(ws.projects[0] ? { projectId: ws.projects[0].projectId } : {}), kind: "ticket.comment", payload: { key: ws.ticket, text } });
    return out.status === "done";
  };
  // Tracker rules (§4.10): after each change to a workstream's cards, its
  // ticket moves forward through the gate, once per stage. A move that
  // didn't happen (writeBack off) is tried once per stage per run.
  const trackerState = board instanceof SqliteBoard ? new TrackerState(board.db) : undefined;
  const trackerTried = new Set<string>();
  const evaluateTracker = async (workstreamId: string) => {
    const ws = workstreams?.get(workstreamId);
    if (!ws?.ticket || !executor || !trackerState) return;
    const cards = workCards(await board.list(), ws.id);
    const stage = ticketStage(cards);
    if (!stage || !isForward(trackerState.get(ws.id), stage) || trackerTried.has(`${ws.id}:${stage}`)) return;
    trackerTried.add(`${ws.id}:${stage}`);
    const base = { workstreamId: ws.id, ...(ws.projects[0] ? { projectId: ws.projects[0].projectId } : {}) };
    const moved = await executor.execute({ ...base, kind: "ticket.transition", payload: { key: ws.ticket, stage } });
    if (moved.status === "done") {
      trackerState.set(ws.id, stage);
      await executor.execute({ ...base, kind: "ticket.comment", payload: { key: ws.ticket, text: moveComment(stage, cards) } });
    }
    console.log(`tracker: ${ws.ticket} -> ${stage}: ${moved.status}${"error" in moved ? ` (${moved.error})` : ""}`);
  };
  const pendingTracker = new Set<string>();
  board.events?.on("event", (e: BoardEvent) => {
    const id = "task" in e && e.task?.workstreamId;
    if (!id || pendingTracker.has(id)) return;
    pendingTracker.add(id);
    queueMicrotask(() => {
      pendingTracker.delete(id);
      void evaluateTracker(id).catch((err) => console.error(`tracker: ${(err as Error).message}`));
    });
  });
  // Digests (§4.11): Wissel's own numbers, no model call, out through the
  // gate to the workstream's chat, else its channel.
  const digestRuns = board instanceof SqliteBoard ? new DigestRuns(board.db) : undefined;
  const digestText = async (ws: Workstream) =>
    buildDigest({
      ws,
      cards: await board.list(),
      ownerTasks: ownerTasks?.list("open") ?? [],
      queued: outbound?.list({ workstreamId: ws.id, queuedOnly: true }).length ?? 0,
      ...(() => {
        const cap = sweepSettings().maxConcurrentTasks;
        return cap ? { cap } : {};
      })(),
      host: readHost(join(homedir(), ".wissel"), [tmpdir()]),
      now: new Date(),
    });
  const sendDigest = async (ws: Workstream) => {
    if (!executor) return undefined;
    const text = await digestText(ws);
    const base = { workstreamId: ws.id, ...(ws.projects[0] ? { projectId: ws.projects[0].projectId } : {}) };
    if (ws.chat) return executor.execute({ ...base, kind: "chat.post", target: { channel: ws.chat.channel }, payload: { text } });
    if (ws.channel) return executor.execute({ ...base, kind: "channel.post", target: { channel: ws.channel.target }, payload: { message: { kind: "status", text: text.slice(0, 2000) } } });
    return undefined;
  };
  if (digestRuns && workstreams && serverTimers) {
    const since = new Date();
    const tick = async () => {
      const now = new Date();
      for (const { ws, key } of dueDigests(workstreams.list(), digestRuns, since, now)) {
        digestRuns.mark(key, now);
        const r = await sendDigest(ws);
        console.log(`digest: ${ws.name}: ${r?.status ?? "no chat or channel"}`);
      }
    };
    setInterval(() => void tick().catch((e) => console.error(`digest: ${(e as Error).message}`)), 60_000).unref?.();
  }
  if (executor && serverTimers) {
    const flush = () => void executor.flush().catch((e) => console.error(`executor: ${(e as Error).message}`));
    setInterval(flush, EXECUTOR_FLUSH_MS).unref?.();
  }
  if (hostGuard && !opts.hostGuard) {
    // Reads the host every 30 s while the `hostGuard` setting is on, and
    // once as soon as it is turned on.
    const guard = hostGuard;
    const tick = () => void guard.refresh().catch((e) => console.error(`host guard: ${(e as Error).message}`));
    timers.hostGuard = restartable(everyInterval(tick, { now: true }), HOST_GUARD_INTERVAL_MS, "hostGuard", timerSource);
  }
  const needsYouOpts: NeedsYouOptions = {
    ownerTaskFor: (cardId) => ownerTasks?.byCard(cardId),
    raised: (cardId) => conflictClose.raised.get(cardId) ?? stallWatch.lineFor(cardId),
    async worktreeChanged(task, worktree) {
      const key = `${worktree.path}\0${task.mergeTarget ?? ""}\0${worktree.base ?? ""}`;
      const hit = worktreeChangedCache.get(key);
      if (hit && Date.now() - hit.at < 30_000) return hit.value;
      const value = await worktreeHasChanges(mergeContext.runner, worktree.path, task.mergeTarget, worktree.base);
      worktreeChangedCache.set(key, { at: Date.now(), value });
      return value;
    },
  };
  const feed = createFeedSource({
    board: board as Board,
    needsYou: (tasks) => needsYouFor(board, tasks, needsYouOpts),
    pipelines,
    telemetryPath: telemetry?.filePath,
    audioDir,
    disabledHarnesses: () => harnesses.all().filter((h) => !h.enabled).map((h) => h.id),
  });
  const projectEli5ClientFactory = opts.projectEli5ClientFactory;

  // Ask wissel (docs/SDD-wissel-app.md §3.4). A pipeline Ask starts runs
  // on exactly the same path as POST /pipelines/:id/run, but Ask answers
  // as soon as the root card exists instead of waiting for the run.
  const conversations = new SqliteConversationStore((board as SqliteBoard).db);
  // The routes below and Ask's control actions (docs/SDD-wissel-app.md
  // §3.7) share these, and the functions in board-actions.ts.
  const harnessControl: HarnessControlDeps = {
    harnesses,
    harnessesPath,
    harnessRunner,
    modelsCachePath,
    // Tasks held because no harness for this tool was enabled (see
    // Orchestrator.process) only get re-checked on a sweep, and a
    // harness toggle isn't a board event, so trigger one here.
    afterEnable: () => {
      if (sweepOn()) void orchestrator.sweep();
    },
  };
  const mcpControl: McpControlDeps = { mcpServers, mcpServersPath, reachability: mcpServerReachabilityOpts };
  const concierge = createConcierge({
    controls: {
      board: board as Board,
      // The board's Run now: same orchestrator, same in-flight guard.
      runNow: (taskId) => orchestrator.runNow(taskId, manualExecutors),
      gitRunner: runViaBun,
      merge: mergeContext,
      registry,
      harness: harnessControl,
      mcp: mcpControl,
      pipelines,
      projects,
      // The /schedules routes' deps: Ask's schedule actions run the same
      // functions (docs/SDD-schedules.md §3.9).
      schedules: scheduleControl,
    },
    pending: new SqlitePendingActionStore((board as SqliteBoard).db),
    board: board as Board,
    registry,
    router,
    pipelines,
    projects,
    harnesses: opts.conciergeHarnesses ?? harnesses,
    conversations,
    executor: opts.conciergeExecutor ?? new ReadOnlyExecutor({ memoryPath: opts.memoryPath, injectMemory }),
    telemetry,
    homeDir: opts.conciergeHomeDir,
    ...(opts.conciergeNow ? { now: opts.conciergeNow } : {}),
    startPipeline: (pipeline, input) =>
      new Promise<TaskCard>((resolve, reject) => {
        // Settled runs resolve too (a no-op after onRootCreated), so a
        // path that never makes a root can't leave Ask waiting.
        runPipelineNow(pipelineRunDeps, pipeline.id, undefined, input, { onRootCreated: resolve }).then(resolve, (e: unknown) => {
          // Before the root exists this rejects Ask's action; after, the
          // promise is settled and the run's own cards show the failure.
          reject(e);
          console.error(`ask: pipeline "${pipeline.name}" run failed: ${e instanceof Error ? e.message : String(e)}`);
        });
      }),
  });

  // Voice (docs/SDD-wissel-app.md §3.5): notes become Ask text through
  // the local speaches service; replies become speech through the same
  // Kokoro, and Kokoro queue, as the podcasts.
  const stt = new SttClient({
    baseUrl: () => opts.stt?.url ?? instanceSettings?.get("sttUrl"),
    model: () => opts.stt?.model ?? instanceSettings?.get("sttModel"),
    language: () => opts.stt?.language ?? instanceSettings?.get("sttLanguage"),
    timeoutMs: opts.stt?.timeoutMs,
    healthTimeoutMs: opts.stt?.healthTimeoutMs,
  });
  const replyTts = new TtsExecutor({
    baseUrl: ttsUrl,
    voice: ttsVoice,
    audioDir,
    // One /health try: the queue already keeps our own podcasts from
    // overlapping, so a Kokoro that doesn't answer is down, and Milton
    // should hear that now, not in 30 s.
    healthWaitMs: opts.replyAudio?.healthWaitMs ?? 0,
    healthRetryMs: opts.replyAudio?.healthRetryMs,
    timeoutMs: opts.replyAudio?.timeoutMs ?? 5 * 60_000,
  });
  const replyAudio = createReplyAudio({
    audioDir,
    message: (id) => conversations.message(id),
    speak: (text, file, o) => replyTts.speak(text, file, o),
    queueWaitMs: opts.replyAudio?.queueWaitMs,
  });

  // One Orchestrator instance regardless of whether the automatic loop is
  // started, so its `inFlight` guard covers both paths — a human clicking
  // "Run" on a card the automatic sweep is mid-processing (or vice versa)
  // gets a clean "already running" error instead of a double-run, not two
  // independent trackers that can't see each other.
  const orchestrator = new Orchestrator(
    board as Board & { events: import("node:events").EventEmitter },
    registry,
    router,
    autoExecutors,
    telemetry,
    {
      // orchestrator, executeWriteTier, autoChain and the two caps, read
      // on each sweep (docs/SDD-settings-tab.md §4.3).
      settings: sweepSettings,
      holdNewWork,
      startConditions: async (task, byId) => {
        const unmet = await conditionChecker.firstUnmet(task.waitsFor ?? [], byId, (t) => resolveLiveTip(t, byId));
        return unmet ? describeCondition(unmet) : undefined;
      },
      onStart: (task, tasks) => void warnOverlaps(task, tasks),
      ...(opts.cardCredentials ? { credentials: opts.cardCredentials } : {}),
      // An account problem (out of credits, signed out, an untrusted
      // folder) raises one owner task, not a red card per run.
      onHarnessLimit: (e, harness) => void raiseHarnessLimitTask(e, harness),
      merge: mergeContext,
      harnesses,
      memoryPath: opts.memoryPath,
      // A rate-limited pipeline step resumes on the same context POST
      // /pipelines/:id/run starts it with (docs/SDD-pipelines.md §3.8).
      resumePipelineStep: (task) =>
        resumePipelineStep(board as Board, registry, task, { executors: manualExecutors, pipelines, harnesses, telemetry, memoryPath: opts.memoryPath }),
    },
  );
  harnessWaitOf = (id) => orchestrator.harnessWait(id);
  // Unconditional — cleanup of existing state, not automation of new
  // work, so it runs even when WISSEL_ORCHESTRATOR is off. Every task
  // found at "running" here is a crash/restart orphan (see
  // reconcileOrphanedTasks's own doc comment and docs/SDD-crash-recovery.md
  // §3.1); "dispatched" tasks are deliberately untouched. Sequenced
  // strictly before orchestrator.start()'s own initial sweep() below —
  // not raced against it — so a reconciled task is actually eligible by
  // the time that sweep runs, rather than reset a tick too late with
  // nothing left to trigger a follow-up sweep. The returned fetch
  // handler itself also awaits this below, so a request can never
  // observe a still-orphaned task as "running" post-boot.
  const crashRecoveryReady = (async () => {
    const orphanedCount = await reconcileOrphanedTasks(board).catch((e) => {
      console.error(`crash recovery: reconciliation failed: ${(e as Error).message}`);
      return 0;
    });
    console.log(`crash recovery: reset ${orphanedCount} orphaned running task(s) back to inbox`);

    // A card whose worktree landed (TaskResult.mergedSha in HEAD) but
    // that a crash left short of done. Before the verdict pass, so that
    // pass never re-drives a merge for a card this already settled.
    const landedCount = await reconcileLandedMerges(board as Board, commandRunner).catch((e) => {
      console.error(`crash recovery: landed-merge reconciliation failed: ${(e as Error).message}`);
      return 0;
    });
    console.log(`crash recovery: moved ${landedCount} already-landed card(s) to done`);

    // Sequenced strictly after the above, not raced against it — a
    // "running" implementer that's also somehow its own reviewer's
    // parent (impossible today, but this ordering costs nothing and
    // avoids ever having to reason about the two passes interleaving).
    // See docs/SDD-crash-recovery.md's interrupted-review-verdict
    // section and reconcileInterruptedReviewVerdicts's own doc comment.
    const recoveredCount = await reconcileInterruptedReviewVerdicts(board as Board, registry, { ...mergeContext, runner: commandRunner }).catch((e) => {
      console.error(`crash recovery: review-verdict reconciliation failed: ${(e as Error).message}`);
      return 0;
    });
    console.log(`crash recovery: recovered ${recoveredCount} interrupted review verdict(s)`);
  })();
  if (sweepOn()) void crashRecoveryReady.then(() => orchestrator.start());
  // Turning the orchestrator (or auto-chain) on in Settings starts the loop
  // with no restart; turning it off stops new routing, and running cards
  // finish (docs/SDD-settings-tab.md §7). A changed cap or write-tier
  // switch sweeps again, so it applies at once.
  const SWEEP_KEYS = new Set<string>(["orchestrator", "executeWriteTier", "autoChain", "maxConcurrentTasks", "sweepSpendCeilingUsd"]);
  sweepStore?.onChanged((key) => {
    if (!SWEEP_KEYS.has(key)) return;
    if (sweepOn()) void crashRecoveryReady.then(() => orchestrator.start());
    else if (orchestrator.running) orchestrator.stop();
  });
  // Always wired, regardless of WISSEL_ORCHESTRATOR — a completed
  // subtask set should get its integrator card queued the moment it
  // completes, the same way spawnReviewerTask always queues a reviewer
  // card, whether or not anything dispatches it automatically. Uses the
  // board's own event stream, which every path that can produce
  // `status: "done"` emits on (finishResult's several branches AND a
  // human's explicit POST /tasks/:id/merge, below) — see
  // wireAutoIntegrator's own doc comment.
  wireAutoIntegrator(board as Board & { events: import("node:events").EventEmitter }, registry);

  // Off by default (WISSEL_MEMORY_CURATION) — see
  // src/core/memory-scheduler.ts and docs/SDD-memory-curator.md §9.
  // Uses the same manualExecutors pool and orchestrator.runNow path a
  // human's board "Run now" click already uses, so a curation run is
  // never a separate execution mechanism to keep in sync.
  // Each scheduler below is restartable (§4.3): its switch and interval
  // hours follow Settings live.
  if (telemetry) {
    timers.memoryCuration = restartable(
      {
        start: (intervalHours) =>
          startMemoryScheduler({
            board: board as Board,
            orchestrator,
            executors: manualExecutors,
            telemetryPath: telemetry.filePath,
            intervalHours,
            memoryPath: opts.memoryPath,
          }).stop,
      },
      "memoryIntervalHours",
      "memoryCuration",
      timerSource,
    );
  }

  // Off by default (WISSEL_AUTO_ARCHIVE) — see
  // src/core/archive-scheduler.ts and docs/SDD-task-archiving.md §3.3.
  // No telemetry dependency, unlike memory curation above: due-ness is
  // read straight off TaskCard.doneAt via board.list().
  timers.autoArchive = restartable(
    { start: (checkIntervalHours) => startArchiveScheduler({ board: board as Board, checkIntervalHours }).stop },
    "archiveCheckIntervalHours",
    "autoArchive",
    timerSource,
  );

  // Off by default (WISSEL_MODEL_REFRESH) — see
  // src/core/model-refresh-scheduler.ts and docs/SDD-model-selection.md
  // §8. Refreshes every harness's known model list into
  // ~/.wissel/models-cache.json (static re-copy for claude-cli/codex-cli,
  // a live client.models.list() call for anthropic-api).
  timers.modelRefresh = restartable(
    { start: (intervalHours) => startModelRefreshScheduler({ harnesses, cachePath: modelsCachePath, intervalHours }).stop },
    "modelRefreshIntervalHours",
    "modelRefresh",
    timerSource,
  );

  // Off by default (WISSEL_MERGE_HEALTH) — see
  // src/core/merge-health-scheduler.ts and
  // docs/SDD-crash-recovery.md §3.2/§4. Detection + board visibility of
  // any repo left mid-merge (a dangling `.git/MERGE_HEAD`), never
  // auto-resolution — `GET /merge-health` below reads `getLast()`
  // directly, so it stays [] (not an error) whenever this is off.
  let mergeHealthScheduler: ReturnType<typeof startMergeHealthScheduler> | undefined;
  timers.mergeHealth = restartable(
    {
      start: (checkIntervalHours) => {
        const s = startMergeHealthScheduler({ board: board as Board, projects, runner: commandRunner, checkIntervalHours });
        mergeHealthScheduler = s;
        return () => {
          s.stop();
          if (mergeHealthScheduler === s) mergeHealthScheduler = undefined;
        };
      },
    },
    "mergeHealthIntervalHours",
    "mergeHealth",
    timerSource,
  );

  // Always on in the real server (the bootstrap sets schedulesEnabled):
  // an enabled schedule fires at its time with no restart
  // (docs/SDD-schedules.md §3.4). Stopped before agent processes are
  // killed on shutdown, so it can't start a run on the way down.
  if (opts.schedulesEnabled) {
    scheduleRunner.start();
    onShutdown(() => scheduleRunner.stop());
  }

  // The session host rides along on the fetch handler, so the server's
  // websocket (the browser terminal, docs/SDD-coordinator-tmux.md §4.7)
  // reaches the same sessions and transcript.
  return Object.assign(async function fetch(req: Request, server?: ServerLike): Promise<Response> {
    // Guarantees no request ever observes a crash-orphaned "running"
    // task before this boot's one-time reconciliation has actually run
    // — explicit sequencing, not a timing assumption. Near-instant in
    // practice (a couple of local sqlite calls), already resolved by
    // the time any real request arrives.
    await crashRecoveryReady;
    const url = new URL(req.url);
    const parts = url.pathname.split("/").filter(Boolean);

    try {
      if (url.pathname === "/health") return new Response("ok");

      // No favicon anywhere in this project's history — every browser tab
      // requests it by default regardless, and an unhandled 404 shows up
      // as a console error in any e2e test strict enough to assert zero
      // of them (confirmed live: e2e/live-task-output.spec.ts's console-
      // error assertions were the first to notice). 204 is quieter than a
      // 404 without needing an actual icon file.
      if (url.pathname === "/favicon.ico") return new Response(null, { status: 204 });

      // No auth, same as /health — nothing in VersionInfo is sensitive.
      if (url.pathname === "/version") return json({ ...getVersionInfo(), writeSandbox });

      if ((url.pathname === "/" || url.pathname === "/board") && req.method === "GET") {
        return new Response(Bun.file(new URL("board.html", PUBLIC_DIR)));
      }

      // The wissel app (app/, its own Vite build — docs/SDD-wissel-app.md
      // §3.1): static files plus an SPA fallback, see serveAppAsset.
      if (isAppPath(url.pathname)) {
        if (req.method !== "GET") return notFound();
        return serveAppAsset(url.pathname, appDist);
      }

      // The task-output row renderer (docs/SDD-live-task-output.md §3.5)
      // — a plain browser script, served as a static sibling file the
      // same way board.html itself is, so it's also directly `import`-able
      // by bun test with zero build step (see test/render-task-output.test.ts).
      if (url.pathname === "/render-task-output.js" && req.method === "GET") {
        return new Response(Bun.file(new URL("render-task-output.js", PUBLIC_DIR)));
      }

      // The merge-health banner's pure render decision (docs/SDD-crash-
      // recovery.md §3.2/§4) — same "static sibling file, zero build
      // step, directly import-able by bun test" reasoning as
      // render-task-output.js above.
      if (url.pathname === "/user-mode.js" && req.method === "GET") {
        return userModeScriptResponse();
      }

      if (url.pathname === "/render-merge-health.js" && req.method === "GET") {
        return new Response(Bun.file(new URL("render-merge-health.js", PUBLIC_DIR)));
      }

      // Harness capacity + an agent's preferred harness list for the
      // fleet rows and the Manage harnesses panel (docs/SDD-agent-
      // harness-preference.md §3.7). Same static-sibling reasoning.
      if (url.pathname === "/render-harness-preference.js" && req.method === "GET") {
        return new Response(Bun.file(new URL("render-harness-preference.js", PUBLIC_DIR)));
      }

      // The board shell's hash routes (docs/SDD-ui-cleanup.md §3.1).
      // Same static-sibling reasoning.
      if (url.pathname === "/board-routes.js" && req.method === "GET") {
        return new Response(Bun.file(new URL("board-routes.js", PUBLIC_DIR)));
      }

      // The board's status→lane table and card placement (docs/SDD-ui-
      // cleanup.md §3.2). Same static-sibling reasoning.
      if (url.pathname === "/board-lanes.js" && req.method === "GET") {
        return new Response(Bun.file(new URL("board-lanes.js", PUBLIC_DIR)));
      }

      // The "+ New" drawer's live-card search (docs/SDD-ui-cleanup.md
      // §3.3). Same static-sibling reasoning.
      if (url.pathname === "/board-members.js" && req.method === "GET") {
        return new Response(Bun.file(new URL("board-members.js", PUBLIC_DIR)));
      }
      // Setup > Settings' board settings (docs/SDD-settings-tab.md §4.5).
      if (url.pathname === "/board-settings.js" && req.method === "GET") {
        return new Response(Bun.file(new URL("board-settings.js", PUBLIC_DIR)));
      }
      // Setup > Checks (docs/SDD-first-users.md §3.2).
      if (url.pathname === "/board-checks.js" && req.method === "GET") {
        return new Response(Bun.file(new URL("board-checks.js", PUBLIC_DIR)));
      }
      if (url.pathname === "/board-dock.js" && req.method === "GET") {
        return new Response(Bun.file(new URL("board-dock.js", PUBLIC_DIR)));
      }
      if (url.pathname === "/board-new.js" && req.method === "GET") {
        return new Response(Bun.file(new URL("board-new.js", PUBLIC_DIR)));
      }

      // The Pipelines page's rows (docs/SDD-ui-cleanup.md §3.4). Same
      // static-sibling reasoning.
      if (url.pathname === "/board-pipelines.js" && req.method === "GET") {
        return new Response(Bun.file(new URL("board-pipelines.js", PUBLIC_DIR)));
      }

      // One board card per pipeline run, and the run drawer's step rows
      // (docs/SDD-ui-cleanup.md §4.1). Same static-sibling reasoning.
      if (url.pathname === "/board-runs.js" && req.method === "GET") {
        return new Response(Bun.file(new URL("board-runs.js", PUBLIC_DIR)));
      }

      // A run's graph with live step statuses (docs/SDD-ui-cleanup.md
      // §4.3). Same static-sibling reasoning.
      if (url.pathname === "/board-run-canvas.js" && req.method === "GET") {
        return new Response(Bun.file(new URL("board-run-canvas.js", PUBLIC_DIR)));
      }

      // The run drawer's Quick read and Listen tabs for an AI news run
      // (docs/SDD-ai-news-podcast.md §3.5). Same static-sibling reasoning.
      if (url.pathname === "/board-news.js" && req.method === "GET") {
        return new Response(Bun.file(new URL("board-news.js", PUBLIC_DIR)));
      }

      // The Schedules panel, the schedule editor's picker and a card's
      // Start at (docs/SDD-schedules.md §3.7, §4). Same static-sibling
      // reasoning.
      if (url.pathname === "/board-schedules.js" && req.method === "GET") {
        return new Response(Bun.file(new URL("board-schedules.js", PUBLIC_DIR)));
      }

      // The Tickets page's helpers: ticket keys on cards and the page's
      // filters. Same static-sibling reasoning.
      if (url.pathname === "/board-work.js" && req.method === "GET") {
        return new Response(Bun.file(new URL("board-work.js", PUBLIC_DIR)));
      }

      if (url.pathname === "/agents" && req.method === "GET") {
        return json(registry.all());
      }

      // The merge-health scheduler's last-checked result (see
      // src/core/merge-health-scheduler.ts) — [] whenever the scheduler
      // isn't running (mergeHealthEnabled off, or no tick has resolved
      // yet) or nothing's actually dangling. Detection + visibility
      // only: resolving a reported entry is always a human (or a
      // separate, later integrator) action, never something this
      // endpoint or the scheduler behind it does on its own.
      if (url.pathname === "/merge-health" && req.method === "GET") {
        return json(mergeHealthScheduler?.getLast() ?? []);
      }

      // Who is acting, and the chain of what was done on whose authority
      // (docs/SDD-identity-and-permissions.md §5). Single-owner mode:
      // loopback-only and one principal, so `audit.read` is the owner's.
      // Owner tasks (docs/SDD-coordinator.md §3.4, §5): things only the
      // owner can do. Done runs the task's check, when it has one.
      if (ownerTasks && (url.pathname === "/owner-tasks" || url.pathname.startsWith("/owner-tasks/"))) {
        const seg = url.pathname.split("/").filter(Boolean);
        if (seg.length === 1 && req.method === "GET") {
          const status = url.searchParams.get("status");
          if (status !== null && !["open", "done", "dismissed"].includes(status)) return json({ error: "status must be open, done or dismissed" }, 400);
          return json(ownerTasks.list((status ?? undefined) as OwnerTaskStatus | undefined));
        }
        if (seg.length === 1 && req.method === "POST") {
          const body = await req.json().catch(() => undefined);
          const error = ownerTaskError(body);
          if (error) return json({ error }, 400);
          const created = await ownerTasks.create(body as NewOwnerTask);
          return created.ok ? json(created.task, 201) : json({ error: created.error }, 400);
        }
        const task = seg[1] ? ownerTasks.get(decodeURIComponent(seg[1])) : undefined;
        if (!task) return notFound();
        if (seg.length === 2 && req.method === "GET") return json(task);
        if (seg.length === 3 && (seg[2] === "done" || seg[2] === "dismiss") && req.method === "POST") {
          const r = seg[2] === "done" ? await ownerTasks.done(task.id, opts.ownerTaskRunner ?? runViaBun) : await ownerTasks.dismiss(task.id);
          return r.ok ? json(r.task) : json({ error: r.error, ...(r.task ? { task: r.task } : {}) }, r.status);
        }
        return notFound();
      }

      // Shadow for the whole instance (§4.13): everything record-only.
      // Owner only, confirmed; a policy change.
      if (url.pathname === "/admin/shadow" && dutyStore) {
        if (req.method === "GET") return json({ on: dutyStore.shadow() });
        if (req.method === "POST") {
          if (opts.authorization && !ownerOrPermitted(req)) return json({ error: "only the owner switches Shadow" }, 403);
          const body = ((await req.json().catch(() => ({}))) ?? {}) as { on?: unknown; confirm?: unknown };
          if (typeof body.on !== "boolean") return json({ error: "on must be true or false" }, 400);
          if (body.on === dutyStore.shadow()) return json({ on: body.on });
          if (body.confirm !== true) return json({ confirmRequired: true, message: `This turns Shadow ${body.on ? "on: the coordinator records what it would do and acts on nothing" : "off: the coordinator acts on what the gate allows"}. Send it again with "confirm": true.` }, 409);
          dutyStore.setShadow(body.on);
          return json({ on: body.on });
        }
        return json({ error: "use GET or POST" }, 405);
      }

      // Restart when idle (docs/SDD-coordinator.md §4.12, §5).
      // Flip a decision to its alternative (§5); the owner's call.
      if (decisions && /^\/decisions\/[^/]+\/flip$/.test(url.pathname) && req.method === "POST") {
        if (opts.authorization && !ownerOrPermitted(req)) return json({ error: "only the owner flips a decision" }, 403);
        const d = decisions.flip(decodeURIComponent(url.pathname.split("/")[2]!));
        return d ? json(d) : notFound();
      }

      // The event inbox (docs/SDD-coordinator.md §4.1). POST takes a
      // message from the owner; everything else arrives on its own.
      if (inbox && url.pathname === "/inbox") {
        if (req.method === "GET") return json(inbox.list({ ...(url.searchParams.get("workstream") ? { workstreamId: url.searchParams.get("workstream")! } : {}), unhandled: url.searchParams.get("unhandled") === "1", limit: Number(url.searchParams.get("limit") ?? 200) }));
        if (req.method === "POST") {
          const body = ((await req.json().catch(() => undefined)) ?? {}) as { text?: unknown; workstreamId?: unknown };
          if (typeof body.text !== "string" || !body.text.trim() || body.text.length > 4000) return json({ error: "text must be 1 to 4000 characters" }, 400);
          if (body.workstreamId !== undefined && (typeof body.workstreamId !== "string" || !workstreams?.get(body.workstreamId))) return json({ error: "no such workstream" }, 400);
          const id = `owner:${randomUUID()}`;
          dispatcher!.push({ id, source: "owner", kind: "owner.message", ...(body.workstreamId ? { workstreamId: body.workstreamId as string } : {}), payload: { text: body.text.trim() } });
          return json(inbox.get(id), 201);
        }
        return json({ error: "use GET or POST" }, 405);
      }

      // Workstreams (docs/SDD-coordinator.md §3.1, §5). A project's role
      // changes only through its own route, by the owner, confirmed.
      if (workstreams && (url.pathname === "/workstreams" || url.pathname.startsWith("/workstreams/"))) {
        const seg = url.pathname.split("/").filter(Boolean).map(decodeURIComponent);
        const projectIds = new Set((await projects.list()).map((p) => p.id));
        const exists = (id: string) => projectIds.has(id);
        // Projects' own coordinators aren't listed (docs/SDD-project-coordinator.md §3).
        if (seg.length === 1 && req.method === "GET") return json(workstreams.listShown());
        if (seg.length === 1 && req.method === "POST") {
          const check = workstreamCheck(await req.json().catch(() => undefined), exists);
          if (!check.ok) return json({ error: check.error }, 400);
          const made = workstreams.create(check.input as WorkstreamInput);
          return made.ok ? json(made.workstream, 201) : json({ error: made.error }, 409);
        }
        const ws = seg[1] ? workstreams.get(seg[1]) : undefined;
        if (!ws) return notFound();
        if (seg.length === 2 && req.method === "GET") return json(ws);
        if (seg.length === 3 && seg[2] === "gate-log" && req.method === "GET") return json(gateLog?.list(ws.id, Number(url.searchParams.get("limit") ?? 200)) ?? []);
        // The quiet-hours queue, and the one way to ask the executor to
        // act: every action goes through the gate (§4.3, §5).
        if (seg.length === 3 && seg[2] === "outbound" && req.method === "GET") return json(outbound?.list({ workstreamId: ws.id }) ?? []);
        // Duty switches (§4.13): who owns each duty while a team moves
        // over. Owner only, confirmed; a policy change.
        if (seg.length === 3 && seg[2] === "duties" && req.method === "GET") return json(dutyStore?.list(ws.id) ?? []);
        if (seg.length === 4 && seg[2] === "duties" && req.method === "POST" && dutyStore) {
          if (opts.authorization && !ownerOrPermitted(req)) return json({ error: "only the owner switches a duty" }, 403);
          const duty = seg[3] as Duty;
          if (!DUTIES.includes(duty)) return json({ error: `duty must be one of: ${DUTIES.join(", ")}` }, 400);
          const body = ((await req.json().catch(() => ({}))) ?? {}) as { owner?: unknown; confirm?: unknown };
          if (body.owner !== "external" && body.owner !== "wissel") return json({ error: 'owner must be "external" or "wissel"' }, 400);
          const from = dutyStore.list(ws.id).find((d) => d.duty === duty)!.owner;
          if (from === body.owner) return json(dutyStore.list(ws.id).find((d) => d.duty === duty));
          if (body.confirm !== true) return json({ confirmRequired: true, from, to: body.owner, message: `This hands the ${duty} duty of "${ws.name}" from ${from === "wissel" ? "Wissel" : "the external coordinator"} to ${body.owner === "wissel" ? "Wissel" : "the external coordinator"}. Send it again with "confirm": true to apply it.` }, 409);
          return json(dutyStore.set(ws.id, duty, body.owner));
        }
        if (seg.length === 3 && seg[2] === "shadow-report" && req.method === "GET") {
          return json(shadowReport(ws.id, gateLog?.list(ws.id, 1000) ?? [], inbox?.list({ workstreamId: ws.id, limit: 1000 }) ?? [], await board.list()));
        }
        // Import an existing coordinator's state (§7): nothing is created;
        // dryRun reports without changing anything. A policy change.
        if (seg.length === 3 && seg[2] === "import" && req.method === "POST") {
          if (opts.authorization && !ownerOrPermitted(req)) return json({ error: "only the owner imports" }, 403);
          const body = ((await req.json().catch(() => undefined)) ?? {}) as ImportBody;
          const dryRun = body.dryRun === true;
          const { items, invalid } = parseItems(body.items);
          const report: ImportReport = { dryRun, matched: [], unmatched: [], conflicts: [], invalid };
          Object.assign(
            report,
            await importItems(ws, items, dryRun, {
              cards: await board.list(),
              prUrlFor: async (card, n) => {
                if (!card.repo) return undefined;
                const remote = await runViaBun(["git", "remote", "get-url", "origin"], { cwd: card.repo }).catch(() => undefined);
                const slug = remote && remote.exitCode === 0 ? parseGithubRemote(remote.stdout) : undefined;
                return slug ? `https://github.com/${slug}/pull/${n}` : undefined;
              },
              setKey: async (card, key, workstreamId) => void (await board.updateFields(card.id, { key, workstreamId })),
              setRound: async (card, round) => void (board instanceof SqliteBoard ? board.db.run("UPDATE tasks SET round = ? WHERE id = ?", [round, card.id]) : undefined),
              setPr: async (card, pr) => void (await board.setPullRequest(card.id, pr)),
            }),
          );
          if (body.rules) {
            const { projectId, ...rules } = body.rules;
            const check = validateProjectSettings(rules);
            if (!ws.projects.some((p) => p.projectId === projectId)) report.rules = "not applied: rules.projectId is not in this workstream";
            else if (!check.ok) report.rules = `not applied: ${check.error}`;
            else {
              if (!dryRun) await projects.setSettings(projectId, check.patch);
              report.rules = `${dryRun ? "would apply" : "applied"} ${Object.keys(check.patch).join(", ")} to project ${projectId}`;
            }
          }
          if (body.channelCursor !== undefined) {
            if (typeof body.channelCursor !== "string" || !body.channelCursor.trim()) report.channelCursor = "not applied: channelCursor must be text";
            else {
              if (!dryRun) dutyStore?.setSetting(`channelCursor:${ws.id}`, body.channelCursor);
              report.channelCursor = `${dryRun ? "would start" : "reading starts"} after ${body.channelCursor}`;
            }
          }
          if (body.schedule) {
            const check = workstreamCheck(body.schedule, () => true, true);
            if (!check.ok) report.schedule = `not applied: ${check.error}`;
            else {
              if (!dryRun) workstreams.update(ws.id, check.input);
              report.schedule = `${dryRun ? "would set" : "set"} ${Object.keys(check.input).join(", ")}`;
            }
          }
          return json(report);
        }
        // The digest: preview it, or send it now (§4.11).
        if (seg.length === 3 && seg[2] === "digest" && req.method === "GET") return json({ text: await digestText(ws) });
        if (seg.length === 3 && seg[2] === "digest" && req.method === "POST") {
          const r = await sendDigest(ws);
          return r ? json(r) : json({ error: "this workstream has no chat or channel to send a digest to" }, 409);
        }
        // The channel outbox, and posting it now (§4.9).
        if (seg.length === 3 && seg[2] === "channel" && req.method === "GET") return json(channelOutbox?.list(ws.id) ?? []);
        // Reads the owner review doc now (§4.4): new comments start one
        // read-owner-comments decision.
        if (seg.length === 4 && seg[2] === "owner-comments" && seg[3] === "read" && req.method === "POST") {
          const r = await readOwnerCommentsFor(ws.id, true);
          return json(r, r.status === "failed" ? 409 : r.status === "started" ? 201 : 200);
        }
        if (seg.length === 4 && seg[2] === "channel" && seg[3] === "flush" && req.method === "POST" && channelOutbox) {
          const posted = await flushChannel(channelOutbox, channelAdapterFor, ws.id);
          return json({ posted, outbox: channelOutbox.list(ws.id) });
        }
        // Decisions (§4.4, §5): the log, and starting a decision card.
        if (seg.length === 3 && seg[2] === "decisions" && req.method === "GET") return json(decisions?.list(ws.id) ?? []);
        // The workstream's cards that haven't started (§4.14): what Hold
        // and Release act on.
        if (seg.length === 3 && seg[2] === "plans" && req.method === "GET") return json(plannedCards(await board.list(), ws.id, new Date()));
        if (seg.length === 4 && seg[2] === "decisions" && seg[3] === "start" && req.method === "POST") {
          const body = ((await req.json().catch(() => undefined)) ?? {}) as { kind?: unknown; projectId?: unknown; context?: unknown; subjectId?: unknown };
          if (typeof body.kind !== "string" || !(IMPLEMENTED_KINDS as readonly string[]).includes(body.kind)) return json({ error: `kind must be one of: ${IMPLEMENTED_KINDS.join(", ")}` }, 400);
          if (typeof body.context !== "string" || !body.context.trim() || body.context.length > 20_000) return json({ error: "context must be 1 to 20000 characters" }, 400);
          if (body.projectId !== undefined && !ws.projects.some((p) => p.projectId === body.projectId)) return json({ error: "projectId is not in this workstream" }, 400);
          if (body.subjectId !== undefined && (typeof body.subjectId !== "string" || !(await board.get(body.subjectId)))) return json({ error: "no such subject card" }, 400);
          const card = await startDecisionCard(body.kind as ImplementedKind, ws.id, body.projectId as string | undefined, body.context, body.subjectId as string | undefined);
          return json(card, 201);
        }
        if (seg.length === 3 && seg[2] === "actions" && req.method === "POST" && executor) {
          const body = ((await req.json().catch(() => undefined)) ?? {}) as { action?: Record<string, unknown> };
          const a = body.action;
          if (!a || typeof a.kind !== "string" || !([...ACTION_KINDS, "decision"] as string[]).includes(a.kind)) return json({ error: `action.kind must be one of: ${[...ACTION_KINDS, "decision"].join(", ")}` }, 400);
          if (a.projectId !== undefined && !ws.projects.some((p) => p.projectId === a.projectId)) return json({ error: "action.projectId is not in this workstream" }, 400);
          const result = await executor.execute({ ...(a as unknown as ExecutorAction), workstreamId: ws.id });
          return json(result, result.status === "done" || result.status === "recorded" ? 200 : result.status === "queued" || result.status === "asked" ? 202 : result.status === "denied" ? 403 : 409);
        }
        // The owner types to the coordinator session (§4.3 of
        // docs/SDD-coordinator-session.md): policy.edit on the workstream
        // (WRITE_ROUTES), sent as a turn marked as the owner's. A
        // workstream with no session in use is on decision cards, and
        // this doesn't start one.
        if (seg.length === 4 && seg[2] === "session" && seg[3] === "messages" && req.method === "POST") {
          if (!coordinatorSession) return notFound();
          const body = ((await req.json().catch(() => undefined)) ?? {}) as { text?: unknown };
          if (typeof body.text !== "string" || !body.text.trim() || body.text.length > 4000) return json({ error: "text must be 1 to 4000 characters" }, 400);
          if (!coordinatorSession.inUse(ws.id)) {
            const j = sessionHost?.judgment(ws.id);
            return json({ error: `this workstream runs on decision cards${j?.runsOn === "cards" ? `: ${j.reason}` : ""}` }, 409);
          }
          const sent = await coordinatorSession.sendOwnerMessage(ws.id, body.text.trim());
          return sent.ok ? json({ sent: true }, 202) : json({ error: sent.error }, 409);
        }
        // The session's row and transcript (§4.4 of
        // docs/SDD-coordinator-session.md), board.read like every read:
        // the row and the last TRANSCRIPT_PAGE entries, then SSE from a
        // seq so a reload or a second device catches up and follows.
        if (seg.length === 3 && seg[2] === "session" && req.method === "GET") {
          if (!sessionHost) return notFound();
          // `judgment`: which one runs now, and why cards when they do (§4.6).
          // `attach`: for the tmux host, the line that attaches a terminal
          // to it (docs/SDD-coordinator-tmux.md §4.5).
          const row = sessionHost.row(ws.id);
          const tmuxName = row.host === "tmux" && row.tmuxSession ? row.tmuxSession : coordinatorHostOf(ws) === "tmux" ? tmuxSessionName(ws.id) : undefined;
          return json({ row, entries: sessionTranscript?.last(ws.id, TRANSCRIPT_PAGE) ?? [], judgment: sessionHost.judgment(ws.id), ...(tmuxName ? { attach: attachCommand(tmuxName, sessionHost.tmux.tmux.socket) } : {}) });
        }
        if (seg.length === 4 && seg[2] === "session" && seg[3] === "stream" && req.method === "GET") {
          if (!sessionHost || !sessionTranscript) return notFound();
          const raw = url.searchParams.get("after") ?? req.headers.get("last-event-id");
          const after = raw === null ? sessionTranscript.lastSeq(ws.id) : Number(raw);
          if (!Number.isInteger(after) || after < 0) return json({ error: "after must be a seq: a whole number, 0 or more" }, 400);
          return sessionTranscriptStream(ws.id, after, sessionTranscript, sessionHost);
        }
        // The tmux session's hooks (docs/SDD-coordinator-tmux.md §4.2): the
        // settings file's curl posts claude's hook input here, with this
        // workstream's coordinator token and nothing else (WRITE_ROUTES,
        // `service`; checked again here so no other door lets one in). The
        // answer is the hook's output. PreToolUse for a tool outside the
        // session's own goes to the gate as a proposal and is denied in the
        // session with the verdict, so nothing waits at a permission prompt.
        if (seg.length === 4 && seg[2] === "session" && seg[3] === "hook" && req.method === "POST") {
          if (callerOf(req)?.coordinatorOf !== ws.id) return json({ error: "this route takes only this workstream's coordinator token" }, 403);
          if (!sessionHost) return notFound();
          const input = (await req.json().catch(() => undefined)) as SessionHookInput | undefined;
          if (!input || typeof input !== "object" || typeof input.hook_event_name !== "string") return json({ error: "send claude's hook input: an object with hook_event_name" }, 400);
          if (input.hook_event_name === "PreToolUse") {
            const tool = typeof input.tool_name === "string" ? input.tool_name.slice(0, 200) : "";
            if (!tool) return json({ error: "PreToolUse needs tool_name" }, 400);
            if (coordinatorToolAllowed(tool)) return json({});
            if (!executor) return json(preToolUseDeny(`${tool} is not one of the coordinator session's tools, and this board has no policy gate`));
            const r = await executor.execute({ kind: "session.tool", workstreamId: ws.id, tool: { name: tool, input: (JSON.stringify(input.tool_input ?? null) ?? "null").slice(0, 2000) } });
            const reason = `Wissel's policy gate answered ${r.record.verdict} (${r.record.rule}).${r.record.verdict === "deny" ? "" : " The session runs only Wissel's tools all the same."}`;
            console.log(`coordinator session ${ws.name}: ${tool} denied in the session: ${reason}`);
            return json(preToolUseDeny(reason));
          }
          const out = await sessionHost.hook(ws.id, input);
          return out.ok ? json(out.output) : json({ error: out.error }, 409);
        }
        // wissel_inbox (docs/SDD-coordinator-tmux.md §4.6): the session
        // takes the input waiting for it, fenced as a turn would carry it,
        // and marks it delivered. A write (it empties the queue), so this
        // workstream's coordinator token only (WRITE_ROUTES, `service`).
        if (seg.length === 4 && seg[2] === "session" && seg[3] === "inbox" && req.method === "POST") {
          if (callerOf(req)?.coordinatorOf !== ws.id) return json({ error: "this route takes only this workstream's coordinator token" }, 403);
          if (!sessionHost) return notFound();
          return json({ items: sessionHost.inbox(ws.id) });
        }
        // Start, stop and restart (§4.4): policy.edit on the workstream
        // (WRITE_ROUTES). Each answers with the row as it is after.
        if (seg.length === 4 && seg[2] === "session" && (seg[3] === "start" || seg[3] === "stop" || seg[3] === "restart") && req.method === "POST") {
          if (!sessionHost) return notFound();
          if (seg[3] === "stop") {
            // A project's coordinator stays stopped: Stop clears wanted, so
            // keep-alive leaves it (docs/SDD-project-coordinator.md §4.2).
            if (ws.coordinator?.wanted) workstreams.setWanted(ws.id, false);
            await sessionHost.stop(ws.id);
            return json({ row: sessionHost.row(ws.id) });
          }
          const r = seg[3] === "start" ? await sessionHost.start(ws.id) : await sessionHost.restart(ws.id);
          return r.ok ? json({ row: sessionHost.row(ws.id) }) : json({ error: r.error, row: sessionHost.row(ws.id) }, 409);
        }
        if (seg.length === 3 && seg[2] === "inbox" && req.method === "GET") {
          return json(inbox?.list({ workstreamId: ws.id, unhandled: url.searchParams.get("unhandled") === "1", limit: Number(url.searchParams.get("limit") ?? 200) }) ?? []);
        }
        if (seg.length === 2 && req.method === "PATCH") {
          const raw = ((await req.json().catch(() => undefined)) ?? {}) as Record<string, unknown>;
          const { confirm, ...body } = raw;
          const check = workstreamCheck(body, exists, true);
          if (!check.ok) return json({ error: check.error }, 400);
          // A change to what a project may do (role, decider, decideAlone,
          // mustAsk, never) takes the same confirm step as a role change.
          const changes = check.input.projects ? workstreamPolicyChanges(ws.projects, check.input.projects) : [];
          if (changes.length && confirm !== true) return json({ confirmRequired: true, message: `This changes what Wissel may do: ${changes.join("; ")}. Send the same PATCH with "confirm": true to apply it.` }, 409);
          const r = workstreams.update(ws.id, check.input);
          if (!r.ok) return json({ error: r.error }, r.status);
          // {coordinator: {mode}} (docs/SDD-coordinator-session.md §4.4,
          // §5): policy.edit, a policy revision like every PATCH here. Back
          // to cards stops a running session; to session starts nothing
          // until the window's Restart (or the start route).
          if (sessionHost && check.input.coordinator?.mode === "cards" && ws.coordinator?.mode === "session") await sessionHost.stop(ws.id);
          // {coordinator: {host}} (docs/SDD-coordinator-tmux.md §5): a
          // running session moves to the new host, resuming its conversation.
          else if (sessionHost && check.input.coordinator?.host !== undefined && coordinatorHostOf(r.workstream) !== coordinatorHostOf(ws) && sessionHost.isRunning(ws.id)) {
            const moved = await sessionHost.restart(ws.id);
            if (!moved.ok) return json({ ...r.workstream, sessionRestartError: moved.error });
          }
          return json(r.workstream);
        }
        if (seg.length === 2 && req.method === "DELETE") {
          const live = (await board.list()).filter((t) => t.workstreamId === ws.id && !t.archivedAt && t.status !== "done" && t.status !== "failed");
          if (live.length > 0) return json({ error: `${live.length} open card(s) belong to this workstream; finish or move them first` }, 409);
          workstreams.delete(ws.id);
          return new Response(null, { status: 204 });
        }
        if (seg.length === 5 && seg[2] === "projects" && seg[4] === "role" && req.method === "POST") {
          if (opts.authorization && !ownerOrPermitted(req)) return json({ error: "only the owner changes a role" }, 403);
          const body = ((await req.json().catch(() => ({}))) ?? {}) as { role?: unknown; confirm?: unknown };
          const r = workstreams.setRole(ws.id, seg[3]!, body.role, body.confirm);
          if (!r.ok) return json({ error: r.error }, r.status);
          if (!r.changed && r.from !== r.to) {
            // The confirm step: nothing changed yet, and nothing is
            // recorded as a policy change.
            return json({ confirmRequired: true, from: r.from, to: r.to, message: `This changes the role of project ${seg[3]} in "${ws.name}" from ${r.from} to ${r.to}. Send the same request with "confirm": true to apply it.` }, 409);
          }
          return json(r.workstream);
        }
        return notFound();
      }

      // A project's own coordinator (docs/SDD-project-coordinator.md §3,
      // §5): a workstream with projectHome, made on the first open. Open
      // and stop need policy.edit on the project (WRITE_ROUTES; the owner
      // when sign-in is off), the read board.read. The chat, terminal and
      // settings use the workstream's own /workstreams/:id routes.
      if (workstreams && sessionHost && url.pathname.startsWith("/projects/")) {
        const seg = url.pathname.split("/").filter(Boolean).map(decodeURIComponent);
        if (seg.length >= 3 && seg.length <= 4 && seg[2] === "coordinator") {
          const project = (await projects.list()).find((p) => p.id === seg[1]);
          if (!project) return notFound();
          if (seg.length === 3 && req.method === "GET") {
            const ws = workstreams.projectHomeOf(project.id);
            return json(ws ? { workstreamId: ws.id, row: sessionHost.row(ws.id), keepAlive: sessionHost.keepAliveOf(ws.id) } : {});
          }
          if (seg.length === 4 && seg[3] === "open" && req.method === "POST") {
            const { workstream, carriedFrom } = workstreams.ensureProjectHome(project);
            // Migration (§4.7): the project's one single-project workstream
            // gave this coordinator its policy, and the coordinator takes
            // over, so that workstream's session is stopped. The workstream
            // stays as it is, in the Workstreams list; nothing is deleted.
            if (carriedFrom) {
              if (workstreams.get(carriedFrom)?.coordinator?.wanted) workstreams.setWanted(carriedFrom, false);
              if (sessionHost.row(carriedFrom).state !== "stopped") await sessionHost.stop(carriedFrom);
            }
            workstreams.setWanted(workstream.id, true);
            // keepUp (§4.2) starts it unless it is up or starting, so a
            // second open starts nothing more, and waits out a crash
            // backoff. A refusal (sign-in off, untrusted, no harness, the
            // cap) still opens the pane: keepAlive says why.
            const started = await sessionHost.keepUp(workstream.id);
            return json({ workstreamId: workstream.id, row: sessionHost.row(workstream.id), keepAlive: sessionHost.keepAliveOf(workstream.id), ...(started.ok ? {} : { startError: started.error }) });
          }
          if (seg.length === 4 && seg[3] === "stop" && req.method === "POST") {
            const ws = workstreams.projectHomeOf(project.id);
            if (!ws) return json({});
            // wanted first, so the tick doesn't start it again meanwhile.
            workstreams.setWanted(ws.id, false);
            await sessionHost.stop(ws.id);
            return json({ workstreamId: ws.id, row: sessionHost.row(ws.id), keepAlive: sessionHost.keepAliveOf(ws.id) });
          }
          return json({ error: "use GET /projects/:id/coordinator, or POST .../open or .../stop" }, 405);
        }
      }

      // The PR watcher (docs/SDD-coordinator.md §4.7): every watched
      // card's PR as last seen; POST looks again now (and merges again
      // any auto-merge whose conflict integrator has finished).
      if (url.pathname === "/admin/pr-watch") {
        if (req.method === "POST") {
          await prWatcher.tick();
          await conflictResume.tick();
        }
        if (req.method !== "GET" && req.method !== "POST") return json({ error: "use GET or POST" }, 405);
        const cards = (await board.list()).filter((c) => c.pr);
        return json(cards.map((c) => ({ taskId: c.id, title: c.title, ...(c.key ? { key: c.key } : {}), pr: c.pr })));
      }

      // Instance settings (docs/SDD-settings-tab.md §4.4, §4.6): every
      // setting and the start-up-only list; a change or a reset takes a
      // confirm step, and the confirmed call is a policy revision (the
      // front door bumps it, POLICY_ACTION_KINDS).
      // Setup checks (docs/SDD-first-users.md §3.2): a fresh pass on every
      // call (Setup > Checks' Run again), which also raises or clears the
      // "can't run any card" owner task. board.read, like every read.
      if (url.pathname === "/setup/checks" && req.method === "GET") {
        // The sandbox line reports the verdict write-tier Bash runs under
        // (probed at start-up), not a fresh probe: installing socat shows
        // OK only after the restart that puts it to use.
        setupProbes ??= realSetupProbes({ root: REPO_ROOT, harnessesPath });
        if (opts.writeSandbox) setupProbes = { ...setupProbes, sandbox: async () => writeSandbox };
        const checks = await runSetupChecks(setupProbes);
        if (ownerTasks) await syncSetupOwnerTask(ownerTasks, checks).catch((e) => console.error((e as Error).message));
        return json(checks);
      }

      if (url.pathname === "/settings" && req.method === "GET") {
        if (!instanceSettings) return json({ error: "settings need the board database" }, 503);
        return json({ settings: instanceSettings.describe(), startupOnly });
      }
      if (parts[0] === "settings" && parts.length === 2 && (req.method === "POST" || req.method === "DELETE")) {
        if (opts.authorization && !ownerOrPermitted(req)) return json({ error: "this needs host.admin" }, 403);
        if (!instanceSettings) return json({ error: "settings need the board database" }, 503);
        const key = decodeURIComponent(parts[1]!);
        // Only a registry key: a start-up-only name (§2.2) is never
        // read or written here.
        if (!isSettingKey(key)) return json({ error: `no setting called ${key}` }, 404);
        const def = settingDef(key);
        if (instanceSettings.source(key) === "env") return json({ error: envLockedError(def.env) }, 409);
        const body = ((await req.json().catch(() => ({}))) ?? {}) as { value?: unknown; confirm?: unknown };
        const from = instanceSettings.get(key);
        let to: unknown;
        if (req.method === "POST") {
          if (!("value" in body)) return json({ error: "send {value}" }, 400);
          const checked = def.validate(body.value);
          if (!checked.ok) return json({ error: `${def.label}: ${checked.error}` }, 400);
          to = checked.value;
        } else {
          to = def.default;
        }
        if (body.confirm !== true) {
          const what = req.method === "POST" ? "changes" : "resets to its default";
          return json(
            {
              confirmRequired: true,
              key,
              from,
              to,
              applies: def.applies,
              message: `This ${what} "${def.label}" from ${settingText(from)} to ${settingText(to)}. It applies ${APPLIES_TEXT[def.applies]}. Send the same request with "confirm": true to apply it.`,
            },
            409,
          );
        }
        const by = opts.authorization?.principalFor(req) ?? OWNER_PRINCIPAL_ID;
        const r = req.method === "POST" ? instanceSettings.set(key, to, by) : instanceSettings.reset(key);
        if (!r.ok) return json({ error: r.error }, r.status);
        return json({ setting: instanceSettings.describe().find((s) => s.key === key), changed: r.changed });
      }

      // The host guard's last reading (docs/SDD-coordinator.md §4.12).
      if (url.pathname === "/admin/host-guard" && req.method === "GET") {
        // A test's own guard is always on; the app's follows its setting.
        const enabled = hostGuard !== undefined && (opts.hostGuard !== undefined || hostGuardOn(timerSetting));
        return json({ enabled, holding: hostGuard?.holding() ?? null });
      }

      if (url.pathname === "/admin/restart-when-idle") {
        if (req.method === "GET") return json(await restart.state());
        if (req.method === "POST") {
          const r = await restart.request();
          return r.ok ? json(r.state, 202) : json({ error: r.error }, 409);
        }
        if (req.method === "DELETE") return json(await restart.cancel());
        return json({ error: "use GET, POST or DELETE" }, 405);
      }

      // Approvals (identity card 9): the caller's open ones, and confirm or
      // cancel, only by the principal each was issued to.
      if (approvals && url.pathname === "/approvals" && req.method === "GET") return json(approvals.openFor(opts.authorization?.principalFor(req) ?? OWNER_PRINCIPAL_ID));
      if (approvals && parts[0] === "approvals" && parts.length === 3 && (parts[2] === "confirm" || parts[2] === "cancel") && req.method === "POST") {
        const by = opts.authorization?.principalFor(req) ?? OWNER_PRINCIPAL_ID;
        const id = decodeURIComponent(parts[1]!);
        if (parts[2] === "cancel") {
          const r = approvals.cancel(id, by);
          return r.ok ? json(r.approval) : json({ error: APPROVAL_REFUSAL_TEXT[r.reason] }, refusalStatus(r.reason));
        }
        const a = approvals.get(id);
        if (!a) return json({ error: APPROVAL_REFUSAL_TEXT["not-found"] }, 404);
        if (a.actionKind !== "pr.arm") return json({ error: `no action for approvals of kind ${a.actionKind}` }, 409);
        const m = /^card:([^#]+)#(\d+)$/.exec(a.targetRef);
        const task = m ? await board.get(m[1]!) : undefined;
        if (!task?.pr || !task.repo || task.pr.number !== Number(m![2])) return json({ error: "the card or its PR is gone" }, 409);
        // What it covers now: the PR's current head, if it is still the
        // reviewed one; anything else is a moved head.
        const reviewed = task.pr.reviewedHead ?? task.pr.head;
        const current = task.pr.watch?.checks.headSha === reviewed ? reviewed : `moved:${task.pr.watch?.checks.headSha ?? "unknown"}`;
        const r = approvals.confirm(id, by, current);
        if (!r.ok) return json({ error: r.reason === "changed" ? `the PR's head moved since it was reviewed (${reviewed.slice(0, 12)}), so this approval no longer applies` : APPROVAL_REFUSAL_TEXT[r.reason] }, refusalStatus(r.reason));
        const host = mergeContext.codeHost ?? ghCodeHost(mergeContext.runner);
        if (!host.arm) return json({ error: "this code host can't arm auto-merge" }, 409);
        const armed = await host.arm(task.repo, task.pr.number, a.contentHash);
        return armed.ok ? json({ approval: r.approval, armed: true }) : json({ error: armed.error, approval: r.approval }, 502);
      }

      if (opts.authorization && url.pathname === "/me" && req.method === "GET") {
        const p = opts.authorization.log.principal(opts.authorization.principalFor(req));
        const tokenName = callerOf(req)?.tokenName;
        return p ? json({ principal: p, grants: [{ permission: "*", scope: "instance" }], ...(tokenName ? { token: tokenName } : {}) }) : notFound();
      }
      if (opts.authorization?.policy && url.pathname === "/policy" && req.method === "GET") {
        return json({ revision: opts.authorization.policy.current(), history: opts.authorization.policy.history() });
      }
      if (opts.authorization && url.pathname === "/audit" && req.method === "GET") {
        const q = url.searchParams;
        const limit = q.get("limit") ? Number(q.get("limit")) : undefined;
        return json(
          opts.authorization.log.list({
            ...(limit && Number.isFinite(limit) ? { limit } : {}),
            ...(q.get("principal") ? { principalId: q.get("principal")! } : {}),
            ...(q.get("task") ? { taskId: q.get("task")! } : {}),
            ...(q.get("kind") ? { kind: q.get("kind")! } : {}),
            ...(["allowed", "denied", "failed", "queued"].includes(q.get("outcome") ?? "") ? { outcome: q.get("outcome") as "allowed" | "denied" | "failed" | "queued" } : {}),
          }),
        );
      }

      if (url.pathname === "/harnesses" && req.method === "GET") {
        // A cache-miss for a given harness id is not an error — it just
        // hasn't been refreshed yet (e.g. WISSEL_MODEL_REFRESH never
        // ran) — reported as [], same "empty, not broken" contract the
        // model-setting endpoint below relies on to decide whether it
        // has anything to validate against.
        const cache = await readModelsCache(modelsCachePath);
        return json(
          harnesses.all().map((h) => ({
            ...h,
            activeCount: harnesses.activeCount(h.id),
            availableModels: cache[h.id]?.models ?? [],
          })),
        );
      }

      // The board's account line: every enabled harness, its live load,
      // and the model each running task on it uses (see
      // src/core/account-status.ts). Pipeline definitions are only read
      // when a running step card needs one to name its agent.
      if (url.pathname === "/status/accounts" && req.method === "GET") {
        const running = await board.list({ status: "running" });
        const needsPipelines = running.some((t) => !t.routedTo && t.pipelineId);
        return json(
          buildAccountStatus({
            harnesses: harnesses.all(),
            tasks: running,
            agents: registry,
            activeCount: (id) => harnesses.activeCount(id),
            pipelines: needsPipelines ? await pipelines.list() : [],
          }),
        );
      }

      // Current curated memory — curation (gatherSessionLessons,
      // writeMemoryLessons) always runs regardless of injection; whether
      // it's actually folded into an agent's prompt is reported here as
      // `injected`, which mirrors createApp's own `injectMemory` flag
      // (see docs/SDD-memory-injection-toggle.md §3.4, off by default).
      // `content: undefined` (never an error) means curation hasn't
      // produced a file yet — the board UI's Memory tab shows that as an
      // empty state, not a fetch failure.
      // Lesson scopes and promotions (docs/SDD-coordinator.md §4.15): the
      // curated lessons with their scope, and the owner's proposals. A
      // card rule is applied only on approval.
      if (lessonDecisions && (url.pathname === "/lessons" || url.pathname.startsWith("/lessons/"))) {
        const lessons = parseLessons((await readMemoryLessons(opts.memoryPath ?? DEFAULT_MEMORY_PATH)) ?? "");
        const seg = url.pathname.split("/").filter(Boolean);
        if (seg.length === 1 && req.method === "GET") return json(lessons);
        if (seg.length === 2 && seg[1] === "proposals" && req.method === "GET") return json(proposals(lessons, lessonDecisions));
        if (seg.length === 3 && (seg[2] === "approve" || seg[2] === "reject") && req.method === "POST") {
          if (opts.authorization && !ownerOrPermitted(req)) return json({ error: "only the owner decides a lesson" }, 403);
          const p = proposals(lessons, lessonDecisions).find((x) => x.key === seg[1]);
          if (!p) return notFound();
          if (seg[2] === "reject") {
            lessonDecisions.decide(p.key, "rejected");
            return json({ ...p, status: "rejected" });
          }
          if (p.kind === "card-rule") {
            const body = ((await req.json().catch(() => ({}))) ?? {}) as { projectId?: unknown };
            const project = typeof body.projectId === "string" ? (await projects.list()).find((x) => x.id === body.projectId) : undefined;
            if (!project) return json({ error: "approving a card rule needs projectId, the project it becomes a rule of" }, 400);
            const current = project.cardRules?.trim();
            const next = current ? `${current}\n${ruleText(p)}` : ruleText(p);
            const check = validateProjectSettings({ cardRules: next });
            if (!check.ok) return json({ error: check.error }, 400);
            await projects.setSettings(project.id, check.patch);
            lessonDecisions.decide(p.key, "approved", project.id);
            return json({ ...p, status: "approved", projectId: project.id });
          }
          // A Wissel problem: an owner task to file it, never a prompt line.
          const made = ownerTasks ? await ownerTasks.create({ title: `File a Wissel issue: ${p.title}`, why: `The memory curator found a problem with Wissel's own environment: ${p.body.slice(0, 3000)}`, steps: ["File it as a Wissel issue", "Press Done"] }) : undefined;
          lessonDecisions.decide(p.key, "approved");
          return json({ ...p, status: "approved", ...(made?.ok ? { ownerTaskId: made.task.id } : {}) });
        }
        return notFound();
      }

      if (url.pathname === "/memory" && req.method === "GET") {
        const content = await readMemoryLessons(opts.memoryPath ?? DEFAULT_MEMORY_PATH);
        return json({ content, path: opts.memoryPath ?? DEFAULT_MEMORY_PATH, injected: injectMemory() });
      }

      // Every past curation run, most recent first, each carrying the
      // exact content it wrote at the time — durable history the current
      // file alone can't show, since every run wholesale-replaces it
      // (see getMemoryCurationHistory's own doc comment).
      if (url.pathname === "/memory/history" && req.method === "GET") {
        if (!telemetry) return json([]);
        const events = await getMemoryCurationHistory(telemetry.filePath);
        const runs = await Promise.all(
          events.map(async (e) => {
            const result = await board.getResult(e.taskId);
            return { taskId: e.taskId, at: e.at, actualCost: e.actualCost, harnessId: e.harnessId, summary: result?.summary };
          }),
        );
        return json(runs);
      }

      if (parts[0] === "harnesses" && parts.length === 3) {
        const harness = harnesses.get(parts[1]!);
        if (!harness) return notFound();

        // A human's own decision always wins, but an enable is only
        // ever granted for real — re-runs the exact same tool-specific
        // auth check validateHarness does at startup (see
        // checkHarnessAuth) before flipping enabled: true, and refuses
        // with a clear reason instead of a harness that would just fail
        // the moment a task actually tries to use it. See
        // docs/SDD-harness-enable-disable.md §6.
        // The body is enableHarness (src/services/board-actions.ts), which
        // Ask's set_harness_enabled calls too.
        if (parts[2] === "enable" && req.method === "POST") {
          return outcome(await enableHarness(harnessControl, harness));
        }

        if (parts[2] === "disable" && req.method === "POST") {
          return outcome(await disableHarness(harnessControl, harness));
        }

        // Sets/clears this harness's default model (Harness.model, see
        // the precedence order documented beside CostProfile in
        // types.ts). `model: null`/omitted clears the override back to
        // the agent default. Refuses (400) a `model` that isn't in this
        // harness's own cached `availableModels` — same "refuse, don't
        // silently accept" discipline `/enable`'s 409 already applies,
        // but only when the cache actually has an opinion: an empty
        // `availableModels` (never refreshed yet) means there's nothing
        // to validate against, so any string is accepted rather than
        // rejecting everything until a refresh has run once.
        if (parts[2] === "model" && req.method === "POST") {
          const { model } = (await req.json()) as { model?: string | null };
          return outcome(await setHarnessDefaultModel(harnessControl, harness, model ?? undefined));
        }
      }

      // MCP servers — the external tool surface an agent can reach once
      // it's running (Slack, a database, a ticketing system), orthogonal
      // to harnesses above (which account runs the CLI process). See
      // docs/SDD-mcp-orchestration.md §3.1/§6.
      if (url.pathname === "/mcp-servers" && req.method === "GET") {
        return json(mcpServers.all().map((s) => ({ ...s, activeCount: mcpServers.activeCount(s.id) })));
      }

      // Registers a brand-new MCP server live, through the board's "Add
      // MCP server" form — mirrors POST /projects/local's own
      // validate-then-persist shape (docs/SDD-mcp-server-registration.md
      // §3.1), not harnesses' hand-edit-the-YAML-and-restart precedent.
      // A malformed body or an unreachable transport both refuse to
      // persist anything (§3.2/§3.3); a duplicate id 400s rather than
      // silently overwriting (§3.4).
      if (url.pathname === "/mcp-servers" && req.method === "POST") {
        const body = await req.json();
        const parsed = parseMcpServerCreateInput(body);
        if ("error" in parsed) return json({ error: parsed.error }, 400);

        if (mcpServers.get(parsed.server.id)) {
          return json({ error: `mcp server id "${parsed.server.id}" is already registered` }, 400);
        }

        const { reachable, reason } = await checkMcpServerReachable(parsed.server, mcpServerReachabilityOpts);
        if (!reachable) {
          return json({ error: reason ?? "not reachable" }, 400);
        }

        await addMcpServer(mcpServersPath, parsed.server);
        return json(mcpServers.add(parsed.server), 201);
      }

      if (parts[0] === "mcp-servers" && parts.length === 3) {
        const server = mcpServers.get(parts[1]!);
        if (!server) return notFound();

        // Same "a human's enable is only ever granted for real"
        // discipline `/harnesses/:id/enable` already holds — re-runs the
        // reachability check before flipping enabled: true, refusing
        // with a clear reason instead of a server that would just fail
        // the moment a task actually tries to call it.
        if (parts[2] === "enable" && req.method === "POST") {
          return outcome(await enableMcpServer(mcpControl, server));
        }

        if (parts[2] === "disable" && req.method === "POST") {
          return outcome(await disableMcpServer(mcpControl, server));
        }
      }

      // Per-tool trust-tier edit (board's Manage MCP Servers panel) —
      // the one piece of McpServer.tools[].trust not covered by
      // enable/disable above. 404s on an unknown server OR an unknown
      // tool name on that server, same "both halves must resolve for
      // real" discipline /enable's reachability re-check holds; 400s on
      // a body that isn't one of the two real trust values rather than
      // silently persisting garbage.
      if (parts[0] === "mcp-servers" && parts.length === 5 && parts[2] === "tools" && parts[4] === "trust" && req.method === "POST") {
        const server = mcpServers.get(parts[1]!);
        if (!server) return notFound();
        const toolName = parts[3]!;
        if (!server.tools.some((t) => t.name === toolName)) return notFound();

        const { trust } = (await req.json()) as { trust?: string };
        return outcome(await setMcpToolTrust(mcpControl, server, toolName, trust));
      }

      if (url.pathname === "/events" && req.method === "GET") {
        return sseStream(board, concierge.events);
      }

      // Ask wissel (docs/SDD-wissel-app.md §3.4): stores Milton's message,
      // runs the concierge, executes the actions that pass validation and
      // answers with both messages. Takes as long as the model does; a
      // named `ask` event on /events says "thinking" meanwhile.
      if (url.pathname === "/ask" && req.method === "POST") {
        // Bun drops a request with no response after 10 s (its default
        // idleTimeout); a model answer takes longer than that.
        server?.timeout(req, 0);
        const body = (await req.json().catch(() => null)) as { conversationId?: unknown; text?: unknown } | null;
        if (!body || typeof body !== "object") return json({ error: "body must be JSON: {conversationId?, text}" }, 400);
        try {
          return json(await concierge.ask(body, opts.authorization?.principalFor(req)));
        } catch (e) {
          if (e instanceof AskError) return json({ error: e.message }, e.status);
          throw e;
        }
      }

      // A Confirm, Undo or Cancel tap on a pending Ask action
      // (docs/SDD-wissel-app.md §3.7). Body {conversationId}; 404 for an
      // unknown id, 409 for expired, used or another chat's. Confirm can
      // take as long as a merge does.
      if (parts[0] === "ask" && parts[1] === "actions" && parts.length === 4 && req.method === "POST" && (parts[3] === "confirm" || parts[3] === "cancel")) {
        server?.timeout(req, 0);
        const body = (await req.json().catch(() => null)) as { conversationId?: unknown } | null;
        if (!body || typeof body !== "object") return json({ error: "body must be JSON: {conversationId}" }, 400);
        try {
          return json(parts[3] === "confirm" ? await concierge.confirm(parts[2]!, body, opts.authorization?.principalFor(req)) : await concierge.cancel(parts[2]!, body));
        } catch (e) {
          if (e instanceof AskError) return json({ error: e.message }, e.status);
          throw e;
        }
      }

      // A voice note becomes text for the Ask box (docs/SDD-wissel-app.md
      // §3.5): multipart with the audio in `file`, at most 10 MB and 5
      // minutes, transcribed by the local speaches. Answers {text}; the
      // app puts it in the box for Milton to check before sending.
      if (url.pathname === "/voice" && req.method === "POST") {
        server?.timeout(req, 0);
        try {
          const t = await transcribeVoiceRequest(req, stt);
          console.log(`voice: ${t.durationSeconds !== undefined ? `${Math.round(t.durationSeconds)} s note` : "note"} -> ${t.text.length} chars in ${t.transcribeSeconds}s (${t.model})`);
          return json({ text: t.text, ...(t.durationSeconds !== undefined ? { durationSeconds: t.durationSeconds } : {}), ...(t.language ? { language: t.language } : {}) });
        } catch (e) {
          if (e instanceof SttError) {
            console.warn(`voice: ${e.status} ${e.message}`);
            return json({ error: e.message }, e.status);
          }
          throw e;
        }
      }

      // A concierge reply read out by Kokoro (docs/SDD-wissel-app.md
      // §3.5). POST makes the MP3 (or finds it cached) and answers
      // {audioUrl}; GET/HEAD serve it, with Range, to the mini-player.
      if (parts[0] === "ask" && parts.length === 3 && parts[2] === "audio") {
        if (req.method === "POST") {
          server?.timeout(req, 0);
          try {
            return json(await replyAudio.ensure(parts[1]!));
          } catch (e) {
            if (e instanceof ReplyAudioError) return json({ error: e.message }, e.status);
            throw e;
          }
        }
        if (req.method === "GET" || req.method === "HEAD") return await replyAudio.response(parts[1]!, req);
      }

      // Ask's chats, most recently active first, and one chat's messages.
      if (url.pathname === "/conversations" && req.method === "GET") {
        return json(concierge.list());
      }
      if (parts[0] === "conversations" && parts.length === 2 && req.method === "GET") {
        const found = concierge.get(parts[1]!);
        return found ? json(found) : notFound();
      }

      // The app's feed (docs/SDD-wissel-app.md §3.2): landed cards, cards
      // that need you, podcasts, their checks and daily spend, newest
      // first. `limit` 1 to 200 (default 50); `before` is an ISO time or
      // a previous page's `next`. Read-only.
      if (url.pathname === "/feed" && req.method === "GET") {
        const rawLimit = url.searchParams.get("limit");
        const limit = rawLimit === null ? 50 : Number(rawLimit);
        if (!Number.isInteger(limit) || limit < 1 || limit > 200) return json({ error: "limit must be a whole number from 1 to 200" }, 400);
        const rawBefore = url.searchParams.get("before");
        const before = rawBefore ? parseCursor(rawBefore) : undefined;
        if (before === null) return json({ error: "before must be an ISO time or a page's next value" }, 400);
        return json(await feed.read({ now: Date.now(), limit, before }));
      }

      // The app's Listen tab and mini-player (docs/SDD-wissel-app.md
      // §3.3): every podcast pipeline's runs with audio, newest first,
      // at most `limit` per pipeline (1 to 50, default 10), each with the
      // data its Quick read is shaped from. Read-only.
      if (url.pathname === "/podcasts" && req.method === "GET") {
        const rawLimit = url.searchParams.get("limit");
        const limit = rawLimit === null ? 10 : Number(rawLimit);
        if (!Number.isInteger(limit) || limit < 1 || limit > 50) return json({ error: "limit must be a whole number from 1 to 50" }, 400);
        return json(await feed.podcasts(limit));
      }

      // The app's You tab (docs/SDD-wissel-app.md §3.6): Wissel Wrapped
      // for `period` (`last N days` or `since YYYY-MM-DD`, else the last
      // 7 days), built on the retrospective's digest (wrapped.ts). Reads
      // git through the read-only CommandRunner only.
      if (url.pathname === "/wrapped" && req.method === "GET") {
        const period = url.searchParams.get("period") ?? WRAPPED_DEFAULT_PERIOD;
        if (period.length > WRAPPED_PERIOD_MAX_CHARS) return json({ error: `period must be at most ${WRAPPED_PERIOD_MAX_CHARS} characters` }, 400);
        const deps = { board: board as Board, pipelines, telemetryPath: telemetry?.filePath, runner: commandRunner, agentModel: (id: string) => registry.get(id)?.costProfile.model };
        return json(await buildWrapped(deps, period, new Date()));
      }

      if (url.pathname === "/route/preview" && req.method === "POST") {
        const body = (await req.json()) as { labels?: string[]; parentTaskId?: string };
        const labels = Array.isArray(body.labels) ? body.labels : [];
        const allowIds = await resolveHandoffAllowlist(board as Board, registry, body.parentTaskId);
        const decision = await router.route({ id: "preview", title: "", body: "", labels, repo: "", status: "inbox" }, allowIds);
        return json(decision);
      }

      // The pipeline-editor bundle (pipeline-editor/, its own Vite build —
      // see docs/SDD-pipelines.md §3.2, mounted in the board shell since
      // docs/SDD-ui-cleanup.md §4.2) — checked before the `/pipelines`
      // API block below so a request for `/pipelines/edit` (or the old
      // `/pipelines/edit/<id>` page URL, now a redirect) is never
      // mistaken for `GET /pipelines/:id` treating "edit" as a pipeline id.
      if (url.pathname === "/pipelines/edit" || url.pathname.startsWith("/pipelines/edit/")) {
        if (req.method !== "GET") return notFound();
        return servePipelineEditorAsset(url.pathname, pipelineEditorDist);
      }

      // Schedules (docs/SDD-schedules.md §3.5). The bodies are in
      // board-actions.ts, shared with Ask. /schedules/preview is matched
      // before /schedules/:id.
      if (parts[0] === "schedules") {
        if (parts.length === 1 && req.method === "GET") return json(await listSchedules(scheduleControl));
        if (parts.length === 1 && req.method === "POST") return outcome(await createSchedule(scheduleControl, await req.json().catch(() => undefined)), 201);
        if (parts.length === 2 && parts[1] === "preview" && req.method === "GET") {
          const now = scheduleControl.now?.() ?? new Date();
          return json(previewSchedule(url.searchParams.get("cron") ?? undefined, url.searchParams.get("timezone") ?? undefined, now));
        }
        if (parts.length === 2 && req.method === "GET") return outcome(await getSchedule(scheduleControl, parts[1]!));
        if (parts.length === 2 && req.method === "PATCH") return outcome(await updateSchedule(scheduleControl, parts[1]!, await req.json().catch(() => undefined)));
        if (parts.length === 2 && req.method === "DELETE") {
          const deleted = await deleteSchedule(scheduleControl, parts[1]!);
          return deleted.ok ? new Response(null, { status: 204 }) : outcome(deleted);
        }
        if (parts.length === 3 && parts[2] === "run-now" && req.method === "POST") return outcome(await runScheduleNow(scheduleControl, parts[1]!));
      }

      if (parts[0] === "pipelines") {
        if (parts.length === 1 && req.method === "GET") {
          return json(await pipelines.list());
        }

        if (parts.length === 1 && req.method === "POST") {
          const body = (await req.json()) as { name?: string; description?: string; graph?: PipelineGraph };
          if (!body.name || !body.graph) return json({ error: "name and graph are required" }, 400);
          const created = await pipelines.create({ name: body.name, description: body.description ?? "", graph: body.graph });
          return json(created, 201);
        }

        if (parts.length === 2 && req.method === "GET") {
          const pipeline = await pipelines.get(parts[1]!);
          return pipeline ? json(pipeline) : notFound();
        }

        if (parts.length === 2 && req.method === "PUT") {
          const existing = await pipelines.get(parts[1]!);
          if (!existing) return notFound();
          const body = (await req.json()) as { name?: string; description?: string; graph?: PipelineGraph };
          if (!body.name || !body.graph) return json({ error: "name and graph are required" }, 400);
          const updated = await pipelines.update(parts[1]!, { name: body.name, description: body.description ?? "", graph: body.graph });
          return json(updated);
        }

        if (parts.length === 2 && req.method === "DELETE") {
          const existing = await pipelines.get(parts[1]!);
          if (!existing) return notFound();
          await pipelines.delete(parts[1]!);
          return new Response(null, { status: 204 });
        }

        // Runs a pipeline right now — creates the root task and drives
        // every step (recursively, via pipeline-runner.ts) to
        // settlement before responding, unlike POST /tasks/:id/run
        // (which returns immediately and lets the caller watch SSE
        // events). A pipeline run in this phase has no "dispatched,
        // check back later" state — see docs/SDD-pipelines.md §5.
        if (parts.length === 3 && parts[2] === "run" && req.method === "POST") {
          const pipeline = await pipelines.get(parts[1]!);
          if (!pipeline) return notFound();
          const body = (await req.json()) as { repo?: unknown; input?: unknown };
          if ((body.repo !== undefined && typeof body.repo !== "string") || (body.input !== undefined && typeof body.input !== "string")) {
            return json({ error: "repo and input must be strings" }, 400);
          }
          // A pipeline whose steps are all readonly with no write/bash
          // access runs with no repo (scratch workspace per step) and an
          // optional input, e.g. "AI news podcast"
          // (docs/SDD-ai-news-podcast.md §3.3/§3.4). Anything else still
          // needs both (requireInput), and fails before a root card exists.
          let root: TaskCard;
          try {
            root = await runPipelineNow(pipelineRunDeps, pipeline.id, body.repo || undefined, body.input, { requireInput: true });
          } catch (e) {
            if (e instanceof PipelineRepoRequiredError) return json({ error: e.message }, 400);
            if (e instanceof PipelineNotFoundError) return notFound();
            if (e instanceof PipelineHeldError) return json({ error: e.message }, 409);
            throw e;
          }
          return json(root, 201);
        }

        // Every root task with this pipelineId, most recent first —
        // mirrors GET /memory/history's own shape. Filters to root tasks
        // specifically (no parentTaskId) so a run's own step cards don't
        // show up as if each were a separate run.
        if (parts.length === 3 && parts[2] === "runs" && req.method === "GET") {
          const pipeline = await pipelines.get(parts[1]!);
          if (!pipeline) return notFound();
          const tasks = await board.list();
          const runs = tasks.filter((t) => t.pipelineId === parts[1] && t.parentTaskId === undefined).reverse();
          return json(runs);
        }
      }

      // One run's steps with agent, harness, model, status, duration and
      // cost, for the board's run drawer (docs/SDD-ui-cleanup.md §4.1).
      // Read-only. 404 for anything that isn't a run root, including a
      // step card's own id.
      if (parts[0] === "pipeline-runs" && parts.length === 2 && req.method === "GET") {
        const summary = await buildPipelineRunSummary(
          {
            board: board as Board,
            pipelines,
            registry,
            harnesses,
            readOutput: (taskId) => getTaskOutput(taskId, opts.taskOutputDir),
            audioBytes: (runId) => pipelineAudioBytes(audioDir, runId),
          },
          parts[1]!,
        );
        return summary ? json(summary) : notFound();
      }

      // The run's MP3 from its "Make audio" step (docs/SDD-ai-news-podcast.md
      // §3.7), with Range support so phones can seek. The id must look like
      // a task id and be a run root on the board before any path is built,
      // so nothing but a real run's own file can be read. 404 otherwise,
      // and when the run has no audio.
      if (parts[0] === "pipeline-runs" && parts.length === 3 && parts[2] === "audio" && (req.method === "GET" || req.method === "HEAD")) {
        const runId = parts[1]!;
        if (!isSafeRunId(runId)) return notFound();
        const root = await board.get(runId);
        if (!root || !root.pipelineId || root.pipelineRunId) return notFound();
        return await pipelineAudioResponse(audioDir, root.id, req);
      }

      // Ticket details from the configured tracker (integrations.yaml),
      // and, when its config allows, write-back. The tracker is optional:
      // without it the board works on git alone and says why.
      if (parts[0] === "tickets") {
        const setup: TicketsSetup = opts.tickets ?? { reason: "no ticket tracker is set up" };
        const provider = setup.provider;
        const fail = (e: unknown): Response => {
          if (e instanceof TicketError) return json({ error: e.message }, e.status && e.status >= 400 && e.status < 600 ? e.status : 502);
          return json({ error: e instanceof Error ? e.message : String(e) }, 502);
        };

        // GET /tickets?keys=ABC-1,ABC-2
        if (parts.length === 1 && req.method === "GET") {
          if (!provider) return json({ configured: false, writeBack: false, reason: setup.reason, tickets: {} });
          const keys = (url.searchParams.get("keys") ?? "").split(",").map((k) => k.trim()).filter(Boolean);
          if (keys.length > 200) return json({ error: "at most 200 keys at once" }, 400);
          const valid = keys.filter((k) => KEY_RE.test(k));
          try {
            return json({ configured: true, writeBack: provider.writeBack, tickets: await provider.lookup(valid) });
          } catch (e) {
            // The tracker being down must not break the page: report it.
            return json({ configured: true, writeBack: provider.writeBack, tickets: {}, error: e instanceof Error ? e.message : String(e) });
          }
        }

        // GET /tickets/mine: open tickets assigned to the signed-in
        // account, for the board's "Assigned to me" column.
        if (parts.length === 2 && parts[1] === "mine" && req.method === "GET") {
          if (!provider) return json({ configured: false, reason: setup.reason, tickets: [] });
          if (!provider.assignedToMe) return json({ configured: true, tickets: [], error: "this tracker cannot list your tickets" });
          try {
            return json({ configured: true, tickets: await provider.assignedToMe() });
          } catch (e) {
            return json({ configured: true, tickets: [], error: e instanceof Error ? e.message : String(e) });
          }
        }

        const key = parts[1] ? decodeURIComponent(parts[1]) : "";
        if (parts.length === 3 && key) {
          if (!provider) return json({ error: setup.reason }, 409);
          if (!provider.writeBack) return json({ error: "write-back is off for this integration (set writeBack: true)" }, 403);
          if (parts[2] === "transitions" && req.method === "GET") {
            try {
              return json(await provider.transitions(key));
            } catch (e) {
              return fail(e);
            }
          }
          // The write calls change the tracker, so each must say it is
          // meant: `confirm: true`, which the board sends only after the
          // person has seen the exact action.
          if ((parts[2] === "comment" || parts[2] === "transition") && req.method === "POST") {
            const body = (await req.json().catch(() => null)) as { confirm?: unknown; text?: unknown; transitionId?: unknown } | null;
            if (!body || body.confirm !== true) return json({ error: "this changes the ticket; send confirm: true" }, 400);
            try {
              if (parts[2] === "comment") {
                if (typeof body.text !== "string") return json({ error: "text must be a string" }, 400);
                await provider.comment(key, body.text);
              } else {
                if (typeof body.transitionId !== "string") return json({ error: "transitionId must be a string" }, 400);
                await provider.transition(key, body.transitionId);
              }
              console.log(`tickets: ${parts[2]} on ${key}`);
              return json({ ok: true });
            } catch (e) {
              return fail(e);
            }
          }
        }
        return notFound();
      }

      // Every project's branches, worktrees and cards merged by ticket
      // (src/services/project-git.ts): the Tickets page. Read-only git,
      // one project failing to read doesn't hide the rest.
      if (parts[0] === "work" && parts.length === 1 && req.method === "GET") {
        const cards = await board.list();
        const entries = await Promise.all(
          (await projects.list()).map(async (project) => ({
            project,
            // A folder that was moved or deleted can't even start git.
            overview: await getProjectGitOverview(project.path, commandRunner, {
              ticketPatterns: project.ticketPatterns,
              referencePatterns: project.referencePatterns,
              cards,
            }).catch((e: unknown) => ({ error: `cannot read ${project.path}: ${e instanceof Error ? e.message : String(e)}` })),
          })),
        );
        return json(groupWork(entries));
      }

      // Pull requests and CI per project, read through `gh`
      // (src/services/github-status.ts). Separate from /work because it
      // calls GitHub; one project failing doesn't hide the rest.
      if (parts[0] === "github" && parts.length === 1 && req.method === "GET") {
        const entries = await Promise.all(
          (await projects.list()).map(async (project) => ({
            id: project.id,
            ...(await prsOf(project.path).catch((e: unknown) => ({ error: e instanceof Error ? e.message : String(e) }))),
          })),
        );
        return json({ projects: entries });
      }

      // Workflow runs per project (what is running, queued or just failed
      // in CI), read through `gh run list`. Same isolation as /github.
      if (parts[0] === "ci" && parts.length === 1 && req.method === "GET") {
        const entries = await Promise.all(
          (await projects.list()).map(async (project) => ({
            id: project.id,
            ...(await runsOf(project.path).catch((e: unknown) => ({ error: e instanceof Error ? e.message : String(e) }))),
          })),
        );
        return json({ projects: entries });
      }

      if (parts[0] === "projects") {
        if (parts.length === 1 && req.method === "GET") {
          return json(await projects.list());
        }

        if (parts.length === 2 && parts[1] === "local" && req.method === "POST") {
          const body = (await req.json()) as { path?: string; initGit?: boolean };
          if (!body.path || !body.path.trim()) return json({ error: "path is required" }, 400);
          const result = await projects.addLocalProject(body.path, { initGit: body.initGit }, commandRunner);
          if ("error" in result) return json({ error: result.error }, 400);
          return json(result.project, 201);
        }

        // Distinguishes a genuinely fresh clone (201) from the
        // already-cloned-here case (200 + alreadyExists: true) by status
        // code alone, so a client can branch on it without string-matching
        // a message — see SqliteProjectStore.addGithubProject's own
        // idempotent-by-sourceUrl behavior.
        if (parts.length === 2 && parts[1] === "clone" && req.method === "POST") {
          const body = (await req.json()) as { url?: string; name?: string };
          if (!body.url || !body.url.trim()) return json({ error: "url is required" }, 400);
          const result = await projects.addGithubProject(body.url, { name: body.name }, commandRunner);
          if ("error" in result) return json({ error: result.error }, 400);
          if (result.alreadyExists) return json({ project: result.project, alreadyExists: true }, 200);
          return json(result.project, 201);
        }

        // Unregisters the row only — never touches the filesystem, matching
        // ProjectStore.delete's own contract (see its doc comment).
        if (parts.length === 2 && req.method === "DELETE") {
          const existing = (await projects.list()).find((p) => p.id === parts[1]);
          if (!existing) return notFound();
          await projects.delete(parts[1]!);
          return new Response(null, { status: 204 });
        }

        // Real, deterministic git state — no LLM involved (see
        // src/services/project-status.ts's own doc comment). Recomputed
        // fresh on every call, unlike eli5 below: this is cheap local
        // git, not a paid API call, so there's nothing worth caching.
        if (parts.length === 3 && parts[2] === "status" && req.method === "GET") {
          const project = (await projects.list()).find((p) => p.id === parts[1]);
          if (!project) return notFound();
          const status = await getProjectGitStatus(project.path, commandRunner);
          if ("error" in status) return json({ error: status.error }, 400);
          return json(status);
        }

        // Branches, worktrees and the cards on them, grouped by ticket
        // (src/services/project-git.ts). Read-only git on the project's
        // own checkout; no fetch, no LLM, nothing cached.
        if (parts.length === 3 && parts[2] === "git" && req.method === "GET") {
          const project = (await projects.list()).find((p) => p.id === parts[1]);
          if (!project) return notFound();
          const overview = await getProjectGitOverview(project.path, commandRunner, {
            ticketPatterns: project.ticketPatterns,
            referencePatterns: project.referencePatterns,
            cards: await board.list(),
          }).catch((e: unknown) => ({ error: `cannot read ${project.path}: ${e instanceof Error ? e.message : String(e)}` }));
          if ("error" in overview) return json({ error: overview.error }, 400);
          return json(overview);
        }

        // Lazily generates and caches a one-paragraph ELI5 summary
        // (src/services/project-eli5.ts) — the one part of this feature
        // that's a real LLM call, so it only ever runs once per project
        // and is reused after that. `?refresh=1` forces regeneration
        // (e.g. after the repo's README changed); otherwise a cached
        // summary is returned as-is, cost-free.
        if (parts.length === 3 && parts[2] === "eli5" && req.method === "GET") {
          const project = (await projects.list()).find((p) => p.id === parts[1]);
          if (!project) return notFound();
          const forceRefresh = url.searchParams.get("refresh") === "1";
          if (project.eli5 && !forceRefresh) {
            return json({ eli5: project.eli5, eli5UpdatedAt: project.eli5UpdatedAt, cached: true });
          }
          const generated = await generateProjectEli5(project.path, project.name, { clientFactory: projectEli5ClientFactory });
          if ("error" in generated) return json({ error: generated.error }, 502);
          const updated = await projects.setEli5(project.id, generated.eli5);
          return json({ eli5: updated.eli5, eli5UpdatedAt: updated.eli5UpdatedAt, cached: false });
        }

        // The project's merge gate (Project.mergeGate, src/services/
        // merge-gate.ts): `{ mergeGate: [["bun","run","test"]],
        // mergeGateTimeoutMs?: 600000 }`; `mergeGate: []` or null clears
        // it. Read per merge, so it applies to the next one.
        if (parts.length === 3 && parts[2] === "merge-gate" && req.method === "POST") {
          const project = (await projects.list()).find((p) => p.id === parts[1]);
          if (!project) return notFound();
          const body = (await req.json().catch(() => ({}))) as { mergeGate?: unknown; mergeGateTimeoutMs?: unknown };
          if (body.mergeGate === null) return json(await projects.setMergeGate(project.id, null, null));
          const check = validateMergeGate(body.mergeGate, body.mergeGateTimeoutMs);
          if (!check.ok) return json({ error: check.error }, 400);
          return json(await projects.setMergeGate(project.id, check.gate.commands, check.gate.timeoutMs ?? null));
        }

        // Per-project execution settings (src/services/project-settings.ts):
        // a partial body of sandboxAllowedDomains, verification,
        // worktreeSetup, protectedPaths, harness; an absent key is kept, null
        // clears it. Stored only; nothing reads them yet.
        if (parts.length === 3 && parts[2] === "settings" && req.method === "POST") {
          const project = (await projects.list()).find((p) => p.id === parts[1]);
          if (!project) return notFound();
          const body = (await req.json().catch(() => undefined)) as unknown;
          const check = validateProjectSettings(body);
          if (!check.ok) return json({ error: check.error }, 400);
          if (typeof check.patch.harness === "string" && !harnesses.get(check.patch.harness)) {
            return json({ error: `unknown harness "${check.patch.harness}"` }, 400);
          }
          return json(await projects.setSettings(project.id, check.patch));
        }
      }

      if (parts[0] === "tasks") {
        if (parts.length === 1 && req.method === "GET") {
          const status = url.searchParams.get("status") as TaskCard["status"] | null;
          const repo = url.searchParams.get("repo");
          const tasks = await board.list({
            ...(status ? { status } : {}),
            ...(repo ? { repo } : {}),
          });
          // Dependencies can sit outside a filtered list, so derive
          // against the whole board when a filter is set.
          const all = status || repo ? await board.list() : tasks;
          const needs = await needsYouFor(board, all, needsYouOpts);
          console.log(needsYouLogLine(needs));
          // `?live=1`: only cards that still count: not archived and not
          // replaced by a later attempt (docs/SDD-card-edit.md §3).
          const live = ["1", "true"].includes(url.searchParams.get("live") ?? "");
          const shown = live ? tasks.filter((t) => !t.archivedAt && !t.supersededBy) : tasks;
          return json(shown.map((t) => withNeedsYou(t, needs)));
        }

        if (parts.length === 1 && req.method === "POST") {
          const raw = (await req.json()) as CardStart;
          // The project's template, if one is asked for, and its card
          // rules (docs/SDD-coordinator.md §4.16).
          const started = prepareCardStart(raw, typeof raw.repo === "string" && raw.repo ? await projects.settingsFor(raw.repo) : undefined);
          if (!started.ok) return json({ error: started.error }, 400);
          const body = started.task;
          // The checks live in src/services/task-input.ts so a task
          // schedule's template (docs/SDD-schedules.md §3.2) is refused
          // by exactly these rules too.
          const check = await validateNewTask(body, { board: board as Board, registry, router, harnesses, modelsCachePath, now: new Date(), projectHarnessFor, workstreamExists: (id) => workstreams?.get(id) !== undefined });
          if (!check.ok) return json({ error: check.error }, 400);
          const task = await board.create(check.task);
          // Named files that another open card or PR also names: said in
          // the answer and the log, never refused (§4.8).
          const overlaps = task.files?.length ? warnOverlaps(task, await board.list()) : [];
          return json(overlaps.length ? { ...task, overlaps } : task, 201);
        }

        // docs/SDD-card-edit.md: change a card that hasn't started.
        // The path lessons a card's planned files match (§4.15): a preview;
        // nothing is added to its prompt.
        if (parts.length === 3 && parts[2] === "lessons" && req.method === "GET") {
          const task = await board.get(parts[1]!);
          if (!task) return notFound();
          return json(lessonsForFiles(parseLessons((await readMemoryLessons(opts.memoryPath ?? DEFAULT_MEMORY_PATH)) ?? ""), task.files));
        }

        if (parts.length === 2 && req.method === "PATCH") {
          const task = await board.get(parts[1]!);
          if (!task) return notFound();
          const patch = await req.json().catch(() => undefined);
          return outcome(await editTask(board as Board, task, patch, { board: board as Board, registry, router, harnesses, modelsCachePath, now: new Date(), projectHarnessFor, workstreamExists: (id) => workstreams?.get(id) !== undefined }));
        }

        if (parts.length === 2 && req.method === "GET") {
          const task = await board.get(parts[1]!);
          if (!task) return notFound();
          const deps = await Promise.all((task.dependsOn ?? []).map((id) => board.get(id)));
          const needs = await needsYouFor(board, [task, ...deps.filter((d): d is TaskCard => d !== undefined)], needsYouOpts);
          return json(withNeedsYou(task, needs));
        }

        if (parts.length === 3 && parts[2] === "move" && req.method === "POST") {
          const { status } = (await req.json()) as { status: TaskCard["status"] };
          const task = await board.move(parts[1]!, status);
          return json(task);
        }

        if (parts.length === 3 && parts[2] === "depends-on" && req.method === "POST") {
          const { dependsOn } = (await req.json()) as { dependsOn: string[] };
          const task = await board.setDependencies(parts[1]!, dependsOn);
          return json(task);
        }

        if (parts.length === 3 && parts[2] === "decision" && req.method === "POST") {
          const body = (await req.json()) as Omit<RoutingDecision, "taskId">;
          await board.recordDecision({ ...body, taskId: parts[1]! });
          return new Response(null, { status: 204 });
        }

        if (parts.length === 3 && parts[2] === "decision" && req.method === "GET") {
          const decision = await board.getDecision(parts[1]!);
          return decision ? json(decision) : notFound();
        }

        if (parts.length === 3 && parts[2] === "result" && req.method === "POST") {
          const body = (await req.json()) as Omit<TaskResult, "taskId">;
          // memoryPath explicitly threaded through — found live the hard
          // way: without it, finishResult's own default (DEFAULT_MEMORY_PATH)
          // silently wins over whatever this app was configured with,
          // meaning any caller of this endpoint (including a fixture
          // server) writes memory-curator results into the real project's
          // memory/lessons.md regardless of opts.memoryPath.
          await finishResult(board as Board, registry, { ...body, taskId: parts[1]! }, telemetry, mergeContext, opts.memoryPath ?? DEFAULT_MEMORY_PATH);
          return new Response(null, { status: 204 });
        }

        if (parts.length === 3 && parts[2] === "result" && req.method === "GET") {
          const result = await board.getResult(parts[1]!);
          return result ? json(result) : notFound();
        }

        if (parts.length === 3 && parts[2] === "diff" && req.method === "GET") {
          const task = await board.get(parts[1]!);
          if (!task) return notFound();
          // A worktree-run task's changes live in its worktree, not
          // task.repo — getRepoDiff needs no changes of its own to
          // handle that: a worktree is a plain git working tree with
          // uncommitted edits, same shape it already reads for task.repo.
          const result = await board.getResult(parts[1]!);
          const diffPath = result?.worktree?.path ?? task.repo;
          // A readonly task with no repo (see TaskCard.repo's own doc
          // comment) never touches a filesystem at all — there's nothing
          // to diff, not just an empty one.
          if (!diffPath) return json({ error: "task has no filesystem workspace to diff" }, 409);
          return json(await getRepoDiff(diffPath));
        }

        if (parts.length === 3 && parts[2] === "mcp-calls" && req.method === "GET") {
          const task = await board.get(parts[1]!);
          if (!task) return notFound();
          const result = await board.getResult(parts[1]!);
          return json(result?.mcpCalls ?? []);
        }

        // Point-in-time snapshot of a task's raw agent output — every
        // JSONL line recorded so far, from the durable file (not the
        // capped in-memory ring buffer — see getTaskOutput's own doc
        // comment), oldest first. Useful for a task that already
        // finished, or a client that just wants to load-then-poll. See
        // docs/SDD-live-task-output.md §3.4.
        if (parts.length === 3 && parts[2] === "output" && req.method === "GET") {
          const task = await board.get(parts[1]!);
          if (!task) return notFound();
          const lines = await getTaskOutput(parts[1]!, opts.taskOutputDir);
          return json({ taskId: parts[1]!, lines });
        }

        // The sub-agents a task's run spawned, read from its output
        // file: live while it runs, closed off once its result lands.
        // docs/SDD-subagent-board.md.
        if (parts.length === 3 && parts[2] === "subagents" && req.method === "GET") {
          const task = await board.get(parts[1]!);
          if (!task) return notFound();
          const parsed = parseSubagentRuns(await getTaskOutput(parts[1]!, opts.taskOutputDir));
          const result = task.status === "running" || task.status === "dispatched" ? undefined : await board.getResult(parts[1]!);
          const runs = result ? settleSubagentRuns(parsed, result.ok) : parsed;
          return json({ taskId: parts[1]!, runs, ...summarizeSubagentRuns(runs) });
        }

        // Live tail of a task's raw agent output — SSE, scoped
        // server-side to this one taskId (unlike /events' single global
        // board stream), mirroring sseStream's own shape below. Sends
        // the current ring-buffer backlog immediately on connect (so a
        // client never opens to a blank pane), then forwards every new
        // line as appendTaskOutput records it. Sends `event: done` and
        // closes once the task's own TaskResult lands (board.recordResult's
        // "task.result" BoardEvent) — the clean, board-level signal that
        // nothing more will ever be appended, rather than guessing from
        // the raw JSONL content itself. See docs/SDD-live-task-output.md §3.4.
        if (parts.length === 4 && parts[2] === "output" && parts[3] === "stream" && req.method === "GET") {
          const task = await board.get(parts[1]!);
          if (!task) return notFound();
          return taskOutputStream(parts[1]!, board);
        }

        // The board UI's "Run" button — an explicit, per-task human
        // decision to execute right now, distinct from the automatic
        // loop's blanket executeWriteTier gate (see Orchestrator.runNow).
        // Fires the run and returns immediately; the actual routing/
        // execution surfaces through the normal SSE task events, not
        // this response.
        if (parts.length === 3 && parts[2] === "run" && req.method === "POST") {
          try {
            await orchestrator.runNow(parts[1]!, manualExecutors);
          } catch (err) {
            const message = err instanceof Error ? err.message : String(err);
            return json({ error: message }, message.startsWith("task not found") ? 404 : 409);
          }
          return new Response(null, { status: 202 });
        }

        // The board UI's "Merge" action for a worktree-run task —
        // commits whatever's in the worktree (if anything), merges its
        // branch into whatever's checked out in task.repo, removes the
        // worktree, and moves the task to "done". The only place a
        // worktree's changes ever reach the live repo; never automatic.
        // Grants (or clears, with []) per-card tools on a card that
        // isn't running: a queued card, or an escalated/failed one about
        // to be retried. A running card keeps the grants it started with.
        if (parts.length === 3 && parts[2] === "allowed-tools" && req.method === "POST") {
          const task = await board.get(parts[1]!);
          if (!task) return notFound();
          const { extraAllowedTools } = (await req.json().catch(() => ({}))) as { extraAllowedTools?: unknown };
          return outcome(await setAllowedTools(board as Board, task, extraAllowedTools));
        }

        // Sets or clears (null) the harness a card asks to run on, after
        // it was created (docs/SDD-wissel-app.md §3.7). Ask's
        // set_task_harness calls the same setTaskHarnessOverride.
        if (parts.length === 3 && parts[2] === "harness" && req.method === "POST") {
          const task = await board.get(parts[1]!);
          if (!task) return notFound();
          const { harness } = (await req.json().catch(() => ({}))) as { harness?: unknown };
          return outcome(await setTaskHarnessOverride(board as Board, harnesses, task, harness));
        }

        // Sets or clears (null) a queued card's start time
        // (docs/SDD-schedules.md §4). Only before sweep() picks the card
        // up: inbox/ready, unrouted, unarchived (notBeforeRefusal).
        if (parts.length === 3 && parts[2] === "not-before" && req.method === "POST") {
          const task = await board.get(parts[1]!);
          if (!task) return notFound();
          const { notBefore } = (await req.json().catch(() => ({}))) as { notBefore?: unknown };
          return outcome(await setTaskNotBefore(board as Board, task, notBefore, new Date()));
        }

        // Re-authorize (docs/SDD-identity-and-permissions.md §11 q5): a
        // disabled member's card kept by the caller runs on the caller's
        // authority from now on, and is released if it was held.
        if (parts.length === 3 && parts[2] === "reauthorize" && req.method === "POST") {
          const task = await board.get(parts[1]!);
          if (!task) return notFound();
          if (!(board instanceof SqliteBoard)) return json({ error: "re-authorizing needs the board database" }, 409);
          const by = opts.authorization?.principalFor(req) ?? OWNER_PRINCIPAL_ID;
          board.reauthorize(task.id, by);
          const now = (await board.get(task.id))!;
          if (isHeld(now)) {
            const r = await releaseCard(board as Board, now);
            if (!r.ok) return json({ error: r.error }, r.status);
          }
          return json(await board.get(task.id));
        }

        // Arming auto-merge takes an approval bound to the reviewed head
        // (docs/SDD-identity-and-permissions.md §4.5): this issues it to
        // the caller, who confirms it with POST /approvals/:id/confirm.
        if (parts.length === 3 && parts[2] === "arm" && req.method === "POST") {
          const task = await board.get(parts[1]!);
          if (!task) return notFound();
          if (!approvals) return json({ error: "approvals need the board database" }, 409);
          if (!task.pr || !task.repo) return json({ error: "this card has no pull request" }, 409);
          if (!task.pr.watch) return json({ error: "the PR watcher hasn't looked at this PR yet" }, 409);
          if (task.pr.watch.armBlockedBy) return json({ error: `this PR can't be armed: ${task.pr.watch.armBlockedBy}` }, 409);
          const reviewed = task.pr.reviewedHead ?? task.pr.head;
          const a = approvals.issue({ principalId: opts.authorization?.principalFor(req) ?? OWNER_PRINCIPAL_ID, actionKind: "pr.arm", targetRef: `card:${task.id}#${task.pr.number}`, contentHash: reviewed, line: `Arm auto-merge on PR #${task.pr.number} of "${task.title}" at ${reviewed.slice(0, 12)}` });
          return json(a, 201);
        }

        // Hold and Release (docs/SDD-coordinator.md §4.14): a card that
        // hasn't started is kept from starting, or let go to start now.
        if (parts.length === 3 && (parts[2] === "hold" || parts[2] === "release") && req.method === "POST") {
          const task = await board.get(parts[1]!);
          if (!task) return notFound();
          const r = parts[2] === "hold" ? await holdCard(board as Board, task, new Date()) : await releaseCard(board as Board, task);
          return r.ok ? json(r.card) : json({ error: r.error }, r.status);
        }

        // Records or clears (null) the pull request a card's work was
        // delivered as (docs/SDD-coordinator.md §3.3): { pr: { number,
        // url, head } }, head the full commit sha.
        if (parts.length === 3 && parts[2] === "pr" && req.method === "POST") {
          const task = await board.get(parts[1]!);
          if (!task) return notFound();
          return outcome(await setTaskPullRequest(board as Board, task, await req.json().catch(() => undefined)));
        }

        // Starts a review of a delivered card's PR (docs/SDD-coordinator.md
        // §4.6, §4.7): of what changed since the reviewed head, or of the
        // whole PR when nothing has. Its PASS lets the PR be armed at this
        // head; its FAIL starts a fix round on the same branch.
        if (parts.length === 3 && parts[2] === "re-review" && req.method === "POST") {
          const task = await board.get(parts[1]!);
          if (!task) return notFound();
          if (!task.pr) return json({ error: "this card has no pull request to review" }, 409);
          if (task.supersededBy) return json({ error: "a later attempt of this card is the live one" }, 409);
          const from = task.pr.reviewedHead ?? task.pr.head;
          const worktree = (await board.getResult(task.id))?.worktree?.path;
          const card = await startReReview(board as Board, task, { from: from === task.pr.head ? "" : from, to: task.pr.head, files: [] }, worktree);
          if (!card) return json({ error: "a re-review of this head is already open" }, 409);
          return json(card, 201);
        }

        // mergeTask and discardTask (src/services/board-actions.ts) are
        // the bodies of these two; Ask's merge_task/discard_task call them.
        if (parts.length === 3 && parts[2] === "merge" && req.method === "POST") {
          return outcome(await mergeTask(board as Board, parts[1]!, mergeContext, registry));
        }

        // The board UI's "Discard" action for a worktree-run task —
        // removes the worktree and its branch without merging anything,
        // and moves the task to "failed" (closest existing status for
        // "reviewed, rejected").
        // A review report's Close (Needs you kind "report"): an empty
        // worktree goes away and the card moves to done.
        if (parts.length === 3 && parts[2] === "close" && req.method === "POST") {
          return outcome(await closeReport(board as Board, parts[1]!, runViaBun));
        }

        if (parts.length === 3 && parts[2] === "discard" && req.method === "POST") {
          return outcome(await discardTask(board as Board, parts[1]!, runViaBun));
        }

        if (parts.length === 3 && parts[2] === "override" && req.method === "POST") {
          const { routerPick, humanPick } = (await req.json()) as { routerPick: string; humanPick: string };
          await board.recordOverride(parts[1]!, routerPick, humanPick);
          return new Response(null, { status: 204 });
        }

        // Human resolution actions for a task sitting in `escalated` —
        // the reviewer/implementer loop gave up on it (pushbackCount hit
        // its limit, see orchestrator.ts's handleReviewVerdict), so
        // these are the only ways it moves again. All three 400 when the
        // task isn't actually `escalated` — a stale board view must
        // never let a second click silently redo (or race) a resolution
        // that already happened.
        if (parts.length === 4 && parts[2] === "escalation") {
          const task = await board.get(parts[1]!);
          if (!task) return notFound();

          // The actual override: forces the task to `review` despite
          // whatever unresolved reviewer objections got it escalated in
          // the first place. Recorded through the same audit trail as a
          // router override (see board.recordOverride/task.override
          // BoardEvent), now carrying who did it and why — an escalation
          // exists precisely because the automated loop couldn't resolve
          // it safely, so the human decision that overrides it has to be
          // attributable, not just a bare status flip.
          if (parts[3] === "approve" && req.method === "POST") {
            if (task.status !== "escalated") return json({ error: "task is not escalated" }, 400);
            const { actor, reason } = (await req.json()) as { actor?: string; reason?: string };
            if (!actor || !reason) return json({ error: "actor and reason are required" }, 400);
            await board.recordOverride(task.id, "escalated", "review", actor, reason);
            const moved = await board.move(task.id, "review");
            return json(moved);
          }

          // Gives up on the task outright — closest existing status for
          // "a human looked at it and it's not worth pursuing," same
          // terminal state a discarded worktree lands on.
          if (parts[3] === "abandon" && req.method === "POST") {
            return outcome(await abandonEscalation(board as Board, task));
          }

          // Adds grants (default: the card's suggestedGrants, which the
          // reviewer named) and continues the SAME lineage and worktree
          // from the latest review, like a pushback round. For a card
          // escalated because the work needs a command the implementer
          // was refused (docs/proposal-agent-run-efficiency.md item 3).
          if (parts[3] === "grant-and-retry" && req.method === "POST") {
            const raw = (await req.json().catch(() => ({}))) as { tools?: unknown };
            if (raw.tools !== undefined && (!Array.isArray(raw.tools) || raw.tools.some((t) => typeof t !== "string"))) {
              return json({ error: "tools must be a list of strings" }, 400);
            }
            const next = await grantAndRetry(board as Board, task, raw.tools as string[] | undefined);
            if (typeof next === "string") return json({ error: next }, 400);
            return json(next, 201);
          }

          // Human-edited instructions start a brand-new lineage —
          // pushbackCount back to 0 and a fresh reviewLineageId (never
          // the escalated task's own id/lineage, which is exactly the
          // exhausted one that got it here) so this reads as an explicit
          // restart, not a silent continuation of a chain that already
          // proved it couldn't converge. Mirrors spawnPushbackImplementer
          // (orchestrator.ts): new TaskCard, old one marked
          // `supersededBy` with its own status left untouched (see
          // TaskCard.supersededBy) rather than repurposed as a failure.
          if (parts[3] === "retry" && req.method === "POST") {
            if (task.status !== "escalated") return json({ error: "task is not escalated" }, 400);
            const { body } = (await req.json()) as { body?: string };
            if (!body) return json({ error: "body is required" }, 400);
            const nextAttempt = await board.create({
              title: task.title,
              body,
              labels: task.labels,
              repo: task.repo,
              pushbackCount: 0,
              reviewLineageId: randomUUID(),
              // A fresh lineage starts again at round 1; the key carries.
              round: 1,
              ...carriedCardSettings(task),
            });
            await board.setSupersededBy(task.id, nextAttempt.id);
            return json(nextAttempt, 201);
          }
        }

        // Human resolution actions for a task sitting in `review` with a
        // `pendingMcpApproval` (docs/SDD-mcp-orchestration.md §3.5/§6) —
        // the agent described a blocked tool call and a human has to say
        // yes or no before anything actually calls it. Mirrors the
        // escalation endpoints' own shape immediately above: 400 when the
        // task isn't actually in this exact state, so a stale board view
        // can't double-fire a resolution that already happened.
        if (parts.length === 4 && parts[2] === "mcp-approval") {
          const task = await board.get(parts[1]!);
          if (!task) return notFound();

          // Creates a brand-new, narrow follow-up task — never a
          // resumption of the original session, per §3.5's own stated
          // v1 limitation — scoped via `mcpAccessOverride` to EXACTLY
          // the one approved server+tool (see TaskCard.mcpAccessOverride's
          // own doc comment for why this is a task-level override rather
          // than a literal `mcpAccess` field, which only AgentDef has).
          // `labels`/`repo` carried over from the original give the
          // follow-up the same routing chance the original task had;
          // `parentTaskId` is deliberately NOT set here — doing so would
          // restrict the follow-up's routing candidates to the original
          // routed agent's own declared `handoffs` (see
          // resolveHandoffAllowlist), which this follow-up has no reason
          // to be bound by. `setSupersededBy` is the grouping link
          // instead (mirrors `/escalation/retry`'s identical choice
          // immediately above) — it's UI-visible but never read by
          // routing.
          // The body is approveMcpRequest (src/services/board-actions.ts).
          if (parts[3] === "approve" && req.method === "POST") {
            return outcome(await approveMcpRequest(board as Board, task), 201);
          }

          // Denied: no follow-up, ever. Lands on `failed` rather than
          // `done` — same reasoning as escalation's own `abandon` action
          // above: the one thing this task was waiting to do got
          // rejected, so it didn't accomplish what it was asked to do.
          if (parts[3] === "deny" && req.method === "POST") {
            return outcome(await denyMcpRequest(board as Board, task));
          }
        }

        // Manual archive — any task, any status (docs/SDD-task-archiving.md
        // §3.5). Cascades to id's own subtree (not necessarily the whole
        // lineage root's tree — see Board.archive) and returns every card
        // actually touched, so the board UI can update all of them at
        // once instead of waiting on the SSE refetch alone.
        if (parts.length === 3 && parts[2] === "archive" && req.method === "POST") {
          const archived = await board.archive(parts[1]!);
          return json(archived);
        }

        // Never cascades — restores exactly one card (§3.6).
        if (parts.length === 3 && parts[2] === "unarchive" && req.method === "POST") {
          const task = await board.unarchive(parts[1]!);
          return json(task);
        }

        if (parts.length === 2 && req.method === "DELETE") {
          await board.delete(parts[1]!);
          return new Response(null, { status: 204 });
        }
      }

      return notFound();
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      const status = message.startsWith("task not found") ? 404 : 400;
      return json({ error: message }, status);
    }
  }, { sessionHost });
}

function json(value: unknown, status = 200): Response {
  return new Response(JSON.stringify(value), {
    status,
    headers: { "content-type": "application/json" },
  });
}

/** The card with its derived TaskCard.needsYou attached, when it has one. */
function withNeedsYou(task: TaskCard, needs: ReadonlyMap<string, NeedsYou>): TaskCard {
  const ny = needs.get(task.id);
  return ny ? { ...task, needsYou: ny } : task;
}

function notFound(): Response {
  return new Response("not found", { status: 404 });
}

/** A board-actions.ts Outcome as the route's Response: the value as
 *  JSON on success, a plain "not found" for 404, else `{error}`. */
function outcome<T>(o: Outcome<T>, successStatus = 200): Response {
  if (o.ok) return json(o.value, successStatus);
  return o.status === 404 ? notFound() : json({ error: o.error }, o.status);
}

/**
 * SSE stream of one task's raw agent output — see the
 * `GET /tasks/:id/output/stream` route's own doc comment for the full
 * contract. `board` is passed in (rather than read from a module-level
 * singleton) so tests can drive it against a fixture board's own event
 * emitter, the same way sseStream already takes `board` as a parameter.
 */
function taskOutputStream(taskId: string, board: { events?: import("node:events").EventEmitter }): Response {
  const encoder = new TextEncoder();
  const chunkEvent = `chunk:${taskId}`;
  let chunkListener: ((line: string) => void) | undefined;
  let resultListener: ((event: BoardEvent) => void) | undefined;

  const stream = new ReadableStream({
    start(controller) {
      controller.enqueue(encoder.encode(": connected\n\n"));
      // Backlog first, then subscribe — both happen synchronously with
      // no `await` between them, so there's no window for a chunk to
      // land in neither (or both) of the backlog snapshot and the live
      // listener below.
      for (const line of getBufferedOutput(taskId)) {
        controller.enqueue(encoder.encode(`data: ${line}\n\n`));
      }
      chunkListener = (line: string) => {
        controller.enqueue(encoder.encode(`data: ${line}\n\n`));
      };
      TASK_OUTPUT_EVENTS.on(chunkEvent, chunkListener);

      resultListener = (event: BoardEvent) => {
        if (event.type !== "task.result" || event.result.taskId !== taskId) return;
        controller.enqueue(encoder.encode("event: done\ndata: {}\n\n"));
        // Unsubscribe explicitly before closing — controller.close()
        // (producer-initiated) never fires the stream's own cancel()
        // callback (that's only for consumer-initiated cancellation), so
        // without this both listeners would stay registered forever.
        cleanup();
        controller.close();
      };
      board.events?.on("event", resultListener);
    },
    cancel() {
      cleanup();
    },
  });

  function cleanup(): void {
    if (chunkListener) {
      TASK_OUTPUT_EVENTS.off(chunkEvent, chunkListener);
      chunkListener = undefined;
    }
    if (resultListener) {
      board.events?.off("event", resultListener);
      resultListener = undefined;
    }
  }

  return new Response(stream, {
    headers: {
      "content-type": "text/event-stream",
      "cache-control": "no-cache",
      connection: "keep-alive",
    },
  });
}

/**
 * SSE of one workstream's coordinator transcript
 * (docs/SDD-coordinator-session.md §4.4), the pattern taskOutputStream
 * uses: every entry after `after` first, then each new one as it is
 * appended. Both happen synchronously with no `await` between them (the
 * store is SQLite), so no entry lands in neither or both. Each entry goes
 * as `id: <seq>`, so an EventSource reconnecting sends Last-Event-ID and
 * resumes where it was. The row goes as a named `state` event on each
 * state change, for the header.
 */
function sessionTranscriptStream(workstreamId: string, after: number, transcript: CoordinatorTranscript, host: CoordinatorSessionHost): Response {
  const encoder = new TextEncoder();
  const entryEvent = `entry:${workstreamId}`;
  let entryListener: ((e: TranscriptEntry) => void) | undefined;
  let unsubscribe: (() => void) | undefined;
  let last = after;
  const stream = new ReadableStream({
    start(controller) {
      controller.enqueue(encoder.encode(": connected\n\n"));
      const send = (e: TranscriptEntry) => {
        if (e.seq <= last) return;
        last = e.seq;
        controller.enqueue(encoder.encode(`id: ${e.seq}\ndata: ${JSON.stringify(e)}\n\n`));
      };
      for (const e of transcript.after(workstreamId, after)) send(e);
      entryListener = send;
      transcript.events.on(entryEvent, entryListener);
      unsubscribe = host.subscribe((e) => {
        if (e.kind === "state" && e.workstreamId === workstreamId) controller.enqueue(encoder.encode(`event: state\ndata: ${JSON.stringify(e.row)}\n\n`));
      });
    },
    cancel() {
      if (entryListener) transcript.events.off(entryEvent, entryListener);
      entryListener = undefined;
      unsubscribe?.();
      unsubscribe = undefined;
    },
  });
  return new Response(stream, { headers: { "content-type": "text/event-stream", "cache-control": "no-cache", connection: "keep-alive" } });
}

/** The bundle board.html imports to mount the editor inside its shell
 *  (docs/SDD-ui-cleanup.md §4.2). A fixed name, not Vite's hashed one,
 *  so the board can import it without reading a manifest — see
 *  pipeline-editor/vite.config.ts. */
export const PIPELINE_EDITOR_ENTRY = "pipeline-editor.js";

/** Where an old standalone-editor URL lives now, or null if `sub` (the
 *  path after `/pipelines/edit/`) looks like an asset. `/pipelines/edit`
 *  is the board's `#/pipelines/new`; `/pipelines/edit/<id>` is
 *  `#/pipelines/edit/<id>`. `<id>` is passed through still URL-encoded,
 *  and the board decodes it. */
function pipelineEditorRedirect(sub: string): string | null {
  const seg = sub.replace(/\/+$/, "");
  if (!seg) return "/board#/pipelines/new";
  if (seg.includes("/") || /\.[a-z0-9]+$/i.test(seg)) return null;
  return `/board#/pipelines/edit/${seg}`;
}

/** Serves pipeline-editor's built output for any `/pipelines/edit*`
 *  request. A real on-disk file under `distDir` (the entry bundle, a
 *  chunk, the standalone index.html) is served as-is. Since card B2 the
 *  editor runs inside the board shell, so the old page URLs
 *  (`/pipelines/edit`, `/pipelines/edit/<pipeline-id>`) redirect to the
 *  board's hash routes instead of serving an SPA entry point. A missing
 *  asset is 503 while the editor isn't built at all, else 404. Guards
 *  against a `..`-laden path escaping `distDir` the same way any static
 *  file server has to. */
export async function servePipelineEditorAsset(pathname: string, distDir: URL): Promise<Response> {
  const sub = pathname.slice("/pipelines/edit".length).replace(/^\/+/, "");
  const candidate = sub ? new URL(sub, distDir) : distDir;
  if (!candidate.pathname.startsWith(distDir.pathname)) return notFound();

  if (sub) {
    const file = Bun.file(candidate);
    // The entry's name never changes between builds, so the browser
    // must revalidate it or a rebuild stays invisible until a hard reload.
    if (await file.exists()) return new Response(file, sub === PIPELINE_EDITOR_ENTRY ? { headers: { "cache-control": "no-cache" } } : undefined);
  }

  const redirect = pipelineEditorRedirect(sub);
  if (redirect) return new Response(null, { status: 302, headers: { location: redirect } });

  if (!(await Bun.file(new URL(PIPELINE_EDITOR_ENTRY, distDir)).exists())) {
    return new Response("pipeline-editor not built — run `bun install && bun run build` inside pipeline-editor/", { status: 503 });
  }
  return notFound();
}

/** Board events go out as plain messages. Ask's events (`ask`, see
 *  AskEvent in src/services/concierge.ts) go out as a named `ask` event,
 *  which an EventSource only delivers to an `addEventListener("ask")`:
 *  /board's `onmessage` never sees them, so its behaviour is unchanged. */
function sseStream(board: { events?: import("node:events").EventEmitter }, askEvents?: import("node:events").EventEmitter): Response {
  const encoder = new TextEncoder();
  let listener: ((event: BoardEvent) => void) | undefined;
  let askListener: ((event: AskEvent) => void) | undefined;

  const stream = new ReadableStream({
    start(controller) {
      controller.enqueue(encoder.encode(": connected\n\n"));
      listener = (event: BoardEvent) => {
        controller.enqueue(encoder.encode(`data: ${JSON.stringify(event)}\n\n`));
      };
      board.events?.on("event", listener);
      askListener = (event: AskEvent) => {
        controller.enqueue(encoder.encode(`event: ask\ndata: ${JSON.stringify(event)}\n\n`));
      };
      askEvents?.on("ask", askListener);
    },
    cancel() {
      if (listener) board.events?.off("event", listener);
      if (askListener) askEvents?.off("ask", askListener);
    },
  });

  return new Response(stream, {
    headers: {
      "content-type": "text/event-stream",
      "cache-control": "no-cache",
      connection: "keep-alive",
    },
  });
}

if (import.meta.main) {
  // First thing, before anything can spawn: SIGTERM/SIGINT stop every
  // agent subprocess this server started, then exit. Without this a
  // restart left `claude -p` running in its worktree while the next
  // start's crash recovery dispatched a second session into the same
  // one — see src/executors/child-processes.ts and
  // docs/SDD-crash-recovery.md §10.
  installShutdownHandlers();
  const port = Number(process.env.WISSEL_PORT ?? 8787);
  // Loopback unless WISSEL_BIND says otherwise, and anything wider only
  // with WISSEL_ALLOW_OPEN_BIND=1 — decided before the database is even
  // opened, so a refused start touches nothing (src/core/bind.ts,
  // docs/SDD-identity-and-permissions.md §4.1).
  const bind = resolveBind(process.env);
  if (!bind.ok) {
    console.error(bind.error);
    process.exit(1);
  }
  const dbPath = process.env.WISSEL_DB_PATH ?? join(homedir(), ".wissel", "board.sqlite");
  const telemetryPath = process.env.WISSEL_TELEMETRY_PATH ?? join(homedir(), ".wissel", "telemetry.jsonl");
  const board = new SqliteBoard(dbPath);
  // Raised here, before createApp starts the orchestrator, so the router
  // can never see the owner task while it is still in inbox.
  if (bind.open) await raiseOpenBindTask(new OwnerTaskStore(board.db, board), board, bind.hostname, port);
  // Single-owner mode (docs/SDD-identity-and-permissions.md §4.10): one
  // implicit owner stands behind every request until sign-in exists, and
  // every write gets an authorization record.
  const authorizationLog = new AuthorizationLog(board.db);
  authorizationLog.ensureOwner(process.env.WISSEL_OWNER_HANDLE);
  // Sign-in (docs/SDD-identity-and-permissions.md §4.2, card 5): off
  // unless WISSEL_AUTH=tokens; then the signed-in caller stands behind
  // each request, else the owner, as in single-owner mode.
  const signInMode = authMode(process.env);
  const identity = new IdentityStore(board.db);
  const principalFor = principalOf;
  // Permissions (card 6): one check in front of every route.
  const grants = new GrantStore(board.db);
  const placeProjects = new SqliteProjectStore(board.db);
  const placeWorkstreams = new WorkstreamStore(board.db);
  const placeOf = async (from: "instance" | "task" | "project" | "workstream", parts: string[]) => {
    const id = parts[1];
    if (!id || from === "instance") return undefined;
    if (from === "project") return { projectId: id, ...(placeWorkstreams.forProject(id) ? { workstreamId: placeWorkstreams.forProject(id)!.id } : {}) };
    // A project's own coordinator is also at its project, so policy.edit
    // there reaches its /workstreams/:id routes as it does .../open.
    if (from === "workstream") {
      const home = placeWorkstreams.get(id)?.projectHome;
      return { workstreamId: id, ...(home ? { projectId: home } : {}) };
    }
    const card = await board.get(id);
    if (!card) return undefined;
    const project = card.repo ? (await placeProjects.list()).find((p) => p.path === card.repo) : undefined;
    const ws = card.workstreamId ?? (project ? placeWorkstreams.forProject(project.id)?.id : undefined);
    return { ...(project ? { projectId: project.id } : {}), ...(ws ? { workstreamId: ws } : {}) };
  };
  const registry = await Registry.load();
  // Opened before telemetry so every event can carry the policy revision.
  const policy = new PolicyRevisions(board.db);
  const telemetry = new TelemetryLog(telemetryPath, () => ({ policyRevision: policy.current() }));
  // Same "harnesses.yaml" relative-path default HarnessPool.load()/
  // autoload() always had — this override is new (see
  // docs/SDD-model-selection.md), needed so a test/e2e run can point
  // the whole harness manifest (both the initial autoload read below
  // AND every enable/disable/model-set persist through createApp) at a
  // disposable fixture file instead of this repo's own real,
  // git-committed harnesses.yaml.
  const harnessesPath = process.env.WISSEL_HARNESSES_PATH ?? "harnesses.yaml";
  // Auto-detects every already-authenticated account on this machine
  // (see harness-discovery.ts) and layers harnessesPath on top as
  // overrides — the file is optional either way; zero configured or
  // detected harnesses is a valid, common state, not a startup error.
  const harnesses = await HarnessPool.autoload(harnessesPath);

  // Same relative-path default/override convention as harnessesPath
  // above. Unlike harnesses, there's no auto-discovery concept for MCP
  // servers (no "already-authenticated local account" to probe for) —
  // a missing file is just an empty registry, mirroring
  // HarnessPool.autoload()'s own "missing manifest is a valid starting
  // point" tolerance for its own manual-entries layer.
  const mcpServersPath = process.env.WISSEL_MCP_SERVERS_PATH ?? "mcp-servers.yaml";
  const mcpServers = await McpServerPool.load(mcpServersPath).catch(() => McpServerPool.from([]));
  // The ticket tracker (docs/SDD-git-jira-visibility.md): optional, read
  // from integrations.yaml; credentials come from the environment
  // variables it names. A missing or unusable file leaves the board on
  // git alone.
  const tickets = await loadTicketProvider(process.env.WISSEL_INTEGRATIONS_PATH ?? "integrations.yaml", process.env);
  const chatSetup = await loadChatConfig(process.env.WISSEL_INTEGRATIONS_PATH ?? "integrations.yaml");
  const chat = chatSetup.config ? slackAdapter(chatSetup.config, process.env) : undefined;
  // Hard limits are code plus this file, read once here: never from a
  // channel or a card (docs/SDD-coordinator.md §6).
  const hardLimits = await loadHardLimits(process.env.WISSEL_HARD_LIMITS_PATH ?? "hard-limits.yaml");
  console.log(tickets.provider ? `tickets: ${tickets.provider.id} (write-back ${tickets.provider.writeBack ? "on" : "off"})` : `tickets: off (${tickets.reason})`);

  // Can write-tier Bash run inside Claude Code's OS sandbox here? Probed
  // once (bubblewrap, socat, AppArmor userns); "unavailable" falls back
  // to the allowlist and is logged loudly below and on GET /version.
  // WISSEL_WRITE_SANDBOX=off turns it off. docs/SDD-write-tier-sandbox.md.
  const writeSandbox = await probeSandbox(undefined, writeSandboxTurnedOff(process.env));
  const writeSandboxDenyRead = [...harnessConfigDirs(harnesses.all().map((h) => h.env)), `${dbPath}*`];

  // Instance settings (docs/SDD-settings-tab.md §4.2): the environment is
  // read once, here, and wins over a stored value. Running work (§4.3) is
  // read from it live: createApp's sweep reads orchestrator,
  // executeWriteTier, autoChain, maxConcurrentTasks and
  // sweepSpendCeilingUsd on each pass (WISSEL_ORCHESTRATOR and friends,
  // all off or unlimited by default); reviewGuard, autoMerge and
  // parallelHint through the flag helpers (src/core/live-flags.ts);
  // remoteControl on each run. The "Make audio" step's Kokoro
  // (WISSEL_TTS_URL, WISSEL_TTS_VOICE; docs/SDD-ai-news-podcast.md §3.7)
  // and Ask's speaches (WISSEL_STT_URL, WISSEL_STT_MODEL,
  // WISSEL_STT_LANGUAGE; docs/SDD-wissel-app.md §3.5) are read from it on
  // each request. Background jobs and coordinator timers (memory
  // curation, auto-archive, model refresh, merge health, the PR watcher,
  // channel post and read, owner comments, the host guard) are
  // restartable in createApp: each follows its switch and interval live.
  // Memory injection is read on each run, the plan hold on each plan, the
  // host guard's thresholds on each reading.
  const instanceSettings = new InstanceSettings(board.db);
  setLiveFlags((key) => instanceSettings.get(key));
  setLiveSettings((key) => instanceSettings.get(key));
  // Undefined (falls back to DEFAULT_MEMORY_PATH, "memory/lessons.md"
  // relative to cwd) unless overridden — exists specifically so a test
  // fixture (see playwright.config.ts) can point this somewhere
  // disposable instead of writing into the real project file. Confirmed
  // live the hard way: an e2e run with this unset overwrote this
  // project's own real, git-committed memory/lessons.md with test
  // fixture content.
  const memoryPath = process.env.WISSEL_MEMORY_PATH;
  // On by default: every claude-cli card run gets a Remote Control
  // session (see CreateAppOptions.remoteControl). The `remoteControl`
  // setting, read on each run; WISSEL_REMOTE_CONTROL=0/false turns it off.
  const remoteControl = () => instanceSettings.get("remoteControl");

  // Where the model catalog refresh writes (start-up only, §2.2).
  const modelsCachePath = process.env.WISSEL_MODELS_CACHE_PATH;

  // Where the step's MP3s go: start-up only (§2.2).
  const audioDir = process.env.WISSEL_AUDIO_DIR || undefined;

  // e2e only (playwright.config.ts): Ask's concierge answers from a
  // checked-in script instead of `claude -p`, on its own one-harness pool
  // since nothing real runs (docs/SDD-wissel-app.md §4.2). Unset in real
  // use: the real ReadOnlyExecutor and harness pool.
  const conciergeScript = process.env.WISSEL_CONCIERGE_SCRIPT || undefined;
  const scripted = conciergeScript
    ? {
        conciergeExecutor: new ReadOnlyExecutor({ runner: await loadScriptedConciergeRunner(conciergeScript) }),
        conciergeHarnesses: HarnessPool.from([{ id: "claude", tool: "claude-cli", label: "Scripted concierge", enabled: true }]),
        conciergeHomeDir: join(tmpdir(), "wissel-concierge-script"),
      }
    : {};
  // e2e only (playwright.config.ts): the coordinator session runs the
  // stand-in `claude` on the PATH from a script, in a temp workspace
  // (docs/SDD-coordinator-session.md §6). Unset in real use.
  const scriptedSession = scriptedSessionDeps(process.env);
  // The coordinator session's token (docs/SDD-coordinator-session.md §4.2)
  // and, for the tmux host, the board its hooks post to
  // (docs/SDD-coordinator-tmux.md §4.2): this server, on loopback when it
  // listens there or everywhere. The session needs sign-in on, so without
  // it no token is minted.
  const hookHost = bind.hostname === "0.0.0.0" || bind.hostname === "::" ? "127.0.0.1" : bind.hostname.includes(":") ? `[${bind.hostname}]` : bind.hostname;
  const sessionDeps: Partial<CoordinatorSessionDeps> = {
    ...(signInMode === "tokens"
      ? {
          credentials: coordinatorCredentials(identity, process.env.WISSEL_PUBLIC_URL ?? `http://localhost:${port}`),
          revokeCredentials: (workstreamId: string) => identity.revokeCoordinatorToken(workstreamId),
        }
      : {}),
    ...scriptedSession,
    // e2e: the scripted session's own tmux socket, with this board's hooks.
    tmux: { ...scriptedSession?.tmux, boardUrl: `http://${hookHost}:${port}` },
  };

  const app = createApp(board, registry, telemetry, {
      authorization: { log: authorizationLog, principalFor, policy, permitted: wasPermitted },
      // With sign-in on, each card run gets an agent principal and a
      // token that reaches only its card (§4.8). Without sign-in nothing
      // checks tokens, so none is issued.
      ...(signInMode === "tokens"
        ? {
            cardCredentials: (task: TaskCard) => {
              const t = identity.issueCardToken(task.id, task.title);
              return { env: { WISSEL_TOKEN: t.secret, WISSEL_CARD_ID: task.id, WISSEL_API_URL: (process.env.WISSEL_PUBLIC_URL ?? `http://localhost:${port}`).replace(/\/$/, "") }, revoke: () => identity.revokeCardToken(t.principalId) };
            },
          }
        : {}),
      ...(chat ? { chat } : {}),
      hardLimits,
      backgroundTimers: process.env.WISSEL_PR_WATCH !== "0",
      harnesses,
      harnessesPath,
      mcpServers,
      mcpServersPath,
      tickets,
      memoryPath,
      remoteControl,
      writeSandbox,
      writeSandboxDenyRead,
      modelsCachePath,
      instanceSettings,
      audioDir,
      schedulesEnabled: true,
      ...scripted,
      coordinatorSessionDeps: sessionDeps,
    });
  const sessionHostForTerminal = app.sessionHost;
  // The browser terminal (docs/SDD-coordinator-tmux.md §4.7): its own door,
  // in front of the sign-in one, since its token comes in the first
  // websocket message rather than on the request.
  const terminals = terminalSockets({
    mode: signInMode,
    identity,
    grants,
    log: authorizationLog,
    policy,
    ...(process.env.WISSEL_PUBLIC_URL ? { publicUrl: process.env.WISSEL_PUBLIC_URL } : {}),
    bridge: new TerminalBridge(sessionHostForTerminal?.tmux.tmux ?? new Tmux()),
    sessions: {
      exists: (id) => placeWorkstreams.get(id) !== undefined,
      sessionName: (id) => {
        const row = sessionHostForTerminal?.row(id);
        return row?.host === "tmux" ? row.tmuxSession : undefined;
      },
      whyNoSession: (id) => noTerminalReason(placeWorkstreams.get(id)?.coordinator?.host, sessionHostForTerminal?.row(id)),
      record: (id, entry) => sessionHostForTerminal?.record(id, entry),
    },
  });
  const stack = withSignIn(withAuthorizationRecords(withPermissions(withIdentityRoutes(app, identity, grants, async (principalId, handle) => {
      // Leavers stop and ask (src/services/leavers.ts).
      const out = await stopCardsOf(board, principalId, new Date());
      const task = leaverTask(handle, out);
      if (task) await new OwnerTaskStore(board.db, board).create({ ...task, blocks: [] });
      return task ? `${out.held.length} held, ${out.running.length} still running; an owner task lists them` : undefined;
    }), { grants, placeOf }), authorizationLog, { principalFor, policy, onCardCreated: (id, principalId) => board.attribute(id, principalId) }), { mode: signInMode, identity, secure: (process.env.WISSEL_PUBLIC_URL ?? "").startsWith("https://") });

  // In front of everything, the terminal socket included: refuses other
  // sites' requests, which single-owner mode would take as the owner's.
  const guard = requestGuard({
    bindHostname: bind.hostname,
    ...(process.env.WISSEL_PUBLIC_URL ? { publicUrl: process.env.WISSEL_PUBLIC_URL } : {}),
  });

  Bun.serve<TerminalSocketData>({
    port,
    hostname: bind.hostname,
    fetch: (req, server) => {
      const refused = guard(req);
      if (refused) return refused;
      const t = terminals.handle(req, server);
      if (t === "upgraded") return undefined;
      return t ?? stack(req);
    },
    // The one websocket: GET /workstreams/:id/session/terminal.
    websocket: terminals.websocket,
  });
  if (signInMode === "tokens") {
    console.log("sign-in: on (WISSEL_AUTH=tokens); every request needs a session or an API token");
    // The owner's first sign-in: printed, never stored as a secret (only
    // its hash is), single use, 15 minutes.
    if (!identity.ownerHasAccess()) {
      const base = (process.env.WISSEL_PUBLIC_URL ?? `http://${isLoopback(bind.hostname) || bind.hostname === "0.0.0.0" ? "localhost" : bind.hostname}:${port}`).replace(/\/$/, "");
      console.log(`sign-in: open ${base}/auth/bootstrap/${identity.issueBootstrap()} within 15 minutes to sign in as the owner (works once)`);
    }
  }
  if (conciergeScript) console.log(`ask: scripted concierge from ${conciergeScript} (WISSEL_CONCIERGE_SCRIPT), no model calls`);
  console.log(`wissel board api on ${bind.hostname}:${port} (db: ${dbPath})`);
  // "Off" is the supervisor setup check's warning line below.
  const supervisor = detectSupervisor(process.env);
  if (supervisor) console.log(`restart when idle: available (supervisor: ${supervisor})`);
  if (bind.open) console.error(bind.warning);
  const v = getVersionInfo();
  console.log(`version: ${v.commitShort}${v.dirty ? "+dirty" : ""} (${v.branch})`);
  // The setup checks (docs/SDD-first-users.md §3.2): one line per Missing
  // or Warning check (the sandbox's among them, with the verdict probed
  // above), and the "can't run any card" owner task raised or cleared.
  // In the background, so a slow `gh auth status` doesn't hold start-up.
  void runSetupChecks(realSetupProbes({ root: REPO_ROOT, harnessesPath, sandbox: async () => writeSandbox }))
    .then(async (checks) => {
      for (const { line, missing } of setupStartupLines(checks)) (missing ? console.error : console.log)(line);
      if (!checks.some((c) => c.state !== "ok")) console.log("setup: every check is OK");
      await syncSetupOwnerTask(new OwnerTaskStore(board.db, board), checks);
    })
    .catch((e) => console.error(`setup checks: ${(e as Error).message}`));
  console.log(
    instanceSettings.get("orchestrator")
      ? `wissel orchestrator running${instanceSettings.get("executeWriteTier") ? " — executing write-tier work locally, no agetor handoff" : ""}`
      : instanceSettings.get("autoChain")
        ? "wissel auto chain on: reviews and review-requested reworks run on their own (write tier included); every other card waits for Run"
        : "wissel orchestrator not started — turn it on in Setup > Settings (or WISSEL_ORCHESTRATOR=1) to route tasks automatically",
  );
  console.log(
    harnesses.all().length
      ? `harnesses: ${harnesses.all().map((h) => (h.enabled ? h.id : `${h.id} (disabled: not authenticated here)`)).join(", ")}`
      : "no harnesses.yaml found — running with no named harness (ambient environment only)",
  );
  console.log(
    mcpServers.all().length
      ? `mcp servers: ${mcpServers.all().map((s) => (s.enabled ? s.id : `${s.id} (disabled${s.disabledReason ? `: ${s.disabledReason}` : ""})`)).join(", ")}`
      : "no mcp-servers.yaml found — running with no MCP servers registered",
  );
  console.log(
    instanceSettings.get("memoryCuration")
      ? `memory curation scheduled every ${instanceSettings.get("memoryIntervalHours")}h (Settings or WISSEL_MEMORY_CURATION)`
      : "memory curation not started — turn it on in Setup > Settings (or WISSEL_MEMORY_CURATION=1) to let wissel learn from its own session history",
  );
  console.log(
    remoteControl()
      ? "remote control on: every claude card run is a claude.ai/code session you can follow (WISSEL_REMOTE_CONTROL=0 turns it off)"
      : "remote control off: card runs are not visible in claude.ai/code (WISSEL_REMOTE_CONTROL=0)",
  );
  console.log(
    instanceSettings.get("memoryInjection")
      ? "memory injection on: lessons are folded into every agent prompt (Settings or WISSEL_MEMORY_INJECTION)"
      : "memory injection off: lessons are curated but not added to agent prompts (turn it on in Setup > Settings, or WISSEL_MEMORY_INJECTION=1)",
  );
  console.log(
    instanceSettings.get("autoArchive")
      ? `auto-archive checking every ${instanceSettings.get("archiveCheckIntervalHours")}h for done tasks 24h+ past doneAt (Settings or WISSEL_AUTO_ARCHIVE)`
      : "auto-archive not started — turn it on in Setup > Settings (or WISSEL_AUTO_ARCHIVE=1) to archive done tasks automatically after 24h",
  );
  console.log(
    instanceSettings.get("modelRefresh")
      ? `model catalog refreshing every ${instanceSettings.get("modelRefreshIntervalHours")}h into ${modelsCachePath ?? join(homedir(), ".wissel", "models-cache.json")} (Settings or WISSEL_MODEL_REFRESH)`
      : "model catalog refresh not started — turn it on in Setup > Settings (or WISSEL_MODEL_REFRESH=1) to refresh known model lists daily",
  );
  console.log(
    instanceSettings.get("mergeHealth")
      ? `merge-health checking every ${instanceSettings.get("mergeHealthIntervalHours")}h for repos left mid-merge (Settings or WISSEL_MERGE_HEALTH)`
      : "merge-health checking not started — turn it on in Setup > Settings (or WISSEL_MERGE_HEALTH=1) to surface repos left mid-merge on the board",
  );
  console.log(
    `pipeline audio: Kokoro TTS at ${instanceSettings.get("ttsUrl")} (voice ${instanceSettings.get("ttsVoice")}), MP3s in ${audioDir ?? defaultAudioDir()} (Settings or WISSEL_TTS_URL, WISSEL_TTS_VOICE; WISSEL_AUDIO_DIR)`,
  );
  const sttLanguage = instanceSettings.get("sttLanguage");
  console.log(
    `voice notes: speech to text at ${instanceSettings.get("sttUrl")} (model ${instanceSettings.get("sttModel")}${sttLanguage ? `, language ${sttLanguage}` : ""}) (Settings or WISSEL_STT_URL, WISSEL_STT_MODEL, WISSEL_STT_LANGUAGE)`,
  );
}
