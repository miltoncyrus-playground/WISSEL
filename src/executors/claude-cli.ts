import type { AgentDef, McpApprovalRequest, PipelineHandoff, ReviewVerdict, RunUsage, SubtaskPlanItem, TaskCard, TaskResult } from "../core/types.ts";
import type { McpServerPool } from "../core/mcp-server-pool.ts";
import { buildAgentPrompt, parallelHintOn } from "../core/prompt.ts";
import type { Verification } from "../core/verification.ts";
import { DEFAULT_MEMORY_PATH, readMemoryLessons } from "../services/memory.ts";
import { parseReviewVerdict } from "./parse-review-verdict.ts";
import { summarizeDenials } from "../core/permission-denials.ts";
import { parseSubtaskPlan } from "./parse-subtask-plan.ts";
import { decisionKindOf, parseDecision, type DecisionOutput } from "../services/decisions.ts";
import { parsePipelineHandoff } from "./parse-pipeline-handoff.ts";
import { isUsageLimitText, parseSessionLimitReset } from "./parse-session-limit-reset.ts";
import { buildMcpConfigJson, mcpAllowedToolNames, mcpServerEnvOverrides, resolveMcpGrants, splitGrantsByTrust } from "./mcp-config.ts";
import { parseMcpCalls } from "./parse-mcp-calls.ts";
import { resolveScratchWorkspace } from "../services/scratch-workspace.ts";
import { mcpApprovalRequestBlockPresent, parseMcpApprovalRequest } from "./parse-mcp-approval-request.ts";
import { trackChild } from "./child-processes.ts";
import type { SandboxState } from "./sandbox.ts";

/** A retriable 429's reset time must be within this window of "now" —
 *  parseSessionLimitReset can in principle only ever return same-day or
 *  next-day (it rolls forward exactly once), so this is defense in
 *  depth against a future change to that parser silently widening the
 *  window, not a case reachable today. Guards against ever scheduling a
 *  near-infinite wait off a misparsed timestamp. */
const MAX_RETRY_DELAY_MS = 24 * 60 * 60 * 1000;

export interface CommandResult {
  stdout: string;
  stderr: string;
  exitCode: number;
}

/** Injectable so tests never spawn a real process or spend a real token.
 *  `env`, when given, is a harness's account/config overrides — merged
 *  over the ambient environment by the runner, never a full replacement
 *  (dropping PATH etc. would break the spawn entirely). `onChunk`, when
 *  given, fires synchronously once per parsed JSONL line as stdout
 *  streams in (in order) — see docs/SDD-live-task-output.md §3.1. It's
 *  purely an observability tap: `stdout` on the resolved CommandResult
 *  is still the full accumulated text either way, so a caller that
 *  never passes onChunk sees byte-for-byte the same behavior as before
 *  streaming existed. `stdin`, when given, is written to the spawned
 *  process's stdin and the pipe is closed before its exit is awaited —
 *  see runClaude's own `cmd` construction for why the prompt is piped in
 *  this way rather than passed as an argv element: a long prompt (e.g.
 *  memory-curator's, which grows with session volume) can exceed the
 *  kernel's posix_spawn argv size limit (ARG_MAX), crashing the spawn
 *  with E2BIG — confirmed live in production. Undefined (every caller
 *  before this option existed, and every git/worktree command this same
 *  CommandRunner type also serves) means no stdin is written at all —
 *  byte-identical to before this option existed. */
export type CommandRunner = (
  cmd: string[],
  opts: { cwd: string; env?: Record<string, string>; onChunk?: (line: unknown) => void; stdin?: string },
) => Promise<CommandResult>;

/** A failed run's reason, the real one first: claude's own result text
 *  (e.g. "You're out of usage credits"), then what it printed as errors
 *  or warnings, then raw output it couldn't be parsed from. Before this a
 *  warning on stderr hid the result's message from the card. */
export function failureText(result: string | undefined, stderr: string, stdout: string): string {
  const parts = [result, stderr, stdout].map((s) => (s ?? "").trim()).filter(Boolean);
  return [...new Set(parts)].join(" · ") || "(no output)";
}

