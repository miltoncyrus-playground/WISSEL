// The coordinator session host (docs/SDD-coordinator-session.md §4.1,
// card 1). One long-lived `claude -p` process per workstream, fed turns
// as stream-json lines on a stdin that stays open, and read line by line
// from stdout. The process is tracked by child-processes.ts, so a server
// shutdown stops it like any card run.
//
// The session acts only through the Wissel MCP tools (card 2,
// src/mcp/wissel-coordinator.ts): the host writes their --mcp-config
// file, allows nothing else (--allowedTools mcp__wissel__*), and mints
// the coordinator token into the process env when a process starts,
// revoking it when the process stops. Card 3 routes inbox events
// (batched over EVENT_BATCH_MS) and owner messages to a session in use.
// Card 4 records every input, stream-json message and state change in
// the transcript (coordinator-transcript.ts), adds each result's cost to
// spendTodayUsd, and the server's start, stop and restart routes drive
// it. Card 6 adds the rest of §4.1 and §4.6: a session runs only for a
// workstream whose `coordinator.mode` is `session`, only with sign-in on,
// and only under its daily spend cap; decision cards take over whenever
// it can't (judgment()). A session whose context passes 70% of the
// model's window, or that was briefed before the last 04:00 in its
// workstream's timezone, starts fresh with a new briefing.
import type { Database } from "bun:sqlite";
import { randomUUID } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import type { Harness, Project, TaskCard } from "../core/types.ts";
import { harnessLimitOf } from "../core/harness-limit.ts";
import { onShutdown, trackChild } from "../executors/child-processes.ts";
import { REMOTE_CONTROL_REQUEST_ID, remoteControlRequestLine, userTurnLine } from "../executors/claude-cli.ts";
import type { Board } from "./board.ts";
import { StreamTranscriber, type CoordinatorTranscript, type NewTranscriptEntry } from "./coordinator-transcript.ts";
import type { Decision } from "./decisions.ts";
import type { NewOwnerTask, OwnerTask } from "./owner-tasks.ts";
import { nextRunAfter } from "../core/schedule-time.ts";
import { authMode } from "./identity.ts";
import { coordinatorHostOf, coordinatorModeOf, DEFAULT_DAILY_SPEND_USD, workstreamTimezone, type CoordinatorHostKind, type Workstream } from "./workstreams.ts";
import { TmuxSessionHost, type HookOutcome, type SessionHookInput, type TmuxHostOptions } from "./coordinator-tmux.ts";

export type CoordinatorSessionState = "stopped" | "starting" | "live" | "idle" | "failed";

/** §3: one row per workstream. */
export interface CoordinatorSessionRow {
  workstreamId: string;
  /** claude's, for --resume. */
  sessionId?: string;
  state: CoordinatorSessionState;
  remoteSessionUrl?: string;
  startedAt?: string;
  lastTurnAt?: string;
  /** Reset at UTC midnight (spendDay). */
  spendTodayUsd: number;
  /** From the last result's usage. */
  contextTokens?: number;
  lastError?: string;
  /** The UTC day (YYYY-MM-DD) spendTodayUsd counts. */
  spendDay?: string;
  /** The UTC day the spend cap stopped the session; it's back the next. */
  capDay?: string;
  /** When the last fresh briefing went: the daily fresh start counts from it. */
  briefedAt?: string;
  /** Which host ran it last (docs/SDD-coordinator-tmux.md §3). Unset is
   *  "stream", as for every row from before the tmux host. */
  host?: CoordinatorHostKind;
  /** The tmux host's session name: "wissel-coord-<first 8 of workstreamId>". */
  tmuxSession?: string;
  /** claude's session JSONL, read by the transcript tailer (card 4). */
  transcriptPath?: string;
  /** Bytes of transcriptPath already read. */
  transcriptOffset?: number;
  /** A turn is running (the tmux host's hooks say so). */
  busy?: boolean;
}

/** Which judgment runs for a workstream now (§4.6), and why cards when
 *  they do. The window shows it. */
export type Judgment = { runsOn: "session" } | { runsOn: "cards"; reason: string };

/** A session with no turn for this long exits; the next input resumes it. */
export const IDLE_MS = 10 * 60 * 1000;
/** Waits before each restart after a crash. A crash with no wait left
 *  (the third restart in a row crashed too) makes the session `failed`. */
export const CRASH_BACKOFF_MS = [1, 5, 15].map((m) => m * 60 * 1000);
/** How long an exiting process gets after its stdin closes before SIGTERM. */
export const STOP_GRACE_MS = 3000;
/** Inbox events arriving within this long of the first go as one turn
 *  (§4.3). */
export const EVENT_BATCH_MS = 5000;
/** How the host marks a turn the owner typed (§4.3). */
export const OWNER_MESSAGE_HEADER = "Message from the owner, typed in the coordinator window:";
/** How the host heads a turn of batched inbox events. */
export const EVENTS_HEADER = "Inbox events, oldest first:";
/** How many decisions the briefing lists. */
export const BRIEFING_DECISIONS = 20;
/** A model's context window, unless its name says 1M ("[1m]"). */
export const CONTEXT_WINDOW_TOKENS = 200_000;
/** Past this share of the window, the session starts fresh (§4.1). */
export const CONTEXT_REFRESH_SHARE = 0.7;
/** The daily fresh start: 04:00 in the workstream's timezone (§4.1). */
export const DAILY_REFRESH_CRON = "0 4 * * *";
/** How often the host checks the day's rollover and the daily fresh start
 *  (so the 04:00 fresh start comes within this of 04:00). */
export const TICK_MS = 60 * 1000;
/** Keep-alive's waits after each crash or failed start of a wanted
 *  session (docs/SDD-project-coordinator.md §4.2); the last repeats, so a
 *  wanted session is never given up on. Checked on the tick. */
export const KEEP_ALIVE_BACKOFF_MS = [1, 5, 30].map((m) => m * 60 * 1000);

/** Why keep-alive leaves a wanted session down (§4.2): paused at the
 *  cap, or a refused start. */
export type KeepAliveSkip = "cards" | "sign-in" | "cap" | "harness" | "untrusted";

/**
 * First-run trust (docs/SDD-project-coordinator.md §4.6). The spike, on
 * 2026-12-08 against Claude Code 2.1.x and its docs (security, settings,
 * cli-reference, permissions, permission-modes): Claude Code has no
 * supported flag, setting or environment variable that trusts a folder
 * for an interactive session without the trust prompt. Only `claude -p`
 * skips the prompt, and the tmux host runs claude interactively. The one
 * other way the docs name is editing `~/.claude.json` by hand, and Wissel
 * never edits Claude Code's own config files. So there is no automatic
 * path: a trusted folder starts as it is, and an untrusted one gets the
 * one-time setup card (trustSetupOf below, shown by the pane), once.
 * Recorded in docs/SDD-project-coordinator.md §4.6.
 */