export async function runViaBun(
  cmd: string[],
  opts: { cwd: string; env?: Record<string, string>; onChunk?: (line: unknown) => void; stdin?: string },
): Promise<CommandResult> {
  const proc = Bun.spawn(cmd, {
    cwd: opts.cwd,
    env: opts.env ? { ...process.env, ...opts.env } : undefined,
    stdin: opts.stdin !== undefined ? "pipe" : undefined,
    stdout: "pipe",
    stderr: "pipe",
  });
  // Tracked until it exits, so a server shutdown can stop it instead of
  // orphaning it — see src/executors/child-processes.ts.
  const tracked = trackChild(proc, cmd, opts.cwd);
  if (opts.stdin !== undefined) {
    proc.stdin.write(opts.stdin);
    await proc.stdin.end();
  }
  const [stdout, stderr, exitCode] = await Promise.all([
    opts.onChunk ? readStreamingText(proc.stdout, opts.onChunk) : new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  // Killed by our own shutdown: never resolve. A resolved 143 would let
  // the executor record a "failed" result in the moment before exit,
  // when the run didn't fail, the server stopped. Leaving the task at
  // "running" is what lets crash recovery requeue it on the next start.
  if (tracked.killedForShutdown) return new Promise<never>(() => {});
  return { stdout, stderr, exitCode };
}

/**
 * Reads a subprocess's stdout incrementally, splitting on newlines as
 * chunks arrive and JSON-parsing each complete line — firing `onChunk`
 * for each one, in order, as soon as it's available, rather than
 * waiting for the process to exit. Still returns the exact same full
 * text a buffered `new Response(stream).text()` read would have
 * returned (see runViaBun's own doc comment), so the caller's existing
 * end-of-run parsing is unaffected by *how* the bytes were read.
 *
 * A line that fails to JSON.parse is skipped, not thrown — same
 * tolerant-of-a-bad-line discipline codex-cli.ts's parseJsonl already
 * uses, since a partial/garbled line from a still-writing subprocess is
 * expected, not exceptional.
 */
async function readStreamingText(stream: ReadableStream<Uint8Array>, onChunk: (line: unknown) => void): Promise<string> {
  const reader = stream.getReader();
  const decoder = new TextDecoder();
  let full = "";
  let buffer = "";

  function consumeLine(line: string): void {
    const trimmed = line.trim();
    if (!trimmed) return;
    try {
      onChunk(JSON.parse(trimmed));
    } catch {
      // tolerated — see doc comment above.
    }
  }

  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    const text = decoder.decode(value, { stream: true });
    full += text;
    buffer += text;
    let idx: number;
    while ((idx = buffer.indexOf("\n")) !== -1) {
      consumeLine(buffer.slice(0, idx));
      buffer = buffer.slice(idx + 1);
    }
  }
  full += decoder.decode();
  consumeLine(buffer);
  return full;
}

/**
 * Isolates the line of a (possibly multi-line, streamed JSONL) stdout
 * blob that carries the terminal `type: "result"` object. Under
 * non-streaming `--output-format json`, stdout is exactly one line, so
 * this returns the whole string unchanged (see
 * docs/SDD-live-task-output.md §3.1's "the exact same input" claim).
 *
 * Under `stream-json` the result object is NOT always the last line —
 * confirmed live (reviewer task 0d8a648c, 2026-10-04): a session that
 * still had a background Bash task when it hit a 429 emitted
 * `background_tasks_changed` / `task_updated` / `task_notification`
 * system lines *after* the result. Parsing only the last line then
 * yielded a `type: "system"` object with no `api_error_status`, so the
 * 429 skipped scheduleRetry and stranded the task on `failed`. So this
 * scans backward for the last line that parses as `type: "result"`.
 *
 * Falls back to the last non-blank line when no result line exists,
 * and to `text` itself, untrimmed, when there's no non-blank line at
 * all — preserves the exact JSON.parse error callers already see for
 * truncated or empty stdout.
 */
function resultLine(text: string): string {
  const lines = text.split("\n");
  let lastNonBlank: string | undefined;
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i]!;
    if (line.trim() === "") continue;
    lastNonBlank ??= line;
    try {
      if ((JSON.parse(line) as { type?: unknown })?.type === "result") return line;
    } catch {
      // not JSON (or a partial line) — keep scanning
    }
  }
  return lastNonBlank ?? text;
}

interface ClaudeResultJson {
  type: string;
  subtype: string;
  is_error: boolean;
  result?: string;
  permission_denials?: unknown[];
  total_cost_usd?: number;
  /** Present on a 429 session-limit failure — confirmed live (a real
   *  hit mid-pipeline). Absent on every other result shape. */
  api_error_status?: number;
  /** Already present on the same `--output-format json` object
   *  runClaude has always parsed — confirmed live, no format switch
   *  needed (see docs/SDD-subagent-visibility.md §2). */
  subagent_stats?: { spawned: number; failed: number; by_type: Record<string, number> };
  /** Confirmed live (claude 2.1.290): on every result, success or 429. */
  session_id?: string;
  num_turns?: number;
  usage?: { input_tokens?: number; cache_read_input_tokens?: number; cache_creation_input_tokens?: number; output_tokens?: number };
}

/** RunUsage from a parsed result JSON; undefined when it has no `usage`. */
export function runUsageFrom(parsed: { usage?: ClaudeResultJson["usage"]; num_turns?: number } | undefined): RunUsage | undefined {
  const u = parsed?.usage;
  if (!u || typeof u !== "object") return undefined;
  const n = (v: unknown) => (typeof v === "number" && Number.isFinite(v) ? v : 0);
  return {
    inputTokens: n(u.input_tokens),
    cacheReadTokens: n(u.cache_read_input_tokens),
    cacheWriteTokens: n(u.cache_creation_input_tokens),
    outputTokens: n(u.output_tokens),
    ...(typeof parsed?.num_turns === "number" ? { turns: parsed.num_turns } : {}),
  };
}

/** What a resumed run is told. The original prompt, with its output
 *  contract, is already in the conversation being resumed. */
export const RESUME_PROMPT =
  "You were stopped partway through this task by a usage limit, which has now reset. Carry on from where you stopped: your earlier work is still in the working directory. Don't redo finished steps. End with the same final output the task asked for.";

/** request_id of the one control request runClaude sends when
 *  `remoteControl` is on; parseRemoteControlResponse matches on it. */
export const REMOTE_CONTROL_REQUEST_ID = "wissel-remote-control";

/** The name a card's session shows under in claude.ai/code. */
export function remoteControlSessionName(task: Pick<TaskCard, "title">): string {
  const name = `wissel: ${task.title}`;
  return name.length > 80 ? `${name.slice(0, 79)}…` : name;
}

/**
 * stdin for a run with Remote Control on: `--input-format stream-json`
 * lines, the `remote_control` control request first and the prompt as
 * one user message after it. Confirmed live (claude 2.1.296,
 * 2026-10-12): `claude -p` ignores `--remote-control` and the
 * `remoteControlAtStartup` setting, but answers this request with a
 * session_url and keeps the bridge connected for the whole run, also
 * when stdin closes right after these two lines, with `--resume`, and
 * on both harness accounts.
 */
export function remoteControlStdin(prompt: string, name: string): string {
  return `${remoteControlRequestLine(name)}${userTurnLine(prompt)}`;
}

/** The `remote_control` control request as one stream-json stdin line.
 *  Shared with the coordinator session host, which sends it before its
 *  briefing (src/services/coordinator-session.ts). */
export function remoteControlRequestLine(name: string): string {
  return `${JSON.stringify({ type: "control_request", request_id: REMOTE_CONTROL_REQUEST_ID, request: { subtype: "remote_control", enabled: true, name } })}\n`;
}

/** One user turn as one stream-json stdin line. */
export function userTurnLine(text: string): string {
  return `${JSON.stringify({ type: "user", message: { role: "user", content: text } })}\n`;
}

/**
 * The answer to runClaude's remote_control request, from a run's
 * stream-json stdout: the claude.ai session URL, the refusal message,
 * or undefined when no answer arrived (the run died first).
 */
export function parseRemoteControlResponse(stdout: string): { sessionUrl: string } | { error: string } | undefined {
  for (const line of stdout.split("\n")) {
    if (!line.includes(REMOTE_CONTROL_REQUEST_ID)) continue;
    let parsed: { type?: unknown; response?: { subtype?: unknown; request_id?: unknown; error?: unknown; response?: { session_url?: unknown } } };
    try {
      parsed = JSON.parse(line);
    } catch {
      continue;
    }
    const r = parsed.response;
    if (parsed.type !== "control_response" || r?.request_id !== REMOTE_CONTROL_REQUEST_ID) continue;
    if (r.subtype === "success" && typeof r.response?.session_url === "string") return { sessionUrl: r.response.session_url };
    return { error: typeof r.error === "string" && r.error ? r.error : "remote_control request was not accepted" };
  }
  return undefined;
}

/** claude's message when `--resume` names a session it can't find
 *  (another harness's config dir, or cleaned up). Confirmed live,
 *  claude 2.1.290: exit 1, "No conversation found with session ID: <id>". */
const SESSION_NOT_FOUND = /No conversation found with session ID/i;

export type PermissionMode = "plan" | "acceptEdits" | "bypassPermissions";