/** A shell word: as it is when plain, else single-quoted. */
const shellWord = (s: string): string => (/^[\w@%+=:,./~-]+$/.test(s) ? s : `'${s.replaceAll("'", `'\\''`)}'`);

/** The one-time setup (§4.6): the exact command that opens claude in the
 *  coordinator's folder, on the harness's account, so the owner can
 *  accept the trust prompt there. Claude trusts folders by exact path. */
export function trustSetupOf(folder: string, harness: Pick<Harness, "env">): { folder: string; command: string } {
  const dir = harness.env?.CLAUDE_CONFIG_DIR;
  return { folder, command: `cd ${shellWord(folder)} && ${dir ? `CLAUDE_CONFIG_DIR=${shellWord(dir)} ` : ""}claude` };
}

/** A wanted session's keep-alive, for the pane (§4.2, §4.3). */
export interface KeepAliveStatus {
  wanted: boolean;
  /** Why the tick doesn't start it now. An untrusted folder carries the
   *  one-time setup's command (§4.6). */
  skipped?: { reason: KeepAliveSkip; text: string; trust?: { folder: string; command: string } };
  /** Crashes and failed starts in a row since it was last live. */
  failures: number;
  /** After a crash: when keep-alive tries again. */
  retryAt?: string;
  lastError?: string;
}

const wantedOf = (ws: Workstream | undefined): boolean => ws?.coordinator?.wanted === true;

/** The context window of the harness's model: 1M for a "[1m]" model. */
export const contextWindowFor = (model?: string): number => (model && /\[1m\]/i.test(model) ? 1_000_000 : CONTEXT_WINDOW_TOKENS);

/** Sign-in is on (WISSEL_AUTH=tokens). The session needs it (§4.6). */
export const signInOn = (env: Record<string, string | undefined> = process.env): boolean => authMode(env) === "tokens";
export const SIGN_IN_REQUIRED = "the coordinator session needs sign-in on (WISSEL_AUTH=tokens): without it, anyone who can reach the board could type to the session. Decision cards carry on meanwhile.";

const utcDay = (d: Date) => d.toISOString().slice(0, 10);

export const DEFAULT_INSTRUCTIONS_PATH =join(import.meta.dir, "..", "..", "agents", "coordinator-session.md");

// ---------------------------------------------------------------------------
// The tools and the token (§4.2).

/** The Wissel MCP server's entry point. */
export const MCP_SERVER_PATH = join(import.meta.dir, "..", "mcp", "wissel-coordinator.ts");
/** Everything the session may call: the Wissel tools and nothing else,
 *  so no Bash, no file edits and no gh. wissel_inbox, the tool the tmux
 *  host's nudge names (docs/SDD-coordinator-tmux.md §4.6), is named as
 *  well, so nothing about it is left to the wildcard. */
export const COORDINATOR_ALLOWED_TOOLS = "mcp__wissel__*,mcp__wissel__wissel_inbox";
/** Env both session hosts start claude with. Claude Code defers MCP
 *  tools behind its tool search by default, so the session saw the
 *  Wissel tools as "deferred" and had to look each up before use
 *  (2026-12-07). --strict-mcp-config leaves it only these few tools, so
 *  nothing is gained by deferring them: load them up front. */
export const COORDINATOR_SESSION_ENV: Readonly<Record<string, string>> = { ENABLE_TOOL_SEARCH: "false" };
export const MCP_CONFIG_FILE = "wissel-mcp.json";
/** The tool whose calls the host records as notes. */
export const NOTE_TOOL = "mcp__wissel__note";

/** The --mcp-config file. It holds no secret: the server's env names the
 *  variables, and claude fills them from its own env, where the host put
 *  the token. */
export function mcpConfigFor(serverCommand: string[]): { mcpServers: Record<string, unknown> } {
  return {
    mcpServers: {
      wissel: {
        type: "stdio",
        command: serverCommand[0],
        args: serverCommand.slice(1),
        env: { WISSEL_API_URL: "${WISSEL_API_URL}", WISSEL_TOKEN: "${WISSEL_TOKEN}", WISSEL_WORKSTREAM_ID: "${WISSEL_WORKSTREAM_ID}" },
      },
    },
  };
}

/** The coordinator token for one process: env for it, and its revoke. */
export type SessionCredentials = { ok: true; env: Record<string, string>; revoke: () => void } | { ok: false; error: string };

/** The real credentials: a coordinator token from the identity store,
 *  and the board's URL for the tools to call. */
export function coordinatorCredentials(
  identity: { issueCoordinatorToken(workstreamId: string, name?: string): { ok: true; secret: string } | { ok: false; error: string }; revokeCoordinatorToken(workstreamId: string, tokenSecret?: string): void },
  apiUrl: string,
): (ws: Workstream) => SessionCredentials {
  return (ws) => {
    const t = identity.issueCoordinatorToken(ws.id, ws.name);
    if (!t.ok) return t;
    return { ok: true, env: { WISSEL_TOKEN: t.secret, WISSEL_API_URL: apiUrl.replace(/\/$/, "") }, revoke: () => identity.revokeCoordinatorToken(ws.id, t.secret) };
  };
}

/** Columns after the key and state, each added to an older table that
 *  lacks it. A column added later goes at the end of this list. */
const OPTIONAL_COLUMNS: [name: string, ddl: string][] = [
  ["spendTodayUsd", "REAL NOT NULL DEFAULT 0"],
  ["sessionId", "TEXT"],
  ["remoteSessionUrl", "TEXT"],
  ["startedAt", "TEXT"],
  ["lastTurnAt", "TEXT"],
  ["contextTokens", "INTEGER"],
  ["lastError", "TEXT"],
  ["spendDay", "TEXT"],
  ["capDay", "TEXT"],
  ["briefedAt", "TEXT"],
  // The tmux host (docs/SDD-coordinator-tmux.md §3).
  ["host", "TEXT"],
  ["tmuxSession", "TEXT"],
  ["transcriptPath", "TEXT"],
  ["transcriptOffset", "INTEGER"],
  ["busy", "INTEGER"],
];

type DbRow = { workstreamId: string; state: CoordinatorSessionState; spendTodayUsd: number | null } & Record<string, string | number | null>;

export class CoordinatorSessionStore {
  constructor(private readonly db: Database) {
    db.run(`CREATE TABLE IF NOT EXISTS coordinator_sessions (workstreamId TEXT PRIMARY KEY, state TEXT NOT NULL, ${OPTIONAL_COLUMNS.map(([n, d]) => `${n} ${d}`).join(", ")});`);
    // Append-heals a table from before a column existed: CREATE TABLE IF
    // NOT EXISTS only covers a fresh DB.
    const have = new Set((db.query("PRAGMA table_info(coordinator_sessions)").all() as { name: string }[]).map((c) => c.name));
    for (const [name, ddl] of OPTIONAL_COLUMNS) if (!have.has(name)) db.run(`ALTER TABLE coordinator_sessions ADD COLUMN ${name} ${ddl};`);
  }

  get(workstreamId: string): CoordinatorSessionRow | undefined {
    const r = this.db.query("SELECT * FROM coordinator_sessions WHERE workstreamId = ?").get(workstreamId) as DbRow | null;
    return r ? toRow(r) : undefined;
  }

  list(): CoordinatorSessionRow[] {
    return (this.db.query("SELECT * FROM coordinator_sessions ORDER BY workstreamId").all() as DbRow[]).map(toRow);
  }

  /** Merges `patch` into the row (a new one starts `stopped`). A key set
   *  to undefined clears that field. */
  update(workstreamId: string, patch: Partial<Omit<CoordinatorSessionRow, "workstreamId">>): CoordinatorSessionRow {
    const next: CoordinatorSessionRow = { ...(this.get(workstreamId) ?? { workstreamId, state: "stopped", spendTodayUsd: 0 }), ...patch, workstreamId };
    const names = ["workstreamId", "state", ...OPTIONAL_COLUMNS.map(([n]) => n)];
    const values = names.map((n) => {
      const v = (next as unknown as Record<string, string | number | boolean | undefined>)[n];
      return typeof v === "boolean" ? (v ? 1 : 0) : (v ?? null);
    });
    this.db.run(`INSERT OR REPLACE INTO coordinator_sessions (${names.join(", ")}) VALUES (${names.map(() => "?").join(", ")})`, values);
    return this.get(workstreamId)!;
  }
}

function toRow(r: DbRow): CoordinatorSessionRow {
  const row: CoordinatorSessionRow = { workstreamId: r.workstreamId, state: r.state, spendTodayUsd: r.spendTodayUsd ?? 0 };
  for (const k of ["sessionId", "remoteSessionUrl", "startedAt", "lastTurnAt", "lastError", "spendDay", "capDay", "briefedAt", "tmuxSession", "transcriptPath"] as const) if (typeof r[k] === "string") row[k] = r[k] as string;
  if (typeof r.contextTokens === "number") row.contextTokens = r.contextTokens;
  if (r.host === "stream" || r.host === "tmux") row.host = r.host;
  if (typeof r.transcriptOffset === "number") row.transcriptOffset = r.transcriptOffset;
  if (typeof r.busy === "number") row.busy = r.busy !== 0;
  return row;
}

// ---------------------------------------------------------------------------
// The briefing (§4.1): the first turn, built from board data only.

export interface BriefingInput {
  instructions: string;
  workstream: Workstream;
  projects: Project[];
  cards: TaskCard[];
  ownerTasks: OwnerTask[];
  decisions: Decision[];
}

const listOrNone = (xs: readonly string[]) => (xs.length > 0 ? xs.join(", ") : "none");

/** The workstream's live cards: not done, not archived, and in the
 *  workstream by id or by one of its projects' paths. */
export function workstreamLiveCards(cards: TaskCard[], ws: Workstream, projects: Project[]): TaskCard[] {
  const paths = new Set(ws.projects.map((p) => projects.find((x) => x.id === p.projectId)?.path).filter((p): p is string => Boolean(p)));
  return cards.filter((c) => !c.archivedAt && c.status !== "done" && (c.workstreamId === ws.id || (c.repo !== undefined && paths.has(c.repo))));
}

export function buildBriefing(input: BriefingInput): string {
  const { workstream: ws, projects, cards, ownerTasks, decisions } = input;
  const lines: string[] = [input.instructions.trim(), "", `# Workstream: ${ws.name}`, `id: ${ws.id}`];
  if (ws.ticket) lines.push(`ticket: ${ws.ticket}`);
  lines.push("", "## Projects and roles");
  if (ws.projects.length === 0) lines.push("none");
  for (const p of ws.projects) {
    const project = projects.find((x) => x.id === p.projectId);
    lines.push(`- ${project ? `${project.name} (${project.path})` : p.projectId}: role ${p.role}${p.decider ? `, decider ${p.decider}` : ""}`);
    lines.push(`  decideAlone: ${listOrNone(p.decideAlone)}`, `  mustAsk: ${listOrNone(p.mustAsk)}`, `  never: ${listOrNone(p.never)}`);
  }
  lines.push("", `## Live cards (${cards.length})`);
  if (cards.length === 0) lines.push("none");
  for (const c of cards) lines.push(`- ${c.id.slice(0, 8)} [${c.status}] ${c.title}${c.pr ? ` (PR #${c.pr.number})` : ""}`);
  const prs = cards.filter((c) => c.pr);
  lines.push("", `## Open PRs (${prs.length})`);
  if (prs.length === 0) lines.push("none");
  for (const c of prs) lines.push(`- #${c.pr!.number} ${c.pr!.url}: card ${c.id.slice(0, 8)} ${c.title}${c.pr!.watch ? ` (${JSON.stringify(c.pr!.watch)})` : ""}`);
  lines.push("", `## Open owner tasks (${ownerTasks.length})`);
  if (ownerTasks.length === 0) lines.push("none");
  for (const t of ownerTasks) lines.push(`- ${t.id.slice(0, 8)} ${t.title}${t.blocks.length ? ` (blocks ${t.blocks.map((b) => b.slice(0, 8)).join(", ")})` : ""}`);
  const recent = decisions.slice(0, BRIEFING_DECISIONS);
  lines.push("", `## Last decisions (${recent.length})`);
  if (recent.length === 0) lines.push("none");
  for (const d of recent) lines.push(`- ${d.at} by ${d.by}${d.status === "flipped" ? " (flipped)" : ""}: ${d.text}`);
  return lines.join("\n");
}

// ---------------------------------------------------------------------------
// The process.

/** A spawned session process: a stdin held open, stdout read line by
 *  line into `onLine`. Narrow so a test can hand in its own. */
export interface SessionProcess {
  readonly pid: number;
  write(line: string): void;
  /** Closes stdin, which ends claude's input and lets it exit. */
  endInput(): void;
  kill(signal?: NodeJS.Signals): void;
  /** Resolves with the exit code once stdout and stderr are fully read,
   *  so every line has reached `onLine` first. */
  readonly done: Promise<number>;
  /** True when the server's shutdown killed it (child-processes.ts). */
  killedForShutdown(): boolean;
}

export type SessionSpawner = (cmd: string[], opts: { cwd: string; env: Record<string, string>; onLine: (msg: unknown) => void; onStderr: (text: string) => void }) => SessionProcess;

/** The real spawn. `runViaBun` writes stdin and closes it, so the host
 *  has its own: stdin stays open for the life of the process. */
export const spawnSessionProcess: SessionSpawner = (cmd, opts) => {
  const proc = Bun.spawn(cmd, { cwd: opts.cwd, env: { ...process.env, ...opts.env }, stdin: "pipe", stdout: "pipe", stderr: "pipe" });
  const tracked = trackChild(proc, cmd, opts.cwd);
  const stdoutDone = readLines(proc.stdout, opts.onLine);
  const stderrDone = (async () => {
    const decoder = new TextDecoder();
    await eachChunk(proc.stderr, (chunk) => opts.onStderr(decoder.decode(chunk, { stream: true })));
  })();
  let inputOpen = true;
  return {
    pid: proc.pid,
    write(line) {
      if (!inputOpen) return;
      try {
        proc.stdin.write(line);
        void Promise.resolve(proc.stdin.flush()).catch(() => undefined);
      } catch {
        // the process already went; its exit is handled through `done`.
      }
    },
    endInput() {
      if (!inputOpen) return;
      inputOpen = false;
      try {
        void Promise.resolve(proc.stdin.end()).catch(() => undefined);
      } catch {
        // already closed
      }
    },
    kill(signal) {
      try {
        proc.kill(signal);
      } catch {
        // already exited
      }
    },
    done: Promise.all([stdoutDone.catch(() => undefined), stderrDone.catch(() => undefined)]).then(() => proc.exited),
    killedForShutdown: () => tracked.killedForShutdown,
  };
};

async function readLines(stream: ReadableStream<Uint8Array>, onLine: (msg: unknown) => void): Promise<void> {
  const decoder = new TextDecoder();
  let buffer = "";
  const consume = (line: string) => {
    const t = line.trim();
    if (!t) return;
    let msg: unknown;
    try {
      msg = JSON.parse(t);
    } catch {
      return; // a garbled line is skipped, as readStreamingText does
    }
    onLine(msg);
  };
  await eachChunk(stream, (chunk) => {
    buffer += decoder.decode(chunk, { stream: true });
    let idx: number;
    while ((idx = buffer.indexOf("\n")) !== -1) {
      consume(buffer.slice(0, idx));
      buffer = buffer.slice(idx + 1);
    }
  });
  consume(buffer + decoder.decode());
}

async function eachChunk(stream: ReadableStream<Uint8Array>, onChunk: (chunk: Uint8Array) => void): Promise<void> {
  const reader = stream.getReader();
  while (true) {
    const { done, value } = await reader.read();
    if (done) return;
    onChunk(value);
  }
}

/** Whether claude's account behind `env` trusts `folder`: the
 *  `hasTrustDialogAccepted` flag in its .claude.json (in
 *  CLAUDE_CONFIG_DIR when the harness sets one, else in the home dir). */
export async function claudeTrustsFolder(folder: string, env: Record<string, string> | undefined, home = homedir()): Promise<boolean> {
  const file = join(env?.CLAUDE_CONFIG_DIR ?? home, ".claude.json");
  try {
    const cfg = JSON.parse(await readFile(file, "utf8")) as { projects?: Record<string, { hasTrustDialogAccepted?: unknown }> };
    return cfg.projects?.[folder]?.hasTrustDialogAccepted === true;
  } catch {
    return false;
  }
}

// ---------------------------------------------------------------------------
// The host.

export interface CoordinatorSessionDeps {
  store: CoordinatorSessionStore;
  /** list: the workstreams keep-alive looks at on each tick (§4.2 of
   *  docs/SDD-project-coordinator.md). Without it nothing is kept up. */
  workstreams: { get(id: string): Workstream | undefined; list?(): Workstream[] };
  projects: () => Promise<Project[]>;
  board: Pick<Board, "list">;
  ownerTasks: { list(status?: "open"): OwnerTask[]; create(input: NewOwnerTask): Promise<{ ok: true; task: OwnerTask } | { ok: false; error: string }> };
  decisions: { list(workstreamId: string): Decision[] };
  harnesses: { all(): Harness[] };
  /** Where `.wissel/coordinator/<workstreamId>/` lives. Default: $HOME. */
  homeDir?: string;
  /** argv before claude's own flags. Default ["claude"]; tests point it
   *  at the stand-in. */
  command?: string[];
  /** Added to the harness env, after it. Tests pass FAKE_CLAUDE_*. */
  extraEnv?: Record<string, string>;
  /** Mints the coordinator token for each process (coordinatorCredentials).
   *  Without it the tools get no token and refuse every call. */
  credentials?: (ws: Workstream) => SessionCredentials;
  /** Revokes every coordinator token of a workstream: for a tmux session
   *  this board reconnected to, whose token an earlier board minted. */
  revokeCredentials?: (workstreamId: string) => void;
  /** The tmux host's settings (docs/SDD-coordinator-tmux.md §4.1). */
  tmux?: TmuxHostOptions;
  /** argv of the Wissel MCP server. Default: this bun, MCP_SERVER_PATH. */
  mcpServerCommand?: string[];
  /** A `note` tool call: a transcript line once card 4's store exists. */
  onNote?: (workstreamId: string, text: string) => void;
  /** Where every input, stream-json message and state change is kept
   *  (card 4). Unset: nothing is kept. */
  transcript?: CoordinatorTranscript;
  isTrusted?: (folder: string, harness: Harness) => Promise<boolean>;
  instructions?: () => Promise<string>;
  spawn?: SessionSpawner;
  idleMs?: number;
  /** Default EVENT_BATCH_MS. */
  batchMs?: number;
  backoffMs?: number[];
  /** A wanted session's waits after a crash. Default KEEP_ALIVE_BACKOFF_MS. */
  keepAliveBackoffMs?: number[];
  stopGraceMs?: number;
  /** Whether sign-in is on (§4.6). Default: WISSEL_AUTH=tokens in the
   *  server's env (signInOn). */
  signIn?: () => boolean;
  /** How often tick() runs on its own; 0 never (tests call it). Default TICK_MS. */
  tickMs?: number;
  clock?: () => Date;
  log?: (line: string) => void;
}

/** Where the e2e coordinator session keeps its workspaces and the
 *  `.claude.json` that trusts them (scriptedSessionDeps). */
export const SCRIPTED_SESSION_HOME = join(tmpdir(), "wissel-e2e-coordinator-session");

/**
 * e2e only (playwright.config.ts): WISSEL_COORDINATOR_SESSION_SCRIPT runs
 * the coordinator session on a one-harness stand-in pool, its workspaces
 * under SCRIPTED_SESSION_HOME (never the real ~/.wissel), with the script
 * handed to the stand-in `claude` on the e2e PATH as FAKE_CLAUDE_SCRIPT.
 * The e2e board runs without sign-in (every spec would need a session
 * otherwise) on loopback, so the scripted host counts sign-in as on.
 * The stand-in's config dir (its session JSONL and the trust file) is
 * SCRIPTED_SESSION_HOME too, never the owner's ~/.claude, and the tmux
 * host runs on its own server, `tmux -L wissel-test-<random>`, never the
 * live `wissel` socket (docs/SDD-coordinator-tmux.md §6). A spec reads the
 * socket from the attach line and kills that server after.
 * Unset in real use: undefined, and the host is as configured.
 */
export function scriptedSessionDeps(env: Record<string, string | undefined>): Partial<CoordinatorSessionDeps> | undefined {
  const script = env.WISSEL_COORDINATOR_SESSION_SCRIPT;
  if (!script) return undefined;
  const harness: Harness = { id: "e2e-coordinator-session", tool: "claude-cli", label: "Scripted coordinator session", enabled: true, env: { CLAUDE_CONFIG_DIR: SCRIPTED_SESSION_HOME } };
  return {
    harnesses: { all: () => [harness] },
    homeDir: SCRIPTED_SESSION_HOME,
    extraEnv: { FAKE_CLAUDE_SCRIPT: script },
    signIn: () => true,
    tmux: { socket: `wissel-test-${randomUUID().slice(0, 8)}`, systemdScope: false },
  };
}

export type HostEvent ={ workstreamId: string; kind: "message"; message: unknown } | { workstreamId: string; kind: "state"; row: CoordinatorSessionRow };

/** stop: the owner's Stop, the spend cap, or a fresh start; none restarts on its own. */
type ExitReason = "idle" | "stop" | "shutdown";

interface Live {
  proc: SessionProcess;
  busy: boolean;
  /** The turn being answered, put back in the queue if the process dies
   *  before its result. */
  inFlight?: string;
  /** The in-flight turn is the briefing. */
  briefing?: boolean;
  idleTimer?: ReturnType<typeof setTimeout>;
  exiting?: ExitReason;
  stderrTail: string;
  errorText: string;
  /** Revokes this process's coordinator token. */
  revoke?: () => void;
  /** This process's stream-json as transcript entries. */
  transcriber: StreamTranscriber;
  /** The process's total_cost_usd at its last result: claude reports a
   *  running total, so each result adds only what is new. */
  costSeen: number;
  /** The context window of the model this process runs. */
  contextWindow: number;
}

export type StartOutcome = { ok: true } | { ok: false; error: string };

export class CoordinatorSessionHost {
  private readonly live = new Map<string, Live>();
  private readonly queues = new Map<string, string[]>();
  private readonly crashes = new Map<string, number>();
  private readonly retryTimers = new Map<string, ReturnType<typeof setTimeout>>();
  /** Inbox events waiting for their batch window to close. */
  private readonly eventBatches = new Map<string, { texts: string[]; timer: ReturnType<typeof setTimeout> }>();
  private readonly starting = new Map<string, Promise<StartOutcome>>();
  private readonly listeners = new Set<(e: HostEvent) => void>();
  private readonly unregisterShutdown: () => void;
  private readonly clock: () => Date;
  private readonly log: (line: string) => void;
  private tickTimer?: ReturnType<typeof setInterval>;
  /** Fresh starts under way, so one isn't begun twice. */
  private readonly refreshing = new Set<string>();
  /** Keep-alive's state per wanted workstream (§4.2 of
   *  docs/SDD-project-coordinator.md); gone once the session is live, or
   *  stopped. retryAt is epoch ms. */
  private readonly keepAlive = new Map<string, { failures: number; retryAt?: number; skipped?: KeepAliveStatus["skipped"]; lastError?: string }>();
  /** The tmux host, for a workstream whose coordinator.host is "tmux". */
  readonly tmux: TmuxSessionHost;

  constructor(private readonly deps: CoordinatorSessionDeps) {
    this.clock = deps.clock ?? (() => new Date());
    this.log = deps.log ?? ((l) => console.log(l));
    this.tmux = new TmuxSessionHost({
      deps,
      row: (id) => this.row(id),
      setRow: (id, patch) => this.setRow(id, patch),
      record: (id, entry) => this.record(id, entry),
      raiseOwnerTask: (task) => this.raiseOwnerTask(task),
      briefing: (ws) => this.briefing(ws),
      refuseUntrusted: async (ws, folder, harness) => {
        // Claude refused at run time though the trust check passed: a
        // wanted session backs off, so keep-alive doesn't loop on it.
        const r = await this.refuseUntrusted(ws, folder, harness);
        if (!r.ok && wantedOf(this.deps.workstreams.get(ws.id))) this.backOff(ws.id, r.error);
        return r;
      },
      keepAliveCrash: (id, lastError) => this.keepAliveCrash(id, lastError),
      start: (id) => this.start(id),
      capReached: (id) => {
        const ws = this.deps.workstreams.get(id);
        return ws !== undefined && this.overCap(this.row(id), ws);
      },
      stopForCap: async (id) => {
        const ws = this.deps.workstreams.get(id);
        if (ws)
          await this.stopForCap(id, ws, async () => {
            this.tmux.dropQueue(id);
            await this.tmux.stop(id);
          });
      },
      clock: () => this.clock(),
      log: (l) => this.log(l),
    });
    this.unregisterShutdown = onShutdown(() => this.shutdown());
    const tickMs = deps.tickMs ?? TICK_MS;
    if (tickMs > 0) {
      this.tickTimer = setInterval(() => void this.tick(), tickMs);
      (this.tickTimer as { unref?: () => void }).unref?.();
    }
  }

  /** The row, with today's spend: a row last spent on an earlier UTC day
   *  starts the day at 0, and one the cap stopped is back (idle, to start
   *  on its next input). */
  row(workstreamId: string): CoordinatorSessionRow {
    const row = this.deps.store.get(workstreamId);
    if (!row) return { workstreamId, state: "stopped", spendTodayUsd: 0 };
    const today = utcDay(this.clock());
    if (row.spendDay === today) return row;
    const back = row.capDay !== undefined && row.capDay !== today;
    return this.setRow(workstreamId, { spendTodayUsd: 0, spendDay: today, ...(back ? { capDay: undefined, lastError: undefined, ...(row.state === "stopped" ? { state: "idle" as const } : {}) } : {}) });
  }

  /** The workstream's daily cap in USD. */
  capOf(ws: Workstream | undefined): number {
    return ws?.coordinator?.dailySpendUsd ?? DEFAULT_DAILY_SPEND_USD;
  }

  private harnessFor(): Harness | undefined {
    // The first enabled claude-cli harness, as the channel scribe and the
    // comment reader pick theirs.
    return this.deps.harnesses.all().find((h) => h.enabled && h.tool === "claude-cli");
  }

  private overCap(row: CoordinatorSessionRow, ws: Workstream | undefined): boolean {
    // A cap raised the same day lets it go on (capDay only marks that the
    // cap stopped it, so the next day brings it back).
    return row.spendTodayUsd >= this.capOf(ws);
  }

  /**
   * Which judgment runs for the workstream now (§4.6). Decision cards run
   * when its mode is `cards`, when its session is failed, over its cap or
   * stopped, or when no claude-cli harness is free; else the session.
   */
  judgment(workstreamId: string): Judgment {
    const ws = this.deps.workstreams.get(workstreamId);
    if (!ws) return { runsOn: "cards", reason: "no such workstream" };
    if (coordinatorModeOf(ws) !== "session") return { runsOn: "cards", reason: "the workstream is set to decision cards" };
    const row = this.row(workstreamId);
    if (row.state === "failed") return { runsOn: "cards", reason: `the session is failed${row.lastError ? ` (${row.lastError})` : ""}; Restart it to go back to the session` };
    if (this.overCap(row, ws)) return { runsOn: "cards", reason: `the session reached today's spend cap of $${this.capOf(ws).toFixed(2)}; it is back after UTC midnight` };
    if (!this.harnessFor()) return { runsOn: "cards", reason: "no claude-cli harness is free" };
    if (row.state === "stopped" && !this.isRunning(workstreamId) && !this.starting.has(workstreamId)) return { runsOn: "cards", reason: "the session is stopped; Restart it to go back to the session" };
    return { runsOn: "session" };
  }

  /** The host the workstream is set to (docs/SDD-coordinator-tmux.md §3). */
  hostOf(workstreamId: string): CoordinatorHostKind {
    const ws = this.deps.workstreams.get(workstreamId);
    return ws ? coordinatorHostOf(ws) : "stream";
  }

  /** Whether the tmux host has (or may have) this workstream's session:
   *  running here, waiting on a backoff, or the row says it ran in tmux. */
  private onTmux(workstreamId: string): boolean {
    return this.tmux.isRunning(workstreamId) || this.tmux.retrying(workstreamId) || this.deps.store.get(workstreamId)?.host === "tmux";
  }

  /** One hook from a tmux session (docs/SDD-coordinator-tmux.md §4.2):
   *  POST /workstreams/:id/session/hook calls this. */
  hook(workstreamId: string, input: SessionHookInput): Promise<HookOutcome> {
    return this.tmux.hook(workstreamId, input);
  }

  /** Board start: reconnects to every tmux session still running (§4.1).
   *  Only rows that ran in tmux are looked at, so a board without any
   *  never calls tmux. */
  async reconnect(): Promise<void> {
    for (const row of this.deps.store.list()) {
      if (row.host !== "tmux") continue;
      const ws = this.deps.workstreams.get(row.workstreamId);
      if (!ws) continue;
      try {
        await this.tmux.reconnect(ws, this.harnessFor(), this.folderOf(ws.id));
      } catch (err) {
        this.log(`coordinator session ${ws.name}: reconnect failed: ${(err as Error).message}`);
      }
    }
  }

  private folderOf(workstreamId: string): string {
    return join(this.deps.homeDir ?? homedir(), ".wissel", "coordinator", workstreamId);
  }

  /** Every stream-json message from a session, and every state change. */
  subscribe(listener: (e: HostEvent) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  isRunning(workstreamId: string): boolean {
    return this.live.has(workstreamId) || this.tmux.isRunning(workstreamId);
  }

  /** Input waiting for the next turn. */
  queued(workstreamId: string): string[] {
    return [...(this.queues.get(workstreamId) ?? []), ...this.tmux.queued(workstreamId)];
  }

  /**
   * wissel_inbox (docs/SDD-coordinator-tmux.md §4.6): every input waiting
   * for the session, oldest first, fenced as it would go as a turn, and
   * taken off the queue, so each is delivered once. For the tmux host that
   * is everything its nudges named; the stream host keeps sending turns,
   * and a call there takes what waits for the next one. Events still in
   * their batch window come last, as one batch.
   */
  inbox(workstreamId: string): string[] {
    const out = [...this.tmux.takeInbox(workstreamId), ...(this.queues.get(workstreamId) ?? [])];
    this.queues.delete(workstreamId);
    const batch = this.eventBatches.get(workstreamId);
    if (batch) {
      clearTimeout(batch.timer);
      this.eventBatches.delete(workstreamId);
      out.push([EVENTS_HEADER, ...batch.texts].join("\n"));
    }
    return out;
  }

  /** Sends one input: it goes as the next turn, or, while a turn runs or
   *  the session is starting, waits and goes with the turn after it. An
   *  idle or stopped session starts (resuming its conversation). */
  async send(workstreamId: string, text: string): Promise<StartOutcome> {
    const row = this.row(workstreamId);
    if (row.state === "failed") return { ok: false, error: `the coordinator session is failed${row.lastError ? ` (${row.lastError})` : ""}; restart it first` };
    const ws = this.deps.workstreams.get(workstreamId);
    if (this.overCap(row, ws)) return { ok: false, error: `the coordinator session reached today's spend cap of $${this.capOf(ws).toFixed(2)}; decision cards run until UTC midnight` };
    if (ws && coordinatorHostOf(ws) === "tmux") {
      // Starting fresh: the new session takes the queue once it's live.
      // Waiting on keep-alive's backoff: the restart takes it.
      if (this.refreshing.has(workstreamId) || this.backingOff(workstreamId)) {
        this.tmux.enqueue(workstreamId, text);
        return { ok: true };
      }
      return this.tmux.send(workstreamId, text);
    }
    const q = this.queues.get(workstreamId) ?? [];
    q.push(text);
    this.queues.set(workstreamId, q);
    const live = this.live.get(workstreamId);
    if (live && !live.exiting) {
      this.pump(workstreamId, live);
      return { ok: true };
    }
    // Exiting (idle): its exit handler starts it again for this input.
    // Waiting on a crash backoff: the retry takes the queue.
    // Starting fresh: the new process takes the queue after its briefing.
    // Waiting on keep-alive's backoff: the restart takes the queue.
    if (live || this.retryTimers.has(workstreamId) || this.refreshing.has(workstreamId) || this.backingOff(workstreamId)) return { ok: true };
    return this.start(workstreamId);
  }

  /** Whether the workstream's judgment runs in its session now (its mode
   *  is `session` and nothing sends it to cards: judgment()). An idle
   *  session counts: it resumes on its next input. */
  inUse(workstreamId: string): boolean {
    return this.judgment(workstreamId).runsOn === "session";
  }

  /** One inbox event's text. Events arriving within the batch window
   *  (EVENT_BATCH_MS from the first) go to the session as one turn. */
  sendEvent(workstreamId: string, text: string): void {
    this.record(workstreamId, { kind: "event", text });
    const batch = this.eventBatches.get(workstreamId);
    if (batch) {
      batch.texts.push(text);
      return;
    }
    this.eventBatches.set(workstreamId, { texts: [text], timer: setTimeout(() => void this.flushEvents(workstreamId), this.deps.batchMs ?? EVENT_BATCH_MS) });
  }

  /** Events still inside their batch window. */
  pendingEvents(workstreamId: string): string[] {
    return [...(this.eventBatches.get(workstreamId)?.texts ?? [])];
  }

  /** A message the owner typed: events already waiting go first, so the
   *  session reads them in the order they came, then the message, marked
   *  as the owner's. */
  sendOwnerMessage(workstreamId: string, text: string): Promise<StartOutcome> {
    if (this.row(workstreamId).state !== "failed") this.record(workstreamId, { kind: "owner", text });
    return this.turn(workstreamId, `${OWNER_MESSAGE_HEADER}\n${text}`);
  }

  /** A turn of its own, not batched: events already waiting go first,
   *  then the text. The caller sees whether it was sent (triage-red falls
   *  back to a decision card when it wasn't). */
  sendTurn(workstreamId: string, text: string): Promise<StartOutcome> {
    if (this.row(workstreamId).state !== "failed") this.record(workstreamId, { kind: "event", text, data: { turn: true } });
    return this.turn(workstreamId, text);
  }

  private async turn(workstreamId: string, text: string): Promise<StartOutcome> {
    const events = this.flushEvents(workstreamId);
    const sent = await this.send(workstreamId, text);
    await events;
    return sent;
  }

  private flushEvents(workstreamId: string): Promise<void> {
    const batch = this.eventBatches.get(workstreamId);
    if (!batch) return Promise.resolve();
    clearTimeout(batch.timer);
    this.eventBatches.delete(workstreamId);
    return this.send(workstreamId, [EVENTS_HEADER, ...batch.texts].join("\n")).then(
      (r) => {
        if (!r.ok) this.log(`coordinator session ${workstreamId}: ${batch.texts.length} event(s) not sent: ${r.error}`);
      },
      (e) => this.log(`coordinator session ${workstreamId}: events not sent: ${(e as Error).message}`),
    );
  }

  private clearEventBatches(): void {
    for (const b of this.eventBatches.values()) clearTimeout(b.timer);
    this.eventBatches.clear();
  }

  /** Starts the session unless it's running. Resumes the conversation
   *  when the row has a session id; otherwise starts fresh with a
   *  briefing. */
  start(workstreamId: string): Promise<StartOutcome> {
    if (this.isRunning(workstreamId)) return Promise.resolve({ ok: true });
    const pending = this.starting.get(workstreamId);
    if (pending) return pending;
    const p = this.doStart(workstreamId).finally(() => this.starting.delete(workstreamId));
    this.starting.set(workstreamId, p);
    return p;
  }

  /** Stops the process; the conversation is kept for the next start. */
  async stop(workstreamId: string): Promise<void> {
    await this.stopRunning(workstreamId);
    this.setRow(workstreamId, { state: "stopped" });
  }

  /** Ends whichever host runs the session (either, after a host change). */
  private async stopRunning(workstreamId: string): Promise<void> {
    this.clearRetry(workstreamId);
    this.crashes.delete(workstreamId);
    this.keepAlive.delete(workstreamId);
    const live = this.live.get(workstreamId);
    if (live) {
      await this.endProcess(workstreamId, live, "stop");
      this.revokeToken(live);
    }
    if (this.onTmux(workstreamId)) await this.tmux.stop(workstreamId);
  }

  /** Clears a failed session (and its crash count) and starts it again. */
  async restart(workstreamId: string): Promise<StartOutcome> {
    await this.stop(workstreamId);
    this.setRow(workstreamId, { lastError: undefined, capDay: undefined });
    return this.start(workstreamId);
  }

  /** Server shutdown: clears every timer and stops every process. Each
   *  row goes idle, so the next start resumes it on its next input. */
  shutdown(): void {
    // Events still batching are dropped: the inbox has already settled
    // them, and nothing new starts now. They are context only; triage-red,
    // which needs an answer, goes unbatched through sendTurn.
    this.stopTicking();
    this.clearEventBatches();
    for (const id of [...this.retryTimers.keys()]) this.clearRetry(id);
    for (const [id, live] of this.live) void this.endProcess(id, live, "shutdown");
    // tmux sessions keep running; the next board reconnects (§4.1).
    this.tmux.shutdown();
  }

  /** Stops everything and unhooks from the server's shutdown. Tests.
   *  tmux sessions are left running, as on a board shutdown. */
  async dispose(): Promise<void> {
    this.unregisterShutdown();
    this.stopTicking();
    this.clearEventBatches();
    for (const id of [...this.retryTimers.keys()]) this.clearRetry(id);
    this.tmux.shutdown();
    await Promise.all([...this.live].map(([id, live]) => this.endProcess(id, live, "shutdown")));
  }

  private stopTicking(): void {
    if (this.tickTimer) clearInterval(this.tickTimer);
    this.tickTimer = undefined;
  }

  /**
   * The host's clock (every TICK_MS): each row's spend rolls over at UTC
   * midnight, and a session briefed before the last 04:00 in its
   * workstream's timezone starts fresh (§4.1). A running session waits
   * for its turn to end; an idle one only forgets its session id, so its
   * next input starts it fresh and nothing runs meanwhile. Then
   * keep-alive (docs/SDD-project-coordinator.md §4.2): every wanted
   * workstream with no live session is started (keepUp).
   */
  async tick(): Promise<void> {
    await this.refreshTick();
    for (const ws of this.deps.workstreams.list?.() ?? []) {
      if (!wantedOf(ws)) continue;
      try {
        await this.keepUp(ws.id);
      } catch (err) {
        this.log(`coordinator session ${ws.name}: keep-alive failed: ${(err as Error).message}`);
      }
    }
  }

  /**
   * Keep-alive for one wanted workstream (docs/SDD-project-coordinator.md
   * §4.2): starts its session unless it is up. It skips one paused at the
   * cap or whose start would be refused (decision cards, sign-in off, no
   * harness, untrusted), saying why (keepAliveOf), and one waiting on its
   * backoff after a crash. A failed start backs off as a crash does. The
   * project's open and the tick call it; nothing here calls the model but
   * the session's own turns.
   */
  async keepUp(workstreamId: string): Promise<StartOutcome> {
    const ws = this.deps.workstreams.get(workstreamId);
    if (!ws || !wantedOf(ws)) return { ok: false, error: "this coordinator isn't wanted: open it first" };
    const k = this.keepAlive.get(workstreamId);
    if (this.isUp(workstreamId, ws)) {
      if (k?.skipped) k.skipped = undefined;
      return { ok: true };
    }
    const refused = await this.refusal(ws);
    if (refused) {
      const was = k?.skipped?.reason;
      this.keepAlive.set(workstreamId, { failures: k?.failures ?? 0, ...(k?.retryAt !== undefined ? { retryAt: k.retryAt } : {}), ...(k?.lastError ? { lastError: k.lastError } : {}), skipped: refused });
      if (refused.reason === "sign-in" && this.row(workstreamId).lastError !== SIGN_IN_REQUIRED) this.setRow(workstreamId, { lastError: SIGN_IN_REQUIRED });
      // The setup card's command cds into the folder: it must exist.
      if (refused.trust) await mkdir(refused.trust.folder, { recursive: true });
      // The trust owner task, once per refusal (not every tick).
      const harness = this.harnessFor();
      if (refused.reason === "untrusted" && was !== "untrusted" && harness) await this.refuseUntrusted(ws, this.folderOf(workstreamId), harness);
      return { ok: false, error: refused.text };
    }
    if (k?.skipped) k.skipped = undefined;
    if (k?.retryAt !== undefined && this.clock().getTime() < k.retryAt) return { ok: true };
    const r = await this.start(workstreamId);
    if (!r.ok) this.backOff(workstreamId, r.error);
    return r;
  }

  /** A wanted workstream's keep-alive, for the pane. */
  keepAliveOf(workstreamId: string): KeepAliveStatus {
    const k = this.keepAlive.get(workstreamId);
    return {
      wanted: wantedOf(this.deps.workstreams.get(workstreamId)),
      failures: k?.failures ?? 0,
      ...(k?.skipped ? { skipped: k.skipped } : {}),
      ...(k?.retryAt !== undefined && k.retryAt > this.clock().getTime() ? { retryAt: new Date(k.retryAt).toISOString() } : {}),
      ...(k?.lastError ? { lastError: k.lastError } : {}),
    };
  }

  /** The session is up, or on its way: running, starting, starting fresh,
   *  on a crash retry, or (stream host) idle, which resumes on its next
   *  input and costs nothing meanwhile. */
  private isUp(workstreamId: string, ws: Workstream): boolean {
    if (this.isRunning(workstreamId) || this.starting.has(workstreamId) || this.refreshing.has(workstreamId) || this.retryTimers.has(workstreamId) || this.tmux.retrying(workstreamId)) return true;
    return coordinatorHostOf(ws) === "stream" && this.row(workstreamId).state === "idle";
  }

  /** Waiting on keep-alive's backoff, with nothing running. */
  private backingOff(workstreamId: string): boolean {
    const at = this.keepAlive.get(workstreamId)?.retryAt;
    return at !== undefined && this.clock().getTime() < at && !this.isRunning(workstreamId);
  }

  /** Why a start would be refused now, checked without side effects, in
   *  doStart's order; undefined when none. */
  private async refusal(ws: Workstream): Promise<KeepAliveStatus["skipped"]> {
    if (coordinatorModeOf(ws) !== "session") return { reason: "cards", text: "the workstream is set to decision cards" };
    if (!(this.deps.signIn ?? (() => signInOn()))()) return { reason: "sign-in", text: SIGN_IN_REQUIRED };
    const row = this.row(ws.id);
    if (this.overCap(row, ws)) return { reason: "cap", text: `paused until tomorrow: today's spend $${row.spendTodayUsd.toFixed(2)} reached the cap of $${this.capOf(ws).toFixed(2)}` };
    const harness = this.harnessFor();
    if (!harness) return { reason: "harness", text: "no enabled claude-cli harness to run the coordinator session on" };
    const folder = this.folderOf(ws.id);
    const trusted = await (this.deps.isTrusted ?? ((f, h) => claudeTrustsFolder(f, h.env, this.deps.homeDir)))(folder, harness);
    if (!trusted) return { reason: "untrusted", text: `claude doesn't trust the coordinator workspace ${folder} on the ${harness.id} account`, trust: trustSetupOf(folder, harness) };
    return undefined;
  }

  /** One more crash or failed start of a wanted session: the next try
   *  waits 1, 5, then 30 minutes (the last repeats). */
  private backOff(workstreamId: string, error: string): number {
    const k = this.keepAlive.get(workstreamId) ?? { failures: 0 };
    const waits = this.deps.keepAliveBackoffMs ?? KEEP_ALIVE_BACKOFF_MS;
    k.failures += 1;
    const wait = waits.length ? waits[Math.min(k.failures, waits.length) - 1]! : 0;
    k.retryAt = this.clock().getTime() + wait;
    k.lastError = error;
    this.keepAlive.set(workstreamId, k);
    this.log(`coordinator session ${workstreamId}: keep-alive tries again in ${Math.round(wait / 1000)}s (${k.failures} in a row): ${error}`);
    return wait;
  }

  /** A crash, from either host. A wanted session isn't retried on the
   *  hosts' own backoff, nor ever `failed`: keep-alive restarts it on the
   *  tick after its wait. Returns whether it was taken here. */
  private keepAliveCrash(workstreamId: string, lastError: string): boolean {
    if (!wantedOf(this.deps.workstreams.get(workstreamId))) return false;
    this.crashes.delete(workstreamId);
    this.backOff(workstreamId, lastError);
    this.setRow(workstreamId, { state: "starting", lastError, busy: false });
    return true;
  }

  /** The 04:00 fresh start and the spend rollover (tick's first part). */
  private async refreshTick(): Promise<void> {
    const now = this.clock();
    for (const stored of this.deps.store.list()) {
      const id = stored.workstreamId;
      const row = this.row(id);
      const ws = this.deps.workstreams.get(id);
      if (!ws || !row.sessionId) continue;
      const since = row.briefedAt ?? row.startedAt;
      if (!since || nextRunAfter(DAILY_REFRESH_CRON, workstreamTimezone(ws), new Date(since)) > now) continue;
      const live = this.live.get(id);
      if (live?.busy || live?.exiting || this.starting.has(id) || (this.tmux.isRunning(id) && row.busy)) continue;
      await this.freshStart(id, `the daily fresh start (04:00 ${workstreamTimezone(ws)})`);
    }
  }

  /**
   * Stops the session and starts it fresh (§4.1): no --resume, a new
   * briefing. The transcript keeps the history and the board the state.
   * A session not running only drops its session id, so its next input
   * starts it fresh.
   */
  private async freshStart(workstreamId: string, why: string): Promise<void> {
    if (this.refreshing.has(workstreamId)) return;
    this.refreshing.add(workstreamId);
    try {
      this.record(workstreamId, { kind: "system", text: `Fresh start: ${why}`, data: { fresh: why } });
      const running = this.isRunning(workstreamId);
      if (running) await this.stopRunning(workstreamId);
      this.setRow(workstreamId, { sessionId: undefined, contextTokens: undefined, remoteSessionUrl: undefined, transcriptPath: undefined, transcriptOffset: undefined });
      if (running) {
        const r = await this.start(workstreamId);
        if (!r.ok) this.log(`coordinator session ${workstreamId}: fresh start refused: ${r.error}`);
      }
    } finally {
      this.refreshing.delete(workstreamId);
    }
  }

  /** The spend cap is reached (§4.6): the session stops for the day, its
   *  waiting input is dropped (the inbox's handlers have it as code, and
   *  decision cards take over), and an owner task says so. */
  private async stopForCap(workstreamId: string, ws: Workstream, end: () => Promise<void>): Promise<void> {
    const cap = this.capOf(ws);
    const spent = this.row(workstreamId).spendTodayUsd;
    this.queues.delete(workstreamId);
    const batch = this.eventBatches.get(workstreamId);
    if (batch) clearTimeout(batch.timer);
    this.eventBatches.delete(workstreamId);
    await end();
    const lastError = `stopped for the day: today's spend $${spent.toFixed(2)} reached the cap of $${cap.toFixed(2)}; decision cards run until UTC midnight`;
    this.setRow(workstreamId, { state: "stopped", capDay: utcDay(this.clock()), lastError });
    this.log(`coordinator session ${ws.name}: ${lastError}`);
    await this.raiseOwnerTask({
      title: `The coordinator session for ${ws.name} reached its daily spend cap`,
      why: `The coordinator session for ${ws.name} spent $${spent.toFixed(2)} today, reaching its cap of $${cap.toFixed(2)}. It has stopped for the day and decision cards have taken over. It is back after UTC midnight.`,
      steps: ["Nothing, if the cap is right: the session is back tomorrow", `To go on today, raise the cap: PATCH /workstreams/${ws.id} {"coordinator": {"mode": "session", "dailySpendUsd": <more>}}, then Restart the session`],
    });
  }

  // -------------------------------------------------------------------------

  private emit(e: HostEvent): void {
    for (const l of this.listeners) {
      try {
        l(e);
      } catch (err) {
        this.log(`coordinator session: a listener failed: ${(err as Error).message}`);
      }
    }
  }

  private setRow(workstreamId: string, patch: Partial<Omit<CoordinatorSessionRow, "workstreamId">>): CoordinatorSessionRow {
    const prev = this.deps.store.get(workstreamId);
    const row = this.deps.store.update(workstreamId, patch);
    // Live again: keep-alive's backoff starts over at its first wait.
    if (row.state === "live") this.keepAlive.delete(workstreamId);
    // A new state is a line in the chat. Any change to the row (spend and
    // context after each turn, the Remote Control link) goes to the window,
    // whose header reads them from these events.
    if (row.state !== prev?.state) this.record(workstreamId, { kind: "system", text: `Session ${row.state}${row.lastError && (row.state === "failed" || row.state === "starting" || row.state === "stopped") ? `: ${row.lastError}` : ""}`, data: { state: row.state } });
    if (JSON.stringify(row) !== JSON.stringify(prev)) this.emit({ workstreamId, kind: "state", row });
    return row;
  }

  /** One transcript line (card 4). A failing store never stops the session. */
  /** Appends to the session's transcript (the browser terminal records its
   *  connects here too, docs/SDD-coordinator-tmux.md §4.7). */
  record(workstreamId: string, entry: NewTranscriptEntry): void {
    if (!this.deps.transcript) return;
    try {
      this.deps.transcript.append(workstreamId, entry);
    } catch (err) {
      this.log(`coordinator session ${workstreamId}: transcript entry not kept: ${(err as Error).message}`);
    }
  }

  private revokeToken(live: Live): void {
    const revoke = live.revoke;
    live.revoke = undefined;
    try {
      revoke?.();
    } catch (err) {
      this.log(`coordinator session: revoking the token failed: ${(err as Error).message}`);
    }
  }

  private clearRetry(workstreamId: string): void {
    const t = this.retryTimers.get(workstreamId);
    if (t) clearTimeout(t);
    this.retryTimers.delete(workstreamId);
  }

  private async raiseOwnerTask(task: NewOwnerTask): Promise<void> {
    if (this.deps.ownerTasks.list("open").some((t) => t.title === task.title)) return;
    const r = await this.deps.ownerTasks.create(task);
    if (!r.ok) this.log(`coordinator session: owner task not raised: ${r.error}`);
  }

  private async refuseUntrusted(ws: Workstream, folder: string, harness: Harness): Promise<StartOutcome> {
    const error = `claude doesn't trust the coordinator workspace ${folder} on the ${harness.id} account`;
    this.setRow(ws.id, { state: "failed", lastError: error });
    // A project's coordinator shows the one-time setup card in its pane
    // (docs/SDD-project-coordinator.md §4.6) instead of an owner task.
    if (ws.projectHome) return { ok: false, error };
    await this.raiseOwnerTask({
      title: `Trust the coordinator workspace for ${ws.name}`,
      why: `The coordinator session for ${ws.name} runs in ${folder}, and claude refuses to run there on the ${harness.id} account until the folder is trusted. Decision cards carry on meanwhile.`,
      steps: [`Run: ${trustSetupOf(folder, harness).command}, accept the trust dialog, then /exit`, "Restart the coordinator session"],
    });
    return { ok: false, error };
  }

  private async doStart(workstreamId: string): Promise<StartOutcome> {
    const ws = this.deps.workstreams.get(workstreamId);
    if (!ws) return { ok: false, error: "no such workstream" };
    // §4.6: only a workstream set to `session`, only with sign-in on, and
    // only under its daily cap. Each refusal says why; the row keeps its
    // state, and decision cards carry on.
    if (coordinatorModeOf(ws) !== "session") return { ok: false, error: `this workstream is set to decision cards; set its mode to session first (PATCH /workstreams/${ws.id} {"coordinator": {"mode": "session"}})` };
    if (!(this.deps.signIn ?? (() => signInOn()))()) {
      this.setRow(workstreamId, { lastError: SIGN_IN_REQUIRED });
      return { ok: false, error: SIGN_IN_REQUIRED };
    }
    const today = this.row(workstreamId);
    if (this.overCap(today, ws)) return { ok: false, error: `today's spend $${today.spendTodayUsd.toFixed(2)} has reached the cap of $${this.capOf(ws).toFixed(2)}; the session is back after UTC midnight, or raise coordinator.dailySpendUsd` };
    const harness = this.harnessFor();
    if (!harness) {
      const error = "no enabled claude-cli harness to run the coordinator session on";
      this.setRow(workstreamId, { state: "stopped", lastError: error });
      return { ok: false, error };
    }
    const folder = this.folderOf(workstreamId);
    await mkdir(folder, { recursive: true });
    const trusted = await (this.deps.isTrusted ?? ((f, h) => claudeTrustsFolder(f, h.env, this.deps.homeDir)))(folder, harness);
    if (!trusted) return this.refuseUntrusted(ws, folder, harness);
    // docs/SDD-coordinator-tmux.md §4.1: the same checks, then the tmux host.
    if (coordinatorHostOf(ws) === "tmux") return this.tmux.launch(ws, harness, folder);

    const row = this.row(workstreamId);
    const resumeId = row.sessionId;
    // A conversation to resume and nothing to say to it: it waits, idle,
    // for its next input, which spawns it. Nothing runs while idle.
    if (resumeId && (this.queues.get(workstreamId)?.length ?? 0) === 0) {
      this.setRow(workstreamId, { state: "idle", lastError: undefined, host: undefined, tmuxSession: undefined, busy: undefined });
      return { ok: true };
    }
    const briefing = resumeId ? undefined : await this.briefing(ws);

    // CLI version (§9). Multi-turn with stdin held open, and --resume:
    // checked on the real CLI on 2026-11-29 with claude 2.1.332 (Claude
    // Code), by `bun scripts/spike-coordinator-session.ts`: PASS two turns
    // in one process with stdin open, PASS turn 2 remembers turn 1, PASS
    // exits when stdin closes, PASS --resume continues the conversation.
    // The Remote Control request answered with a session_url. What is confirmed live: the stream-json input shape
    // (a control_request line, then a user line) on claude 2.1.296
    // (remoteControlStdin, claude-cli.ts). The stand-in
    // test/fixtures/claude-stream/claude pins what the host reads.
    // The Wissel tools (card 2): --mcp-config names the server, and
    // --strict-mcp-config keeps the account's other MCP servers out.
    // `${VAR}` in the config's env is filled by claude from its own env.
    const mcpConfig = join(folder, MCP_CONFIG_FILE);
    await writeFile(mcpConfig, `${JSON.stringify(mcpConfigFor(this.deps.mcpServerCommand ?? [process.execPath, "run", MCP_SERVER_PATH]), null, 2)}\n`);
    const cmd = [...(this.deps.command ?? ["claude"]), "-p", "--input-format", "stream-json", "--output-format", "stream-json", "--verbose", "--permission-mode", "default", "--mcp-config", mcpConfig, "--strict-mcp-config", "--allowedTools", COORDINATOR_ALLOWED_TOOLS];
    if (resumeId) cmd.push("--resume", resumeId);
    if (harness.model) cmd.push("--model", harness.model);
    // The coordinator token, minted per process and revoked when it exits.
    const creds = this.deps.credentials?.(ws);
    if (creds && !creds.ok) {
      const error = `no coordinator token: ${creds.error}`;
      this.setRow(workstreamId, { state: "stopped", lastError: error });
      return { ok: false, error };
    }
    // Card runs force these two empty too (runClaude): an ambient API key
    // would override the harness's own sign-in. WISSEL_TOKEN is set even
    // without credentials, so no token from the server's own env leaks in.
    const env = { ...(harness.env ?? {}), ...COORDINATOR_SESSION_ENV, ANTHROPIC_API_KEY: "", ANTHROPIC_AUTH_TOKEN: "", WISSEL_TOKEN: "", WISSEL_API_URL: "", ...(creds?.ok ? creds.env : {}), WISSEL_WORKSTREAM_ID: workstreamId, ...(this.deps.extraEnv ?? {}) };

    const live: Live = { proc: undefined as unknown as SessionProcess, busy: false, stderrTail: "", errorText: "", transcriber: new StreamTranscriber(), costSeen: 0, contextWindow: contextWindowFor(harness.model), ...(creds?.ok ? { revoke: creds.revoke } : {}) };
    let proc: SessionProcess;
    try {
      proc = (this.deps.spawn ?? spawnSessionProcess)(cmd, {
        cwd: folder,
        env,
        onLine: (msg) => this.onMessage(workstreamId, live, msg),
        onStderr: (text) => {
          live.stderrTail = (live.stderrTail + text).slice(-4000);
        },
      });
    } catch (e) {
      live.revoke?.();
      const error = `failed to spawn claude: ${(e as Error).message}`;
      this.setRow(workstreamId, { state: "stopped", lastError: error });
      return { ok: false, error };
    }
    live.proc = proc;
    this.live.set(workstreamId, live);
    // host unset is the stream host; a row the tmux host ran before forgets its tmux fields.
    this.setRow(workstreamId, { state: "starting", startedAt: this.clock().toISOString(), lastError: undefined, host: undefined, tmuxSession: undefined, busy: undefined });
    void proc.done.then(
      (code) => this.onExit(workstreamId, ws, harness, live, code),
      (e) => this.onExit(workstreamId, ws, harness, live, -1, (e as Error).message),
    );

    proc.write(remoteControlRequestLine(`wissel coordinator: ${ws.name}`.slice(0, 80)));
    if (briefing) {
      this.setRow(workstreamId, { briefedAt: this.clock().toISOString() });
      this.record(workstreamId, { kind: "system", text: "Briefing sent: a fresh session, briefed from the board", data: { briefing } });
      live.busy = true;
      live.inFlight = briefing;
      live.briefing = true;
      proc.write(userTurnLine(briefing));
    } else {
      this.pump(workstreamId, live);
    }
    return { ok: true };
  }

  private async briefing(ws: Workstream): Promise<string> {
    const [instructions, projects, cards] = await Promise.all([(this.deps.instructions ?? (() => readFile(DEFAULT_INSTRUCTIONS_PATH, "utf8")))(), this.deps.projects(), this.deps.board.list()]);
    const live = workstreamLiveCards(cards, ws, projects);
    return buildBriefing({
      instructions,
      workstream: ws,
      projects,
      cards: live.filter((c) => !c.labels.includes("owner")),
      ownerTasks: this.deps.ownerTasks.list("open"),
      decisions: this.deps.decisions.list(ws.id),
    });
  }

  /** Sends whatever is queued as one turn, when no turn is running. */
  private pump(workstreamId: string, live: Live): void {
    if (live.busy || live.exiting) return;
    const q = this.queues.get(workstreamId) ?? [];
    if (q.length === 0) return;
    const text = q.splice(0).join("\n\n");
    if (live.idleTimer) clearTimeout(live.idleTimer);
    live.idleTimer = undefined;
    live.busy = true;
    live.inFlight = text;
    live.briefing = false;
    live.proc.write(userTurnLine(text));
  }

  private onMessage(workstreamId: string, live: Live, msg: unknown): void {
    if (this.live.get(workstreamId) !== live) return;
    for (const entry of live.transcriber.feed(msg)) this.record(workstreamId, entry);
    this.emit({ workstreamId, kind: "message", message: msg });
    const m = msg as { type?: unknown; subtype?: unknown; session_id?: unknown; is_error?: unknown; result?: unknown; usage?: Record<string, unknown>; response?: { subtype?: unknown; request_id?: unknown; error?: unknown; response?: { session_url?: unknown } } };
    if (m.type === "system" && m.subtype === "init" && typeof m.session_id === "string" && m.session_id) {
      this.setRow(workstreamId, { sessionId: m.session_id });
      return;
    }
    if (m.type === "control_response" && m.response?.request_id === REMOTE_CONTROL_REQUEST_ID) {
      if (m.response.subtype === "success" && typeof m.response.response?.session_url === "string") this.setRow(workstreamId, { remoteSessionUrl: m.response.response.session_url });
      else this.log(`coordinator session ${workstreamId}: running without Remote Control: ${typeof m.response.error === "string" ? m.response.error : "request not accepted"}`);
      return;
    }
    if (m.type === "assistant" && this.deps.onNote) {
      const content = (msg as { message?: { content?: unknown } }).message?.content;
      for (const c of Array.isArray(content) ? content : []) {
        const block = c as { type?: unknown; name?: unknown; input?: { text?: unknown } };
        if (block.type === "tool_use" && block.name === NOTE_TOOL && typeof block.input?.text === "string" && block.input.text.trim()) this.deps.onNote(workstreamId, block.input.text.trim().slice(0, 2000));
      }
      return;
    }
    if (m.type !== "result") return;
    if (m.is_error === true && typeof m.result === "string") live.errorText = m.result;
    const n = (v: unknown) => (typeof v === "number" && Number.isFinite(v) ? v : 0);
    // The prompt size of the turn's last call: what the next turn starts from.
    const contextTokens = m.usage ? n(m.usage.input_tokens) + n(m.usage.cache_read_input_tokens) + n(m.usage.cache_creation_input_tokens) : undefined;
    // total_cost_usd is the process's running total; a smaller one than
    // seen means a new count, all of it new.
    const total = (m as { total_cost_usd?: unknown }).total_cost_usd;
    let spent = 0;
    if (typeof total === "number" && Number.isFinite(total) && total >= 0) {
      spent = total >= live.costSeen ? total - live.costSeen : total;
      live.costSeen = total;
    }
    live.busy = false;
    live.inFlight = undefined;
    const answeredBriefing = live.briefing === true;
    live.briefing = false;
    if (m.is_error !== true) this.crashes.delete(workstreamId);
    const row = this.setRow(workstreamId, {
      ...(m.is_error !== true ? { state: "live" as const } : {}),
      lastTurnAt: this.clock().toISOString(),
      ...(typeof m.session_id === "string" && m.session_id ? { sessionId: m.session_id } : {}),
      ...(contextTokens !== undefined ? { contextTokens } : {}),
      ...(spent > 0 ? { spendTodayUsd: this.row(workstreamId).spendTodayUsd + spent } : {}),
    });
    // §4.6: the cap reached stops it for the day; cards take over.
    const ws = this.deps.workstreams.get(workstreamId);
    if (ws && this.overCap(row, ws)) {
      void this.stopForCap(workstreamId, ws, async () => {
        await this.endProcess(workstreamId, live, "stop");
        this.revokeToken(live);
      });
      return;
    }
    // §4.1: past 70% of the model's window, a fresh start. Input waiting
    // goes after the new briefing. Never right after a briefing: a fresh
    // start couldn't shrink that, and would only loop.
    const window = live.contextWindow;
    if (!answeredBriefing && contextTokens !== undefined && contextTokens > CONTEXT_REFRESH_SHARE * window) {
      void this.freshStart(workstreamId, `the context reached ${Math.round((contextTokens / window) * 100)}% of the model's ${Math.round(window / 1000)}k window`);
      return;
    }
    this.pump(workstreamId, live);
    if (!live.busy) this.armIdle(workstreamId, live);
  }

  private armIdle(workstreamId: string, live: Live): void {
    if (live.idleTimer) clearTimeout(live.idleTimer);
    live.idleTimer = setTimeout(() => {
      if (this.live.get(workstreamId) !== live || live.busy || (this.queues.get(workstreamId)?.length ?? 0) > 0) return;
      void this.endProcess(workstreamId, live, "idle");
    }, this.deps.idleMs ?? IDLE_MS);
  }

  /** Closes stdin and waits for the exit, sending SIGTERM after the grace. */
  private async endProcess(workstreamId: string, live: Live, reason: ExitReason): Promise<void> {
    if (live.idleTimer) clearTimeout(live.idleTimer);
    live.idleTimer = undefined;
    if (!live.exiting) {
      live.exiting = reason;
      if (reason === "idle") this.setRow(workstreamId, { state: "idle" });
      live.proc.endInput();
      const kill = setTimeout(() => live.proc.kill("SIGTERM"), reason === "idle" ? (this.deps.stopGraceMs ?? STOP_GRACE_MS) : 0);
      void live.proc.done.finally(() => clearTimeout(kill));
    }
    await live.proc.done.catch(() => undefined);
  }

  private async onExit(workstreamId: string, ws: Workstream, harness: Harness, live: Live, code: number, spawnError?: string): Promise<void> {
    // The token ends with its process, however it ended: stop, idle,
    // shutdown or crash. The next process gets a fresh one.
    this.revokeToken(live);
    if (live.idleTimer) clearTimeout(live.idleTimer);
    for (const entry of live.transcriber.flush()) this.record(workstreamId, entry);
    if (this.live.get(workstreamId) === live) this.live.delete(workstreamId);
    if (live.inFlight !== undefined && !live.briefing) {
      // Not answered: it goes again with the next turn. A briefing never
      // does: a fresh start builds a new one from the board as it is then.
      this.queues.set(workstreamId, [live.inFlight, ...(this.queues.get(workstreamId) ?? [])]);
      live.inFlight = undefined;
    }
    const reason: ExitReason | undefined = live.proc.killedForShutdown() ? "shutdown" : live.exiting;
    if (reason === "stop") return;
    if (reason === "shutdown") {
      this.setRow(workstreamId, { state: "idle" });
      return;
    }
    if (reason === "idle") {
      // Input arrived while it was exiting: start it again, resuming.
      if ((this.queues.get(workstreamId)?.length ?? 0) > 0) void this.start(workstreamId);
      return;
    }

    const text = `${live.errorText}\n${live.stderrTail}`;
    if (harnessLimitOf({ ok: false, summary: text }) === "untrusted-workspace") {
      const r = await this.refuseUntrusted(ws, join(this.deps.homeDir ?? homedir(), ".wissel", "coordinator", workstreamId), harness);
      if (!r.ok && wantedOf(this.deps.workstreams.get(workstreamId))) this.backOff(workstreamId, r.error);
      return;
    }
    const detail = spawnError ?? (live.errorText || live.stderrTail.trim().split("\n").pop() || "no output");
    const lastError = `claude exited ${code}: ${detail}`.slice(0, 1000);
    // A wanted session: keep-alive restarts it, after its backoff.
    if (this.keepAliveCrash(workstreamId, lastError)) {
      this.log(`coordinator session ${ws.name}: crashed; keep-alive restarts it: ${lastError}`);
      return;
    }
    const crashes = (this.crashes.get(workstreamId) ?? 0) + 1;
    this.crashes.set(workstreamId, crashes);
    const backoff = this.deps.backoffMs ?? CRASH_BACKOFF_MS;
    if (crashes > backoff.length) {
      this.crashes.delete(workstreamId);
      this.setRow(workstreamId, { state: "failed", lastError });
      this.log(`coordinator session ${ws.name}: failed after ${crashes} crashes in a row: ${lastError}`);
      await this.raiseOwnerTask({
        title: `The coordinator session for ${ws.name} keeps crashing`,
        why: `The coordinator session crashed ${crashes} times in a row, the last time with: ${lastError}. The workstream is back on decision cards until the session is restarted.`,
        steps: [`Check that the ${harness.id} account can run claude${harness.env?.CLAUDE_CONFIG_DIR ? ` (CLAUDE_CONFIG_DIR=${harness.env.CLAUDE_CONFIG_DIR})` : ""}`, "Restart the coordinator session"],
      });
      return;
    }
    const wait = backoff[crashes - 1]!;
    this.setRow(workstreamId, { state: "starting", lastError });
    this.log(`coordinator session ${ws.name}: crashed (${crashes} in a row), restarting in ${Math.round(wait / 1000)}s: ${lastError}`);
    this.retryTimers.set(
      workstreamId,
      setTimeout(() => {
        this.retryTimers.delete(workstreamId);
        void this.start(workstreamId);
      }, wait),
    );
  }
}