export interface RunClaudeOptions {
  runner: CommandRunner;
  task: TaskCard;
  agent: AgentDef;
  /** "plan" for read-only (claude's own read-only enforcement — see
   *  ReadOnlyExecutor); "acceptEdits" auto-accepts file edits but still
   *  gates anything riskier (e.g. Bash), which shows up as a permission
   *  denial in the result rather than silently going through — see
   *  WriteExecutor. */
  permissionMode: PermissionMode;
  /** Omitted lets claude use its own default (the house rule is "best
   *  available model", which is already the local default — never
   *  silently downgrade here). */
  model?: string;
  /** Passed straight through as `--allowedTools`. Real write-tier
   *  results this session repeatedly self-reported "no Bash access
   *  under acceptEdits," which motivated this option — but a direct,
   *  isolated smoke test (see docs/SDD-pipeline-automation.md §3.4's
   *  own verification notes) found `acceptEdits` alone already permits
   *  at least some Bash calls with no allowlist at all (a bare `whoami`
   *  ran unprompted); a path-restricted command (`cat` on a file
   *  outside the worktree) was correctly denied either way. What this
   *  option empirically, verifiably does: guarantees the exact listed
   *  command(s) run every time, instead of implementer's Bash access
   *  being whatever acceptEdits' own (evidently inconsistent, possibly
   *  identity/harness-dependent) heuristics happen to allow that run —
   *  confirmed live: with this set to `["Bash(bun test:*)", "Bash(bun
   *  run typecheck:*)"]`, an implementer run caught and fixed a real
   *  seeded bug via its own `bun test` output before reporting done.
   *  Undefined means no allowlist is passed — same as today. */
  allowedTools?: string[];
  /** This run's agent-declared MCP grants (see AgentDef.mcpAccess's own
   *  doc comment) — resolved against `mcpServers` below into the exact
   *  server+tool pairs this invocation builds `--mcp-config` for and
   *  extends `--allowedTools` with. Undefined/empty (every agent in
   *  agents/manifest.yaml today), or no `mcpServers` pool given, means
   *  zero MCP config is built — byte-for-byte identical argv to before
   *  this option existed. See docs/SDD-mcp-orchestration.md §3.2 and
   *  resolveMcpGrants (mcp-config.ts), which does the actual resolution. */
  mcpAccess?: AgentDef["mcpAccess"];
  /** The live MCP server registry `mcpAccess` above is resolved
   *  against — a grant naming a server not in this pool (or disabled in
   *  it) is silently dropped, never built into the invocation. Undefined
   *  means "no pool wired up," identical in effect to `mcpAccess` itself
   *  being undefined. */
  mcpServers?: McpServerPool;
  /** When true, every grant resolved out of `mcpAccess` above is treated
   *  as `auto` for this one invocation, regardless of the tool's own
   *  trust tier declared on the server (McpServer.tools[].trust) —
   *  `splitGrantsByTrust` is skipped entirely. This is NOT a general
   *  escape hatch: the only caller that ever sets it true is a
   *  human-approved MCP follow-up task (see `POST
   *  /tasks/:id/mcp-approval/approve`, src/api/server.ts), identified by
   *  `task.mcpAccessOverride` being set — readonly.ts/write.ts pass
   *  `mcpAccessPreApproved: task.mcpAccessOverride !== undefined`. That
   *  override is itself scoped by the approve endpoint to EXACTLY the
   *  one server+tool a human just signed off on, so "treat every grant
   *  in this call as auto" and "treat exactly that one approved pair as
   *  auto" are the same statement for this call. An agent's own regular
   *  `agent.mcpAccess` (the `task.mcpAccessOverride` is undefined case)
   *  never sets this true, so the trust gate on an agent's own declared
   *  grants is never weakened — only the narrow, human-approved
   *  follow-up bypasses it. Without this, the follow-up's one approved
   *  call would re-resolve against the server's still-approval-required
   *  declaration and land right back in `pendingApproval`, producing an
   *  approval request that can never actually execute — an infinite
   *  "approve again" loop caught in review. Undefined/false (every call
   *  before this option existed) is byte-identical to today. */
  mcpAccessPreApproved?: boolean;
  /** The picked harness's env overrides, passed to the runner. Undefined
   *  when no harness was picked — identical to wissel's behavior before
   *  harnesses existed. Either way, runClaude always additionally forces
   *  ANTHROPIC_API_KEY/ANTHROPIC_AUTH_TOKEN empty before spawning — see
   *  the comment in runClaude itself. */
  env?: Record<string, string>;
  /** Path to the global memory/lessons.md file. Defaults to the repo-root
   *  "memory/lessons.md" path; overridable so tests never depend on
   *  whatever's actually on disk. Only actually read when `injectMemory`
   *  is true — see that option's own doc comment. */
  memoryPath?: string;
  /** Gates whether `memoryPath` is read and folded into the prompt at all
   *  (see buildAgentPrompt, docs/SDD-memory-injection-toggle.md §3.2).
   *  Defaults to **false** — memory curation (the scheduler, the
   *  curator's own dispatch, `writeMemoryLessons`) keeps running
   *  regardless of this flag; this only controls whether the result ever
   *  reaches an agent's prompt. Every caller threads this through
   *  explicitly from `WISSEL_MEMORY_INJECTION` (src/api/server.ts
   *  bootstrap) down through its executor's own constructor option of
   *  the same name — never read from `process.env` here. */
  injectMemory?: boolean;
  /** Fires once per parsed JSONL line, in order, as claude's stdout
   *  streams in — see docs/SDD-live-task-output.md §3.1/§3.2. When
   *  given, the spawned command switches from `--output-format json` to
   *  `--output-format stream-json --include-partial-messages --verbose`
   *  (live-confirmed: `--verbose` is required for `--print
   *  --output-format stream-json` to actually emit the intermediate
   *  `stream_event` lines rather than just the final result). The final
   *  `TaskResult` this function returns is unaffected either way — see
   *  resultLine's own doc comment. Omitted (the default) keeps
   *  today's exact buffered-json behavior, byte for byte. */
  onChunk?: (line: unknown) => void;
  /** Where a repo-less task's scratch workspace lives, passed straight
   *  through to resolveScratchWorkspace — injectable so tests never
   *  touch the real $HOME. Only ever consulted when `task.repo` is
   *  undefined (see the `cwd` resolution below); WriteExecutor always
   *  hands this function a task whose `repo` is already its worktree
   *  path, so this option has zero effect on a write-tier run. */
  homeDir?: string;
  /** Passed straight through as `--add-dir` — grants the spawned
   *  subprocess file/Bash access to directories beyond its own `cwd`,
   *  which `claude`'s own sandbox otherwise denies (confirmed live, see
   *  docs/SDD-pipeline-automation.md's Subtask 3 smoke-test notes).
   *  Undefined/empty means no `--add-dir` at all — byte-identical argv
   *  to before this option existed. See TaskCard.extraAllowedDirs for
   *  the one caller that sets this. */
  addDir?: string[];
  /** Turns on Remote Control for this run, so it can be watched and
   *  steered from claude.ai/code or the Claude app (named per
   *  remoteControlSessionName). Switches the run to `--input-format
   *  stream-json` (see remoteControlStdin) and therefore to stream-json
   *  output. The session URL lands on TaskResult.remoteSessionUrl and,
   *  as the control_response line, in the live output. A refused
   *  request never fails the run: it is logged and the run goes on.
   *  Undefined/false keeps the plain-stdin command line. Threaded from
   *  WISSEL_REMOTE_CONTROL by src/api/server.ts, never read from
   *  process.env here. */
  remoteControl?: boolean;
  /** Passed as `--settings <json>`, the CLI settings scope (a repo's
   *  .claude/settings.json can't loosen what it locks). WriteExecutor
   *  sets it to the Bash sandbox settings (src/executors/sandbox.ts).
   *  Undefined means no `--settings` at all. */
  settings?: Record<string, unknown>;
  /** Recorded on the result (TaskResult.sandbox) for telemetry.
   *  Undefined reads as "off": no sandbox was asked for. */
  sandbox?: SandboxState;
  /** The project's verification setting, passed straight through to
   *  buildAgentPrompt's option of the same name (see its doc comment):
   *  the commands a write-tier contract's tokens render. WriteExecutor
   *  looks it up from `task.repo`; undefined (no setting, or a readonly
   *  run) renders the Bun defaults, byte-identical to before. */
  verification?: Pick<Verification, "commands">;
}

/**
 * Shared plumbing for every headless `claude -p` invocation, read-only
 * or write: build the command, spawn it, parse its `--output-format
 * json` response into a TaskResult. The only thing that differs between
 * tiers is `--permission-mode`, which the caller picks.
 */
export async function runClaude(opts: RunClaudeOptions): Promise<TaskResult> {
  const {
    runner,
    task,
    agent,
    permissionMode,
    model,
    env,
    allowedTools,
    memoryPath,
    injectMemory,
    onChunk,
    mcpAccess,
    mcpServers,
    homeDir,
    mcpAccessPreApproved,
    addDir,
    remoteControl,
    settings,
    verification,
  } = opts;
  const sandbox: SandboxState = opts.sandbox ?? "off";
  const memory = injectMemory ? await readMemoryLessons(memoryPath ?? DEFAULT_MEMORY_PATH) : undefined;

  // Resolving against the pool happens once, up front — every other MCP
  // decision below (the --mcp-config payload, the --allowedTools
  // additions, whether to force streaming, how mcpCalls gets parsed) is
  // deterministic off this same `grants` list. `[]` for an agent with no
  // mcpAccess (or nothing in it that resolves) is the single source of
  // truth for "behave exactly like before this field existed."
  const grants = resolveMcpGrants(mcpAccess, mcpServers);

  // Per-tool trust-tier split (docs/SDD-mcp-orchestration.md §3.5) — an
  // `approval-required` tool is NEVER built into --mcp-config/
  // --allowedTools below, regardless of what `mcpAccess` declared; only
  // `auto` ever reaches the real invocation. `pendingApproval` instead
  // only reaches the agent's prompt, as a named "this exists but is
  // blocked" instruction (see buildAgentPrompt's pendingMcpApprovalTools
  // option) — `[]` for every agent with zero approval-required grants
  // (today: every agent, since mcp-servers.yaml has no real entries yet)
  // is the single source of truth for "no prompt change, no behavior
  // change from before this subtask existed."
  //
  // `mcpAccessPreApproved` (see its own doc comment above) short-circuits
  // the split entirely for a human-approved follow-up run: every
  // resolved grant becomes `auto`, none becomes `pendingApproval`. This
  // is what lets the one approved server+tool actually reach
  // --allowedTools/--mcp-config instead of re-landing in
  // pendingApproval and re-triggering another approval request forever.
  const { auto, pendingApproval } = mcpAccessPreApproved ? { auto: grants, pendingApproval: [] } : splitGrantsByTrust(grants);
  const pendingMcpApprovalTools = pendingApproval.flatMap((g) => g.tools.map((tool) => ({ server: g.server.id, tool })));

  // A run a session limit cut off resumes its own conversation
  // (TaskCard.resumeSessionId) rather than starting over: the first
  // attempt's reads and reasoning were already paid for.
  const resumeId = task.resumeSessionId;
  const prompt = resumeId
    ? RESUME_PROMPT
    : buildAgentPrompt(task, agent, memory, {
        planMode: permissionMode === "plan",
        pendingMcpApprovalTools: pendingMcpApprovalTools.length > 0 ? pendingMcpApprovalTools : undefined,
        verification,
        parallelHint: parallelHintOn(),
      });

  const mcpConfig = buildMcpConfigJson(auto);

  // Streaming is forced on whenever there are MCP grants to capture a
  // transcript for, even if the caller never asked for live display —
  // mcpCalls can only be parsed out of the stream-json tool-call/
  // tool-result events (see parseMcpCalls), which the non-streaming
  // `--output-format json` response never carries. Keyed off `auto`, not
  // the full `grants` list: a pending-approval-only grant can never
  // produce a real tool_use event (its tool is never in --allowedTools),
  // so there's nothing streaming would ever let parseMcpCalls capture
  // for it. An agent with no auto grants is completely unaffected:
  // streaming still only turns on when the caller passes onChunk,
  // exactly as before.
  // Remote Control needs stream-json input, which claude only accepts
  // with stream-json output.
  const useStreaming = Boolean(onChunk) || auto.length > 0 || Boolean(remoteControl);
  // `prompt` is deliberately never an argv element — see CommandRunner's
  // own `stdin` doc comment for the confirmed-live E2BIG this avoids.
  // Confirmed empirically: `claude -p` with no positional prompt argument
  // reads the prompt from stdin instead, producing the identical result.
  const cmd = ["claude", "-p", "--output-format", useStreaming ? "stream-json" : "json", "--permission-mode", permissionMode];
  if (useStreaming) cmd.push("--include-partial-messages", "--verbose");
  if (remoteControl) cmd.push("--input-format", "stream-json");
  if (resumeId) cmd.push("--resume", resumeId);
  if (model) cmd.push("--model", model);
  if (mcpConfig) cmd.push("--mcp-config", JSON.stringify(mcpConfig), "--strict-mcp-config");
  const combinedAllowedTools = [...(allowedTools ?? []), ...mcpAllowedToolNames(auto)];
  if (combinedAllowedTools.length > 0) cmd.push("--allowedTools", ...combinedAllowedTools);
  if (addDir && addDir.length > 0) cmd.push("--add-dir", ...addDir);
  if (settings) cmd.push("--settings", JSON.stringify(settings));

  // Always force these two empty, harness or no harness — confirmed
  // live (not just for the auth-status probe): an ambient
  // ANTHROPIC_API_KEY set for the separate anthropic-api harness makes
  // claude treat it as the active identity, overriding the intended
  // CLAUDE_CONFIG_DIR-based claude.ai login regardless of CLAUDE_CONFIG_DIR
  // itself — the run fails outright ("connectors are disabled..."), not
  // just a cosmetic warning. harness-discovery.ts's checkClaudeCliAuth
  // already scrubs these two for its own probe; this was the real
  // execution path that was missing the same guard until a live pipeline
  // run hit it for real.
  //
  // mcpServerEnvOverrides merges in before the two forced-empty vars so
  // nothing an MCP server declares can ever override them — same
  // last-wins ordering, same reasoning.
  const scopedEnv = { ...(env ?? {}), ...mcpServerEnvOverrides(auto), ANTHROPIC_API_KEY: "", ANTHROPIC_AUTH_TOKEN: "" };

  // A write-tier run always arrives here with `task.repo` already set to
  // its worktree path (see WriteExecutor/CodexWriteExecutor), so this
  // fallback only ever triggers for a repo-less readonly task — see
  // TaskCard.repo's own doc comment and docs/SDD-mcp-orchestration.md
  // §3.3/§4 (Subtask 5).
  const cwd = task.repo ?? (await resolveScratchWorkspace(task.id, homeDir));

  let cmdResult: CommandResult;
  try {
    const stdin = remoteControl ? remoteControlStdin(prompt, remoteControlSessionName(task)) : prompt;
    cmdResult = await runner(cmd, { cwd, env: scopedEnv, onChunk, stdin });
  } catch (e) {
    return fail(task, agent, `failed to spawn claude: ${(e as Error).message}`);
  }

  const { stdout, stderr, exitCode } = cmdResult;

  const remote = remoteControl ? parseRemoteControlResponse(stdout) : undefined;
  if (remoteControl && !(remote && "sessionUrl" in remote)) {
    console.warn(`remote control: task ${task.id} ran without it: ${remote && "error" in remote ? remote.error : "no answer to the request"}`);
  }
  const remoteSessionUrl = remote && "sessionUrl" in remote ? remote.sessionUrl : undefined;

  // The session isn't there to resume (it lives in another harness's
  // config dir, or was cleaned up): run the task fresh, as before resume
  // existed.
  if (resumeId && exitCode !== 0 && SESSION_NOT_FOUND.test(`${stderr}\n${stdout}`)) {
    return runClaude({ ...opts, task: { ...task, resumeSessionId: undefined } });
  }

  // Computed once, off the full accumulated stdout, regardless of
  // exitCode/parse outcome below — a run that made real MCP tool calls
  // before failing shouldn't lose that transcript just because the
  // overall run didn't succeed. undefined for zero grants (see
  // parseMcpCalls's own doc comment).
  const mcpCalls = parseMcpCalls(stdout, auto);

  // Parsed *before* branching on exitCode (unlike before): a non-zero
  // exit can still carry a fully-formed JSON payload with real cost and
  // error detail — confirmed live on a 429 session-limit hit, whose
  // $2.37 real charge used to vanish entirely because the old code
  // returned from the exitCode!==0 branch before ever attempting to
  // parse stdout. A parse failure here is tolerated, not thrown — the
  // exitCode branch below falls back to raw stderr/stdout exactly like
  // before when there's nothing to parse.
  //
  // Parses only the `type: "result"` line, not the whole stdout blob —
  // under non-streaming `--output-format json`, stdout is already
  // exactly one line, so this is a no-op there; under streaming
  // (`stream-json`), stdout is many JSONL lines and the terminal
  // result object (byte-identical in shape to the non-streaming
  // response — see docs/SDD-live-task-output.md §2) is usually, but
  // not always, the last one (see resultLine's own doc comment).
  let parsed: ClaudeResultJson | undefined;
  let parseError: Error | undefined;
  try {
    parsed = JSON.parse(resultLine(stdout)) as ClaudeResultJson;
  } catch (e) {
    parseError = e as Error;
  }

  // A usage limit with a parseable, sane reset time isn't a real failure:
  // it's a clock. Surfacing it as `retryAfter` instead of a plain fail()
  // lets finishResult reschedule the task (Board.scheduleRetry) instead
  // of stranding it on `failed` for a human to notice and manually
  // re-run (docs/SDD-pipeline-automation.md §3.2). It comes as a 429
  // with a non-zero exit, or (2026-12-05, "You've hit your 5-hour limit
  // · resets 1pm (UTC) · out of usage credits") as an is_error result
  // with exit 0: that one failed a conflict integrator card, which the
  // board took as giving up on the conflict.
  const limitRetry = (): TaskResult | undefined => {
    if (!parsed) return undefined;
    const limited = (exitCode !== 0 && parsed.api_error_status === 429) || (parsed.is_error === true && isUsageLimitText(parsed.result ?? ""));
    if (!limited) return undefined;
    const resetAt = parseSessionLimitReset(parsed.result ?? "");
    const delayMs = resetAt ? resetAt.getTime() - Date.now() : undefined;
    if (!resetAt || delayMs === undefined || delayMs <= 0 || delayMs > MAX_RETRY_DELAY_MS) return undefined;
    return {
      taskId: task.id,
      agentId: agent.id,
      ok: false,
      summary: `claude session limit hit — retrying after ${resetAt.toISOString()}`,
      actualCost: parsed.total_cost_usd,
      retryAfter: resetAt.toISOString(),
      ...runFacts(parsed, resumeId, remoteSessionUrl, sandbox),
      ...(mcpCalls ? { mcpCalls } : {}),
    };
  };

  if (exitCode !== 0) {
    const retry = limitRetry();
    if (retry) return retry;
    return { ...fail(task, agent, `claude exited ${exitCode}: ${failureText(parsed?.result, stderr, parsed ? "" : stdout)}`, parsed?.total_cost_usd, mcpCalls), ...runFacts(parsed, resumeId, remoteSessionUrl, sandbox) };
  }

  if (!parsed) {
    return fail(task, agent, `could not parse claude output: ${parseError!.message}`, undefined, mcpCalls);
  }
  const retry = limitRetry();
  if (retry) return retry;

  const denials = parsed.permission_denials ?? [];
  const deniedKeys = summarizeDenials(denials);
  let ok = !parsed.is_error;
  let summary = denials.length > 0 ? `${parsed.result ?? "(no result)"} [${denials.length} permission denial(s)]` : parsed.result ?? "(no result)";

  // Only agents that opt into outputContractFormat: "review-verdict"
  // (today: just the reviewer — see AgentDef.outputContractFormat) get
  // their message forced through the machine-parsed verdict block. A
  // claude run that otherwise "succeeded" but produced prose instead of
  // the contract is still a failure from the caller's point of view:
  // nothing downstream can trust `summary` as a verdict. Never default
  // to approve here — see parseReviewVerdict's own contract. An agent
  // with outputContract but no outputContractFormat (e.g.
  // memory-curator, whose contract is prose formatting instructions,
  // not a machine-parsed shape) is deliberately never routed through
  // this — its raw `summary` is trusted as-is, same as before
  // outputContract existed.
  let verdict: ReviewVerdict | null = null;
  if (ok && agent.outputContract && agent.outputContractFormat === "review-verdict") {
    verdict = parseReviewVerdict(parsed.result ?? "");
    if (verdict === null) {
      ok = false;
      summary = `${agent.name} violated its output contract — expected a trailing \`\`\`review-verdict fenced block with {"verdict":"approve"|"changes_requested","feedback":"..."}, got: ${parsed.result ?? "(no result)"}`;
    }
  }

  // Same idea as the review-verdict branch above, for the planner's own
  // contract — see AgentDef.outputContractFormat's doc comment.
  let plan: SubtaskPlanItem[] | null = null;
  if (ok && agent.outputContract && agent.outputContractFormat === "subtask-plan") {
    plan = parseSubtaskPlan(parsed.result ?? "");
    if (plan === null) {
      ok = false;
      summary = `${agent.name} violated its output contract — expected a trailing \`\`\`subtask-plan fenced block with a JSON array of {title, body, labels, dependsOnIndex?}, got: ${parsed.result ?? "(no result)"}`;
    }
  }

  // A decision card's contract (src/services/decisions.ts): strict, and
  // checked against the kind the card was started for.
  let decision: DecisionOutput | null = null;
  if (ok && agent.outputContract && agent.outputContractFormat === "decision") {
    decision = parseDecision(parsed.result ?? "", decisionKindOf(task.labels));
    if (decision === null) {
      ok = false;
      summary = `${agent.name} violated its output contract — expected a trailing \`\`\`decision fenced block for ${decisionKindOf(task.labels) ?? "its kind"}, got: ${parsed.result ?? "(no result)"}`;
    }
  }

  // Same idea again, for a pipeline step's contract — see
  // AgentDef.outputContractFormat's doc comment and
  // docs/SDD-pipelines.md §3.4. Unlike verdict/plan, a valid handoff can
  // be an "empty" shape ({} — no next/data/note at all) for a fan-out
  // step with nothing to say; parsePipelineHandoff already accepts
  // that, so `ok` only flips false here on a genuinely missing or
  // malformed block, never on an empty-but-well-formed one.
  let handoff: PipelineHandoff | null = null;
  if (ok && agent.outputContract && agent.outputContractFormat === "pipeline-handoff") {
    handoff = parsePipelineHandoff(parsed.result ?? "");
    if (handoff === null) {
      ok = false;
      summary = `${agent.name} violated its output contract — expected a trailing \`\`\`pipeline-handoff fenced block with {"next"?:"...","data"?:{...},"note"?:"..."}, got: ${parsed.result ?? "(no result)"}`;
    }
  }

  // Unlike verdict/plan/handoff above, this contract is driven by
  // whether THIS run has a pending-approval grant at all
  // (pendingMcpApprovalTools), never by agent.outputContract/
  // outputContractFormat — it's orthogonal to an agent's identity, tied
  // instead to whatever mcpAccess happened to resolve this run. It's
  // also deliberately OPTIONAL, unlike every other contract here: an
  // agent with a pending-approval grant may legitimately have nothing
  // to request this run (see buildAgentPrompt's own instruction, which
  // tells it exactly that), so a totally absent block is not a failure.
  // mcpApprovalRequestBlockPresent is what tells "absent" (fine) apart
  // from "attempted but malformed, or names a tool this run was never
  // blocked on" (a real contract violation, fails closed same as every
  // other contract in this file) — see its own doc comment.
  let mcpApprovalRequest: McpApprovalRequest | null = null;
  if (ok && pendingMcpApprovalTools.length > 0) {
    const rawResult = parsed.result ?? "";
    if (mcpApprovalRequestBlockPresent(rawResult)) {
      const requested = parseMcpApprovalRequest(rawResult);
      if (requested === null) {
        ok = false;
        summary = `${agent.name} emitted a malformed \`\`\`mcp-approval-request fenced block — expected {"server":"...","tool":"...","args":{...},"reason":"..."}, got: ${rawResult}`;
      } else if (!pendingMcpApprovalTools.some((t) => t.server === requested.server && t.tool === requested.tool)) {
        ok = false;
        summary = `${agent.name} requested approval for ${requested.server}/${requested.tool}, which isn't one of this run's pending-approval grants (${pendingMcpApprovalTools.map((t) => `${t.server}/${t.tool}`).join(", ")})`;
      } else {
        mcpApprovalRequest = requested;
      }
    }
  }

  // Undefined (not a zero-valued object) when nothing was spawned — "no
  // field" and "definitely spawned nothing" read the same way the rest
  // of TaskResult already treats absence (see SDD §3).
  const stats = parsed.subagent_stats;
  const subagents = stats && stats.spawned > 0 ? { count: stats.spawned, failed: stats.failed, byType: stats.by_type } : undefined;

  return {
    taskId: task.id,
    agentId: agent.id,
    ok,
    summary,
    actualCost: parsed.total_cost_usd,
    subagents,
    // Flattened onto TaskResult (see its own doc comment) so the
    // orchestrator can branch on a review outcome without a second
    // lookup — undefined for every non-review run, same as `verdict`
    // being null above.
    ...(verdict ? { verdict: verdict.verdict, reviewFeedback: verdict.feedback } : {}),
    ...(verdict?.grants?.length ? { reviewGrants: verdict.grants } : {}),
    ...(verdict?.severity ? { reviewSeverity: verdict.severity } : {}),
    ...(decision ? { decision } : {}),
    ...runFacts(parsed, resumeId, remoteSessionUrl, sandbox),
    ...(plan ? { subtaskPlan: plan } : {}),
    ...(handoff ? { pipelineHandoff: handoff } : {}),
    ...(mcpCalls ? { mcpCalls } : {}),
    ...(mcpApprovalRequest ? { mcpApprovalRequest } : {}),
    ...(deniedKeys.length > 0 ? { permissionDenials: deniedKeys } : {}),
  };
}

/** Usage, session id, resumed flag, Remote Control URL, raw denial
 *  count and sandbox state for a run's TaskResult, each only when known
 *  (the sandbox state always is). */
function runFacts(
  parsed: ClaudeResultJson | undefined,
  resumeId: string | undefined,
  remoteSessionUrl: string | undefined,
  sandbox: SandboxState,
): Pick<TaskResult, "usage" | "sessionId" | "resumed" | "remoteSessionUrl" | "denials" | "sandbox"> {
  const usage = runUsageFrom(parsed);
  // The raw count, before summarizeDenials dedupes it into keys: the
  // number docs/SDD-write-tier-sandbox.md's target (median <= 1) is on.
  const denials = parsed ? (Array.isArray(parsed.permission_denials) ? parsed.permission_denials.length : 0) : undefined;
  return {
    sandbox,
    ...(denials !== undefined ? { denials } : {}),
    ...(usage ? { usage } : {}),
    ...(typeof parsed?.session_id === "string" && parsed.session_id ? { sessionId: parsed.session_id } : {}),
    ...(resumeId ? { resumed: true } : {}),
    ...(remoteSessionUrl ? { remoteSessionUrl } : {}),
  };
}

function fail(task: TaskCard, agent: AgentDef, summary: string, actualCost?: number, mcpCalls?: TaskResult["mcpCalls"]): TaskResult {
  return {
    taskId: task.id,
    agentId: agent.id,
    ok: false,
    summary,
    ...(actualCost !== undefined ? { actualCost } : {}),
    ...(mcpCalls ? { mcpCalls } : {}),
  };
}
