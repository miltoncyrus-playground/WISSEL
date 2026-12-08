// The tmux host (docs/SDD-coordinator-tmux.md §4.1, card 1). The
// coordinator session as the full interactive `claude`, in a detached tmux
// session on Wissel's own tmux server (`tmux -L wissel`), one per
// workstream. You attach to it with `tmux -L wissel attach -t <name>`.
//
// CoordinatorSessionHost (coordinator-session.ts) keeps everything the two
// hosts share: the row and its store, the checks before a start (mode,
// sign-in, cap, harness, trust), the briefing, the token, the transcript
// and the owner tasks. It hands a workstream whose `coordinator.host` is
// "tmux" to this host for the process itself: start, send, stop, restart,
// state, and the hooks that say when a turn starts and ends.
//
// Lifecycle (§4.1):
// - starting -> live on the first Stop hook (hook(), which
//   POST /workstreams/:id/session/hook calls); a resumed session, which has
//   no first turn to answer, goes live on its SessionStart.
// - No idle exit: an idle interactive session costs nothing.
// - A dead pane (the pane-died hook, plus a poll of #{pane_dead}) is a
//   crash: the same 1, 5, 15 minute backoff as the stream host, then
//   `failed` with an owner task. A restart runs `claude --resume` in a
//   fresh pane. A wanted session (a project's coordinator) is handed to
//   keep-alive instead (ctx.keepAliveCrash): 1, 5, then 30 minutes, never
//   `failed` (docs/SDD-project-coordinator.md §4.2).
// - Board start: reconnect() adopts every session has-session finds.
// - Board shutdown leaves the sessions running. Stop sends /exit, waits,
//   then kill-session.
// - The transcript (§4.4, card 4): a TranscriptTail per live session reads
//   claude's session JSONL into the transcript store, and its usage into
//   spendTodayUsd and contextTokens; the spend cap stops the session.
// - Input (§4.3, card 3): queued, never typed. While the session is idle
//   and its prompt line is empty, a one-line nudge ("2 new events. Call
//   wissel_inbox.") goes in as a bracketed paste; the session reads the
//   payload, fenced, through the wissel_inbox tool (takeInbox).
// - Attach (§4.5, card 5): attachCommand() is the line the window shows;
//   the client-attached and client-detached hooks make `terminal` entries.
//   The browser terminal is src/services/terminal-bridge.ts.
//
// CLI version (§9). NOT YET CHECKED on the real CLI: see the checklist in
// scripts/spike-coordinator-tmux.ts. The stand-in's interactive mode
// (test/fixtures/claude-stream/interactive.ts) pins what this host relies
// on until then.
import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { writeFile } from "node:fs/promises";
import { homedir, userInfo } from "node:os";
import { join } from "node:path";
import type { Harness } from "../core/types.ts";
import { harnessLimitOf } from "../core/harness-limit.ts";
import type { NewOwnerTask } from "./owner-tasks.ts";
import type { NewTranscriptEntry } from "./coordinator-transcript.ts";
import { TranscriptTail, type TailUsage, type WisselInput } from "./coordinator-transcript-tail.ts";
import { COORDINATOR_ALLOWED_TOOLS, COORDINATOR_SESSION_ENV, CRASH_BACKOFF_MS, EVENTS_HEADER, MCP_CONFIG_FILE, MCP_SERVER_PATH, NOTE_TOOL, OWNER_MESSAGE_HEADER, mcpConfigFor, type CoordinatorSessionDeps, type CoordinatorSessionRow, type StartOutcome } from "./coordinator-session.ts";
import type { Workstream } from "./workstreams.ts";
import { detectSupervisor, type Supervisor } from "./restart-when-idle.ts";

/** Wissel's own tmux server: never the owner's default socket. */
export const TMUX_SOCKET = "wissel";
/** The systemd scope the server runs in, outside wissel.service's cgroup. */
export const TMUX_SCOPE_UNIT = "wissel-tmux";
/** How often a live pane is checked, the backstop to the pane-died hook. */
export const PANE_POLL_MS = 30_000;
/** How long Stop waits for /exit before kill-session. */
export const EXIT_WAIT_MS = 10_000;
export const TMUX_WIDTH = 200;
export const TMUX_HEIGHT = 50;
/** The briefing, in the workspace, for --append-system-prompt-file. */
export const BRIEFING_FILE = "briefing.md";
/** The per-session settings file with the hooks (card 2 fills them). */
export const HOOKS_FILE = "wissel-hooks.json";
/** The first turn of a fresh session (§4.1). */
export const FIRST_TURN = "Read the briefing and say you are ready.";

/** How often a waiting nudge checks the prompt again (§4.3). */
export const PROMPT_RETRY_MS = 5000;
/** How long a nudge waits for an empty prompt before it goes to the chat
 *  view instead, until the session's next Stop (§4.3). */
export const PROMPT_WAIT_MS = 2 * 60 * 1000;
/** The MCP tool the nudge names (src/mcp/wissel-coordinator.ts, §4.6). */
export const INBOX_TOOL_NAME = "wissel_inbox";
/** How every nudge ends. */
export const NUDGE_TAIL = `Call ${INBOX_TOOL_NAME}.`;

/** What one queued input holds: events, an owner message, or a request
 *  of its own (sendTurn, e.g. triage-red). Read from the headers
 *  CoordinatorSessionHost puts on what it sends. */
export interface InputCounts {
  events: number;
  owner: number;
  requests: number;
}

export function inputCounts(text: string): InputCounts {
  if (text.startsWith(OWNER_MESSAGE_HEADER)) return { events: 0, owner: 1, requests: 0 };
  if (text.startsWith(EVENTS_HEADER)) {
    // One "- " line per event (sessionEventText); a fenced payload is
    // pretty JSON, whose lines never start with "- ".
    const n = text.split("\n").filter((l) => l.startsWith("- ")).length;
    return { events: Math.max(1, n), owner: 0, requests: 0 };
  }
  return { events: 0, owner: 0, requests: 1 };
}

/** The one line pasted into the session instead of the payload (§4.3),
 *  e.g. "3 new events and 1 owner message. Call wissel_inbox." */
export function nudgeText(texts: string[]): string {
  const c = texts.map(inputCounts).reduce((a, b) => ({ events: a.events + b.events, owner: a.owner + b.owner, requests: a.requests + b.requests }), { events: 0, owner: 0, requests: 0 });
  const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? "" : "s"}`;
  const parts = [...(c.events ? [plural(c.events, "new event")] : []), ...(c.owner ? [plural(c.owner, "owner message")] : []), ...(c.requests ? [plural(c.requests, "request")] : [])];
  const list = parts.length > 1 ? `${parts.slice(0, -1).join(", ")} and ${parts.at(-1)}` : (parts[0] ?? "Nothing new");
  return `${list}. ${NUDGE_TAIL}`;
}

/** A prompt line: an optional box edge, then ">" (or "❯"), then what is
 *  typed. */
const PROMPT_LINE = /^\s*[│┃|]?\s*[>❯]\s?(.*)$/;

/**
 * Whether the pane's prompt line is empty (§4.3): the last prompt line on
 * the screen has nothing after its ">", box edges aside. No prompt line
 * at all counts as not empty, so Wissel waits rather than type into
 * something it can't read. The stand-in pins this shape; the real CLI's
 * prompt (a placeholder shown in an empty prompt, say) is for card 1's
 * spike to check (§9).
 */
export function promptLineEmpty(screen: string): boolean {
  const lines = screen.split("\n");
  for (let i = lines.length - 1; i >= 0; i--) {
    const m = PROMPT_LINE.exec(lines[i]!.replace(/\s+$/, ""));
    if (m) return m[1]!.replace(/\s*[│┃|]\s*$/, "").trim() === "";
  }
  return false;
}

/** The tmux session's name: "wissel-coord-<first 8 of workstreamId>". */
export const tmuxSessionName = (workstreamId: string): string => `wissel-coord-${workstreamId.slice(0, 8)}`;

/** The command that attaches a terminal to the session (§4.5), as the
 *  window shows it: `tmux -L wissel attach -t wissel-coord-<ws8>`. */
export const attachCommand = (name: string, socket: string = TMUX_SOCKET): string => `tmux -L ${socket} attach -t ${name}`;

/** The pids of the tmux control-mode clients the browser terminal bridge
 *  runs (src/services/terminal-bridge.ts). Their attaches are recorded by
 *  the websocket, with who is signed in, so the client-attached hook skips
 *  them. */
export const bridgeClientPids = new Set<number>();

/** One client attached to a session, from list-clients. */
export interface TmuxClient {
  pid: number;
  tty: string;
  user: string;
  termname: string;
  control: boolean;
  readOnly: boolean;
}

const CLIENT_FORMAT = ["#{client_pid}", "#{client_tty}", "#{client_user}", "#{client_termname}", "#{client_control_mode}", "#{client_readonly}"].join("\t");

export function parseClients(stdout: string): TmuxClient[] {
  return stdout
    .split("\n")
    .filter((l) => l.trim())
    .map((l) => {
      const [pid, tty, user, termname, control, readOnly] = l.split("\t");
      return { pid: Number(pid), tty: tty ?? "", user: user ?? "", termname: termname ?? "", control: control === "1", readOnly: readOnly === "1" };
    })
    .filter((c) => Number.isInteger(c.pid) && c.pid > 0);
}

/** A "terminal" transcript entry's text for a client attaching or
 *  detaching (§4.5): who, and from where. */
export function clientEntryText(c: TmuxClient, event: "attached" | "detached", fallbackUser: string): string {
  const who = c.user || fallbackUser;
  const where = c.control ? "tmux control mode" : c.tty ? `${c.tty}${c.termname ? `, ${c.termname}` : ""}` : "a terminal";
  return `${who} ${event === "attached" ? "attached to" : "detached from"} the session (${where}${c.readOnly ? ", read-only" : ""})`;
}

/** Where claude keeps a session's JSONL: <config dir>/projects/<cwd with
 *  every non-alphanumeric as "-">/<sessionId>.jsonl. The SessionStart hook
 *  gives the real path and replaces this guess. */
export function claudeTranscriptPath(cwd: string, sessionId: string, env: Record<string, string | undefined> = {}, home = homedir()): string {
  return join(env.CLAUDE_CONFIG_DIR ?? join(home, ".claude"), "projects", cwd.replace(/[^a-zA-Z0-9]/g, "-"), `${sessionId}.jsonl`);
}

// ---------------------------------------------------------------------------
// tmux itself.

export interface TmuxResult {
  code: number;
  stdout: string;
  stderr: string;
}

export interface TmuxOptions {
  /** The -L socket. Default TMUX_SOCKET; tests use wissel-test-<random>. */
  socket?: string;
  /** The tmux binary. Default "tmux". */
  binary?: string;
  /** The server's config file (-f). Default /dev/null, so the owner's
   *  ~/.tmux.conf (plugins, hooks, a different shell) stays out. */
  configFile?: string;
  /** Start the server with `systemd-run --user --scope` so it lives outside
   *  the service's cgroup. Default: when systemd-run is on PATH and a user
   *  session bus is there. Tests set false. */
  systemdScope?: boolean;
  /** Who restarts the board. Default detectSupervisor(process.env). */
  supervisor?: Supervisor;
  /** Whether `setsid` is on PATH. Default Bun.which("setsid"). */
  setsid?: boolean;
  log?: (line: string) => void;
}

/**
 * What a new tmux server is started under, so it outlives a board restart
 * (docs/SDD-first-users.md §3.4):
 * - systemd: its own scope (`systemd-run --user --scope`), since the
 *   unit's KillMode would otherwise take it down.
 * - launchd: nothing. The plist's AbandonProcessGroup=true stops launchd
 *   killing the board's process group when it exits.
 * - the plain script supervisor (`bun run serve:supervised`): `setsid`,
 *   where it exists, so a Ctrl-C or a closed terminal doesn't reach the
 *   server. Where it doesn't (stock macOS), the server stops with the
 *   board's session, and the next start begins a fresh one.
 * - no supervisor: nothing; the board isn't restarted anyway.
 * "scope" means try systemd-run first and fall back to a plain start.
 */
export function serverStartPrefix(o: { scope: boolean; supervisor: Supervisor | undefined; setsid: boolean }): { kind: "scope" | "setsid" | "plain"; prefix: string[] } {
  if (o.scope) return { kind: "scope", prefix: [] };
  if (o.supervisor === "script" && o.setsid) return { kind: "setsid", prefix: ["setsid"] };
  return { kind: "plain", prefix: [] };
}

/** One tmux server, by its socket. Every call is `tmux -L <socket> ...`. */
export class Tmux {
  readonly socket: string;
  private readonly binary: string;
  private readonly configFile: string;
  private readonly scope: boolean;
  private readonly start: ReturnType<typeof serverStartPrefix>;
  private readonly log: (line: string) => void;

  constructor(opts: TmuxOptions = {}) {
    this.socket = opts.socket ?? TMUX_SOCKET;
    this.binary = opts.binary ?? "tmux";
    this.configFile = opts.configFile ?? "/dev/null";
    this.scope = opts.systemdScope ?? (process.platform === "linux" && Bun.which("systemd-run") !== null && Boolean(process.env.XDG_RUNTIME_DIR || process.env.DBUS_SESSION_BUS_ADDRESS));
    const supervisor = "supervisor" in opts ? opts.supervisor : detectSupervisor(process.env);
    this.start = serverStartPrefix({ scope: this.scope, supervisor, setsid: opts.setsid ?? Bun.which("setsid") !== null });
    this.log = opts.log ?? ((l) => console.log(l));
  }

  /** Whether tmux is installed at all. */
  static available(binary = "tmux"): boolean {
    return Bun.which(binary) !== null;
  }

  /** The env every tmux call gets: the board's own, minus TMUX. */
  env(): Record<string, string> {
    // A board running inside the owner's tmux must not talk to that one.
    const { TMUX: _t, TMUX_PANE: _p, ...rest } = process.env;
    return rest as Record<string, string>;
  }

  /** argv up to the tmux command. */
  base(): string[] {
    return [this.binary, "-L", this.socket, "-f", this.configFile];
  }

  async run(args: string[], stdin?: string, prefix: string[] = []): Promise<TmuxResult> {
    const proc = Bun.spawn([...prefix, ...this.base(), ...args], { env: this.env(), stdin: stdin !== undefined ? new Blob([stdin]) : "ignore", stdout: "pipe", stderr: "pipe" });
    const [stdout, stderr, code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
    return { code, stdout, stderr };
  }

  /** The server answers (it exits with its last session). */
  async serverRunning(): Promise<boolean> {
    return (await this.run(["list-sessions"])).code === 0;
  }

  async hasSession(name: string): Promise<boolean> {
    return (await this.run(["has-session", "-t", `=${name}`])).code === 0;
  }

  /**
   * Runs `args` (a new-session) on the server, starting the server first
   * if need be. A server this starts runs in its own systemd scope when
   * systemd is there, since wissel.service's KillMode would kill it on
   * every restart otherwise. A refused scope falls back to a plain start.
   * Elsewhere serverStartPrefix decides (setsid under the script
   * supervisor, nothing under launchd).
   */
  async startSession(args: string[]): Promise<TmuxResult> {
    if (this.start.kind === "setsid" && !(await this.serverRunning())) {
      return this.run(args, undefined, this.start.prefix);
    }
    if (this.scope && !(await this.serverRunning())) {
      const r = await this.run(args, undefined, ["systemd-run", "--user", "--scope", "--quiet", "--collect", "--unit", `${TMUX_SCOPE_UNIT}-${this.socket}`]);
      if (r.code === 0) return r;
      this.log(`coordinator tmux: systemd-run refused (${(r.stderr || r.stdout).trim().split("\n").pop()}); starting the tmux server without its own scope`);
      // The server may have started even so; the plain call below joins it.
    }
    return this.run(args);
  }

  /** Blocks until `channel` is signalled (`wait-for -S`). A signal sent with
   *  nobody waiting is kept, so the next wait returns at once. */
  waitFor(channel: string): { done: Promise<number>; cancel: () => void } {
    const proc = Bun.spawn([...this.base(), "wait-for", channel], { env: this.env(), stdin: "ignore", stdout: "ignore", stderr: "ignore" });
    return {
      done: proc.exited,
      cancel: () => {
        try {
          proc.kill();
        } catch {
          // already gone
        }
      },
    };
  }

  /** The pane's state, or undefined when the session is gone. */
  async pane(name: string): Promise<{ dead: boolean; status?: number; pid?: number } | undefined> {
    const r = await this.run(["display-message", "-p", "-t", `=${name}:`, "#{pane_dead} #{pane_dead_status} #{pane_pid}"]);
    if (r.code !== 0) return undefined;
    const [dead, status, pid] = r.stdout.trim().split(" ");
    return { dead: dead === "1", ...(status ? { status: Number(status) } : {}), ...(pid ? { pid: Number(pid) } : {}) };
  }

  /** The pane's last lines, as text. */
  async capture(name: string, lines = 50): Promise<string> {
    const r = await this.run(["capture-pane", "-p", "-J", "-t", `=${name}:`, "-S", `-${lines}`]);
    return r.code === 0 ? r.stdout : "";
  }

  /** A bracketed paste (load-buffer, paste-buffer -p) and then Enter: one
   *  turn, whatever newlines the text holds. */
  async pasteAndSubmit(name: string, text: string): Promise<boolean> {
    const buffer = `wissel-${name}`;
    if ((await this.run(["load-buffer", "-b", buffer, "-"], text)).code !== 0) return false;
    if ((await this.run(["paste-buffer", "-p", "-d", "-b", buffer, "-t", `=${name}:`])).code !== 0) return false;
    return (await this.run(["send-keys", "-t", `=${name}:`, "Enter"])).code === 0;
  }

  /** Types `text` literally and presses Enter (a slash command). */
  async typeAndSubmit(name: string, text: string): Promise<boolean> {
    if ((await this.run(["send-keys", "-t", `=${name}:`, "-l", text])).code !== 0) return false;
    return (await this.run(["send-keys", "-t", `=${name}:`, "Enter"])).code === 0;
  }

  /** The clients attached to the session, or undefined when it is gone. */
  async clients(name: string): Promise<TmuxClient[] | undefined> {
    const r = await this.run(["list-clients", "-t", `=${name}`, "-F", CLIENT_FORMAT]);
    return r.code === 0 ? parseClients(r.stdout) : undefined;
  }

  async killSession(name: string): Promise<void> {
    await this.run(["kill-session", "-t", `=${name}`]);
  }

  async killServer(): Promise<void> {
    await this.run(["kill-server"]);
  }
}

// ---------------------------------------------------------------------------
// The host.

/** What a hook posts (claude's hook input, the fields Wissel reads). */
export interface SessionHookInput {
  hook_event_name: string;
  session_id?: string;
  transcript_path?: string;
  /** SessionStart: "startup", "resume", "clear" or "compact". */
  source?: string;
  [key: string]: unknown;
}

/** What the hook route answers claude with (its stdout), or why it refused. */
export type HookOutcome = { ok: true; output: Record<string, unknown> } | { ok: false; error: string };

/** How long claude waits for one hook command, in seconds. */
export const HOOK_TIMEOUT_S = 30;
/** The hooks the settings file sets (§4.2). */
export const SESSION_HOOK_EVENTS = ["SessionStart", "UserPromptSubmit", "PreToolUse", "Stop"] as const;

const shQuote = (s: string) => `'${s.replace(/'/g, `'\\''`)}'`;

/**
 * The settings file for --settings (§4.2): each hook is a command that
 * posts claude's hook input to POST <board>/workstreams/<id>/session/hook
 * and prints the answer, which claude reads as the hook's output. The
 * token is $WISSEL_TOKEN from the pane's env (set with -e), never written
 * here. PreToolUse fails closed: a board that doesn't answer denies the
 * tool (exit 2), so nothing waits at a permission prompt.
 */
export function hooksSettingsFor(boardUrl: string, workstreamId: string): { hooks: Record<string, unknown[]> } {
  const url = `${boardUrl.replace(/\/$/, "")}/workstreams/${encodeURIComponent(workstreamId)}/session/hook`;
  const curl = `curl -sS -f --max-time ${HOOK_TIMEOUT_S - 5} -X POST -H "Authorization: Bearer $WISSEL_TOKEN" -H 'Content-Type: application/json' --data-binary @- ${shQuote(url)}`;
  const failClosed = `${curl} || { echo "the Wissel board did not answer the PreToolUse hook, so the tool is denied" >&2; exit 2; }`;
  const hook = (command: string) => ({ type: "command", command, timeout: HOOK_TIMEOUT_S });
  return {
    hooks: Object.fromEntries(SESSION_HOOK_EVENTS.map((e) => [e, [e === "PreToolUse" ? { matcher: "*", hooks: [hook(failClosed)] } : { hooks: [hook(curl)] }]])),
  };
}

/** Whether `tool` is one of COORDINATOR_ALLOWED_TOOLS (names, or prefixes
 *  ending in "*", split by commas or spaces). */
export function coordinatorToolAllowed(tool: string, allowed: string = COORDINATOR_ALLOWED_TOOLS): boolean {
  return allowed
    .split(/[\s,]+/)
    .filter(Boolean)
    .some((p) => (p.endsWith("*") ? tool.startsWith(p.slice(0, -1)) : tool === p));
}

/** claude's PreToolUse output that denies the call, with `reason` shown to
 *  the model. */
export const preToolUseDeny = (reason: string): Record<string, unknown> => ({ hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "deny", permissionDecisionReason: reason } });

/** The tmux host's own settings, beside CoordinatorSessionDeps. */
export interface TmuxHostOptions extends TmuxOptions {
  /** Default PANE_POLL_MS. */
  pollMs?: number;
  /** Default EXIT_WAIT_MS. */
  exitWaitMs?: number;
  /** The board the hooks post to: http://127.0.0.1:<port>. With it the
   *  settings file is hooksSettingsFor(boardUrl); without it (and without
   *  hooksSettings) the file sets no hooks. */
  boardUrl?: string;
  /** The settings JSON passed with --settings, instead of the hooks
   *  boardUrl gives. Tests use it. */
  hooksSettings?: (ws: Workstream, folder: string) => Record<string, unknown>;
  /** The transcript tailer's poll (§4.4). Default TAIL_POLL_MS. */
  tailPollMs?: number;
  /** Default PROMPT_RETRY_MS. */
  promptRetryMs?: number;
  /** Default PROMPT_WAIT_MS. */
  promptWaitMs?: number;
}

/** What the tmux host borrows from CoordinatorSessionHost. */
export interface TmuxHostContext {
  deps: CoordinatorSessionDeps;
  row(workstreamId: string): CoordinatorSessionRow;
  setRow(workstreamId: string, patch: Partial<Omit<CoordinatorSessionRow, "workstreamId">>): CoordinatorSessionRow;
  record(workstreamId: string, entry: NewTranscriptEntry): void;
  raiseOwnerTask(task: NewOwnerTask): Promise<void>;
  briefing(ws: Workstream): Promise<string>;
  refuseUntrusted(ws: Workstream, folder: string, harness: Harness): Promise<StartOutcome>;
  /** A crash of a wanted session: keep-alive takes it (true), and this
   *  host neither retries nor fails it. */
  keepAliveCrash?(workstreamId: string, lastError: string): boolean;
  /** CoordinatorSessionHost.start: every check again, then launch(). */
  start(workstreamId: string): Promise<StartOutcome>;
  /** Today's spend has reached the workstream's cap (§4.6 of the session SDD). */
  capReached(workstreamId: string): boolean;
  /** Stops the session for the day, as the stream host does at the cap. */
  stopForCap(workstreamId: string): Promise<void>;
  clock(): Date;
  log(line: string): void;
}

interface TmuxLive {
  name: string;
  ws: Workstream;
  harness: Harness;
  folder: string;
  /** Launched with --resume: it goes live on SessionStart. */
  resumed: boolean;
  stopping: boolean;
  revoke?: () => void;
  waiter?: { cancel: () => void };
  poll?: ReturnType<typeof setInterval>;
  checking?: Promise<void>;
  /** Reads claude's session JSONL into the transcript (§4.4). */
  tail?: TranscriptTail;
  /** Texts Wissel pasted (and the first turn) not yet seen in the JSONL:
   *  their user lines are not the owner's (wisselInput). */
  pasted: string[];
  /** Hook order: the seq of the last UserPromptSubmit and the last Stop.
   *  Idle needs the Stop after the prompt (or no prompt seen yet). */
  hookSeq: number;
  promptSeq: number;
  stopSeq: number;
  /** The pump running now, and whether it should run once more after. */
  pumping?: Promise<void>;
  pumpAgain?: boolean;
  /** Waiting for an empty prompt: since when, and the next check. */
  promptSince?: number;
  promptTimer?: ReturnType<typeof setTimeout>;
  /** The wait ran out and the nudge went to the chat view: the next Stop
   *  tries again. */
  gaveUp?: boolean;
  /** The clients attached when last looked (§4.5), by pid, each marked
   *  when it is the browser bridge's own. Undefined until the first look. */
  clients?: Map<number, TmuxClient & { bridge: boolean }>;
  /** The client-attached and client-detached hooks' wait-for. */
  clientsWaiter?: { cancel: () => void };
  /** The look at the clients running now: one at a time. */
  clientsLook?: Promise<void>;
}

/** One queued input: the payload, and whether a nudge has named it. */
interface QueuedInput {
  text: string;
  announced: boolean;
}

/** How many pasted texts are remembered for the tailer. */
const PASTED_MEMORY = 20;
const squash = (t: string) => t.replace(/\s+/g, " ").trim();

/** What a user line is, when it is Wissel's own input (else the owner typed
 *  it in the terminal: undefined). The first turn goes on the command line
 *  and nothing records it, so it is an `event`. Everything else Wissel
 *  pastes came through sendOwnerMessage, sendEvent or sendTurn, which
 *  record it (as `owner` or `event`) when it is sent: "recorded", so the
 *  chat shows it once. Texts this board pasted are matched (and forgotten)
 *  one by one; after a board restart, which forgets them, the first turn
 *  and the headers Wissel's turns start with tell. */
export function wisselInput(pasted: string[], text: string): WisselInput | undefined {
  const t = squash(text);
  const i = pasted.findIndex((p) => squash(p) === t);
  if (i >= 0) pasted.splice(i, 1);
  if (t === FIRST_TURN) return "event";
  // A nudge (§4.3): what it names was recorded when it was sent.
  if (i >= 0 || t.startsWith(squash(EVENTS_HEADER)) || t.startsWith(squash(OWNER_MESSAGE_HEADER)) || t.endsWith(NUDGE_TAIL)) return "recorded";
  return undefined;
}

export class TmuxSessionHost {
  readonly tmux: Tmux;
  private readonly live = new Map<string, TmuxLive>();
  private readonly queues = new Map<string, QueuedInput[]>();
  private readonly crashes = new Map<string, number>();
  private readonly retryTimers = new Map<string, ReturnType<typeof setTimeout>>();
  private readonly opts: TmuxHostOptions;

  constructor(private readonly ctx: TmuxHostContext) {
    this.opts = ctx.deps.tmux ?? {};
    this.tmux = new Tmux({ ...this.opts, log: this.opts.log ?? ((l) => ctx.log(l)) });
  }

  isRunning(workstreamId: string): boolean {
    return this.live.has(workstreamId);
  }

  /** A crash backoff is waiting to start it again. */
  retrying(workstreamId: string): boolean {
    return this.retryTimers.has(workstreamId);
  }

  /** Input waiting for the session to read it with wissel_inbox. */
  queued(workstreamId: string): string[] {
    return (this.queues.get(workstreamId) ?? []).map((q) => q.text);
  }

  /** wissel_inbox (§4.6): everything waiting, oldest first, taken off the
   *  queue (delivered on read). */
  takeInbox(workstreamId: string): string[] {
    const q = this.queued(workstreamId);
    this.queues.delete(workstreamId);
    return q;
  }

  state(workstreamId: string): CoordinatorSessionRow {
    return this.ctx.row(workstreamId);
  }

  /** Drops the waiting input (the spend cap stopped the session). */
  dropQueue(workstreamId: string): void {
    this.queues.delete(workstreamId);
  }

  /** Queues `text` without starting anything. */
  enqueue(workstreamId: string, text: string): void {
    const q = this.queues.get(workstreamId) ?? [];
    q.push({ text, announced: false });
    this.queues.set(workstreamId, q);
  }

  /** Queues `text` and nudges the session at the next idle moment with an
   *  empty prompt. Not running: starts it. */
  async send(workstreamId: string, text: string): Promise<StartOutcome> {
    this.enqueue(workstreamId, text);
    const live = this.live.get(workstreamId);
    if (live && !live.stopping) {
      await this.pump(workstreamId, "send");
      return { ok: true };
    }
    if (live || this.retryTimers.has(workstreamId)) return { ok: true };
    return this.ctx.start(workstreamId);
  }

  /**
   * Starts claude in the workstream's tmux session, after every check
   * CoordinatorSessionHost runs. A session already there with a live pane
   * is adopted; one with a dead pane gets a fresh pane (respawn-pane).
   * Resumes when the row has a session id; else a fresh session id, a new
   * briefing file and the first turn.
   */
  async launch(ws: Workstream, harness: Harness, folder: string): Promise<StartOutcome> {
    const id = ws.id;
    if (this.live.has(id)) return { ok: true };
    const name = tmuxSessionName(id);
    const there = await this.tmux.pane(name);
    if (there && !there.dead) {
      this.adopt(ws, harness, folder, name, true);
      this.ctx.setRow(id, { host: "tmux", tmuxSession: name, ...(this.ctx.row(id).state === "live" ? {} : { state: "starting" as const }) });
      return { ok: true };
    }

    const row = this.ctx.row(id);
    const resumeId = row.sessionId;
    const sessionId = resumeId ?? randomUUID();
    const briefingFile = join(folder, BRIEFING_FILE);
    // A resumed session needs the briefing again: the appended system
    // prompt isn't kept in claude's session file. A fresh one gets a new one.
    if (!resumeId || !existsSync(briefingFile)) {
      const briefing = await this.ctx.briefing(ws);
      await writeFile(briefingFile, `${briefing}\n`);
      if (!resumeId) {
        this.ctx.setRow(id, { briefedAt: this.ctx.clock().toISOString() });
        this.ctx.record(id, { kind: "system", text: "Briefing sent: a fresh session, briefed from the board", data: { briefing } });
      }
    }
    const mcpConfig = join(folder, MCP_CONFIG_FILE);
    await writeFile(mcpConfig, `${JSON.stringify(mcpConfigFor(this.ctx.deps.mcpServerCommand ?? [process.execPath, "run", MCP_SERVER_PATH]), null, 2)}\n`);
    const hooksFile = join(folder, HOOKS_FILE);
    const settings = this.opts.hooksSettings?.(ws, folder) ?? (this.opts.boardUrl ? hooksSettingsFor(this.opts.boardUrl, id) : {});
    await writeFile(hooksFile, `${JSON.stringify(settings, null, 2)}\n`);

    const creds = this.ctx.deps.credentials?.(ws);
    if (creds && !creds.ok) {
      const error = `no coordinator token: ${creds.error}`;
      this.ctx.setRow(id, { state: "stopped", lastError: error });
      return { ok: false, error };
    }
    // The harness env and the token go in with -e on new-session, never on
    // claude's command line. Empty values keep the board's own out.
    const env: Record<string, string> = { ...(harness.env ?? {}), ...COORDINATOR_SESSION_ENV, ANTHROPIC_API_KEY: "", ANTHROPIC_AUTH_TOKEN: "", WISSEL_TOKEN: "", WISSEL_API_URL: "", ...(creds?.ok ? creds.env : {}), WISSEL_WORKSTREAM_ID: id, ...(this.ctx.deps.extraEnv ?? {}) };
    const cmd = [...(this.ctx.deps.command ?? ["claude"]), ...(resumeId ? ["--resume", resumeId] : ["--session-id", sessionId]), "-n", `wissel coordinator: ${ws.name}`.slice(0, 80), "--settings", hooksFile, "--mcp-config", mcpConfig, "--strict-mcp-config", "--allowedTools", COORDINATOR_ALLOWED_TOOLS, "--append-system-prompt-file", briefingFile];
    if (harness.model) cmd.push("--model", harness.model);
    if (!resumeId) cmd.push(FIRST_TURN);
    const envArgs = Object.entries(env).flatMap(([k, v]) => ["-e", `${k}=${v}`]);

    const r = there
      ? await this.tmux.run(["respawn-pane", "-k", "-t", `=${name}:`, "-c", folder, ...envArgs, ...cmd])
      : await this.tmux.startSession([
          "new-session", "-d", "-s", name, "-x", String(TMUX_WIDTH), "-y", String(TMUX_HEIGHT), "-c", folder, ...envArgs, ...cmd,
          ";", "set-option", "-w", "-t", `=${name}:`, "remain-on-exit", "on",
          ";", "set-option", "-w", "-t", `=${name}:`, "window-size", "latest",
          ";", "set-hook", "-t", `=${name}:`, "pane-died", `wait-for -S ${diedChannel(name)}`,
        ]);
    if (r.code !== 0) {
      if (creds?.ok) creds.revoke();
      const error = `tmux refused the session: ${(r.stderr || r.stdout).trim() || `exit ${r.code}`}`.slice(0, 1000);
      this.ctx.setRow(id, { state: "stopped", lastError: error });
      return { ok: false, error };
    }
    const live = this.adopt(ws, harness, folder, name, Boolean(resumeId));
    if (creds?.ok) live.revoke = creds.revoke;
    this.ctx.setRow(id, {
      host: "tmux",
      tmuxSession: name,
      state: "starting",
      startedAt: this.ctx.clock().toISOString(),
      lastError: undefined,
      sessionId,
      busy: !resumeId,
      transcriptPath: claudeTranscriptPath(folder, sessionId, harness.env, this.ctx.deps.homeDir ?? homedir()),
      ...(resumeId ? {} : { transcriptOffset: 0 }),
    });
    return { ok: true };
  }

  /** Board start: every tmux row whose session is still there is adopted
   *  (no new process); one whose session went is idle, and starts on its
   *  next input, resuming. */
  async reconnect(ws: Workstream, harness: Harness | undefined, folder: string): Promise<void> {
    const id = ws.id;
    const row = this.ctx.row(id);
    if (this.live.has(id) || row.host !== "tmux" || !row.tmuxSession) return;
    if (row.state !== "starting" && row.state !== "live" && row.state !== "idle") return;
    const pane = await this.tmux.pane(row.tmuxSession);
    if (!pane || !harness) {
      if (row.state !== "idle") this.ctx.setRow(id, { state: "idle", busy: false });
      return;
    }
    this.adopt(ws, harness, folder, row.tmuxSession, true);
    this.ctx.log(`coordinator session ${ws.name}: reconnected to tmux session ${row.tmuxSession}`);
    if (row.state === "idle") this.ctx.setRow(id, { state: "live" });
    // A pane that died while the board was down is a crash.
    if (pane.dead) await this.check(id);
  }

  private adopt(ws: Workstream, harness: Harness, folder: string, name: string, resumed: boolean): TmuxLive {
    const live: TmuxLive = { name, ws, harness, folder, resumed, stopping: false, pasted: resumed ? [] : [FIRST_TURN], hookSeq: 0, promptSeq: 0, stopSeq: 0 };
    this.live.set(ws.id, live);
    this.watch(ws.id, live);
    this.watchClients(ws.id, live);
    this.follow(ws.id, live);
    return live;
  }

  /**
   * Attaching and detaching (§4.5): the session's client-attached and
   * client-detached hooks signal a wait-for channel, and each signal (and
   * each pane poll, the backstop) compares list-clients with the last look.
   * A client that came or went is a `terminal` entry in the transcript:
   * who (its tmux user) and from where (its tty). The browser bridge's own
   * clients are left out: the websocket records those, with who signed in.
   * The hooks are set on adopt too, so a session started before them gets
   * them. The first look is the baseline and records nothing.
   */
  private watchClients(workstreamId: string, live: TmuxLive): void {
    const channel = clientsChannel(live.name);
    const loop = async () => {
      for (const hook of ["client-attached", "client-detached"]) await this.tmux.run(["set-hook", "-t", `=${live.name}:`, hook, `wait-for -S ${channel}`]);
      await this.lookAtClients(workstreamId, live);
      while (this.live.get(workstreamId) === live && !live.stopping) {
        const w = this.tmux.waitFor(channel);
        live.clientsWaiter = w;
        const code = await w.done;
        if (this.live.get(workstreamId) !== live || live.stopping || code !== 0) return;
        await this.lookAtClients(workstreamId, live);
      }
    };
    loop().catch((err) => this.ctx.log(`coordinator session ${live.ws.name}: watching terminal clients failed: ${(err as Error).message}`));
  }

  private lookAtClients(workstreamId: string, live: TmuxLive): Promise<void> {
    const next = (live.clientsLook ?? Promise.resolve()).then(async () => {
      const now = await this.tmux.clients(live.name);
      if (!now || this.live.get(workstreamId) !== live) return;
      const before = live.clients;
      const seen = new Map(now.map((c) => [c.pid, { ...c, bridge: before?.get(c.pid)?.bridge ?? bridgeClientPids.has(c.pid) }]));
      live.clients = seen;
      if (!before) return;
      const me = osUser();
      const entry = (c: TmuxClient & { bridge: boolean }, event: "attached" | "detached") => {
        if (c.bridge) return;
        this.ctx.record(workstreamId, { kind: "terminal", text: clientEntryText(c, event, me), data: { event, via: "tmux", user: c.user || me, tty: c.tty, termname: c.termname, control: c.control, readOnly: c.readOnly } });
      };
      for (const c of seen.values()) if (!before.has(c.pid)) entry(c, "attached");
      for (const c of before.values()) if (!seen.has(c.pid)) entry(c, "detached");
    });
    live.clientsLook = next.catch(() => undefined);
    return next;
  }

  /** Starts the transcript tailer (§4.4) on the row's transcriptPath. */
  private follow(workstreamId: string, live: TmuxLive): void {
    live.tail = new TranscriptTail({
      position: () => {
        const r = this.ctx.row(workstreamId);
        return { path: r.transcriptPath, offset: r.transcriptOffset };
      },
      setOffset: (offset) => {
        if (this.ctx.row(workstreamId).transcriptOffset !== offset) this.ctx.setRow(workstreamId, { transcriptOffset: offset });
      },
      record: (entry) => this.ctx.record(workstreamId, entry),
      wisselInput: (text) => wisselInput(live.pasted, text),
      onUsage: (u) => this.onUsage(workstreamId, live, u),
      onToolUse: (name, input) => {
        const text = (input as { text?: unknown } | undefined)?.text;
        if (name === NOTE_TOOL && typeof text === "string" && text.trim()) this.ctx.deps.onNote?.(workstreamId, text.trim().slice(0, 2000));
      },
      ...(this.opts.tailPollMs !== undefined ? { pollMs: this.opts.tailPollMs } : {}),
      log: (l) => this.ctx.log(`coordinator session ${live.ws.name}: ${l}`),
    });
    live.tail.start();
  }

  /** The transcript's last lines, then no more reading. */
  private async endTail(live: TmuxLive): Promise<void> {
    const tail = live.tail;
    live.tail = undefined;
    if (!tail) return;
    tail.stop();
    try {
      await tail.read();
    } catch (err) {
      this.ctx.log(`coordinator session ${live.ws.name}: the last transcript read failed: ${(err as Error).message}`);
    }
  }

  /** An assistant message's usage: spend and context, and the cap. */
  private onUsage(workstreamId: string, live: TmuxLive, u: TailUsage): void {
    const row = this.ctx.row(workstreamId);
    this.ctx.setRow(workstreamId, { contextTokens: u.contextTokens, ...(u.spentUsd > 0 ? { spendTodayUsd: row.spendTodayUsd + u.spentUsd } : {}) });
    if (u.spentUsd > 0 && !live.stopping && this.live.get(workstreamId) === live && this.ctx.capReached(workstreamId)) void this.ctx.stopForCap(workstreamId);
  }

  /** The pane-died hook (a wait-for channel) and the poll. */
  private watch(workstreamId: string, live: TmuxLive): void {
    const loop = async () => {
      while (this.live.get(workstreamId) === live && !live.stopping) {
        const w = this.tmux.waitFor(diedChannel(live.name));
        live.waiter = w;
        const code = await w.done;
        if (this.live.get(workstreamId) !== live || live.stopping) return;
        // The server went (or the wait failed): the poll takes over.
        if (code !== 0) return void (await this.check(workstreamId));
        await this.check(workstreamId);
      }
    };
    void loop();
    live.poll = setInterval(() => void this.check(workstreamId), this.opts.pollMs ?? PANE_POLL_MS);
    (live.poll as { unref?: () => void }).unref?.();
  }

  private unwatch(live: TmuxLive): void {
    if (live.poll) clearInterval(live.poll);
    live.poll = undefined;
    this.endPromptWait(live);
    live.waiter?.cancel();
    live.waiter = undefined;
    live.clientsWaiter?.cancel();
    live.clientsWaiter = undefined;
  }

  /** Whether the pane is still alive; a dead one (or a gone session) is
   *  handled as a crash, once. */
  private check(workstreamId: string): Promise<void> {
    const live = this.live.get(workstreamId);
    if (!live || live.stopping) return Promise.resolve();
    if (live.checking) return live.checking;
    live.checking = (async () => {
      const pane = await this.tmux.pane(live.name);
      if (this.live.get(workstreamId) !== live || live.stopping) return;
      if (pane && !pane.dead) return void (await this.lookAtClients(workstreamId, live).catch(() => undefined));
      const text = pane ? await this.tmux.capture(live.name) : "";
      await this.onDead(workstreamId, live, pane?.status, text);
    })().finally(() => {
      live.checking = undefined;
    });
    return live.checking;
  }

  private revoke(live: TmuxLive): void {
    const revoke = live.revoke ?? (() => this.ctx.deps.revokeCredentials?.(live.ws.id));
    live.revoke = undefined;
    try {
      revoke();
    } catch (err) {
      this.ctx.log(`coordinator session: revoking the token failed: ${(err as Error).message}`);
    }
  }

  private async onDead(workstreamId: string, live: TmuxLive, status: number | undefined, paneText: string): Promise<void> {
    this.unwatch(live);
    await this.endTail(live);
    if (this.live.get(workstreamId) === live) this.live.delete(workstreamId);
    this.revoke(live);
    const { ws, harness, folder } = live;
    if (harnessLimitOf({ ok: false, summary: paneText }) === "untrusted-workspace") {
      await this.ctx.refuseUntrusted(ws, folder, harness);
      return;
    }
    const lastLine = paneText.split("\n").map((l) => l.trim()).filter((l) => l && !/^Pane is dead/i.test(l)).pop();
    const lastError = `claude exited ${status ?? "(session gone)"}: ${lastLine ?? "no output"}`.slice(0, 1000);
    // A wanted session (docs/SDD-project-coordinator.md §4.2): keep-alive
    // restarts it on the tick, after its own backoff.
    if (this.ctx.keepAliveCrash?.(workstreamId, lastError)) {
      this.crashes.delete(workstreamId);
      this.ctx.log(`coordinator session ${ws.name}: crashed; keep-alive restarts it: ${lastError}`);
      return;
    }
    const crashes = (this.crashes.get(workstreamId) ?? 0) + 1;
    this.crashes.set(workstreamId, crashes);
    const backoff = this.ctx.deps.backoffMs ?? CRASH_BACKOFF_MS;
    if (crashes > backoff.length) {
      this.crashes.delete(workstreamId);
      this.ctx.setRow(workstreamId, { state: "failed", lastError, busy: false });
      this.ctx.log(`coordinator session ${ws.name}: failed after ${crashes} crashes in a row: ${lastError}`);
      await this.ctx.raiseOwnerTask({
        title: `The coordinator session for ${ws.name} keeps crashing`,
        why: `The coordinator session crashed ${crashes} times in a row, the last time with: ${lastError}. The workstream is back on decision cards until the session is restarted. Its tmux session ${live.name} keeps the last screen: tmux -L ${this.tmux.socket} attach -t ${live.name}`,
        steps: [`Check that the ${harness.id} account can run claude${harness.env?.CLAUDE_CONFIG_DIR ? ` (CLAUDE_CONFIG_DIR=${harness.env.CLAUDE_CONFIG_DIR})` : ""}`, "Restart the coordinator session"],
      });
      return;
    }
    const wait = backoff[crashes - 1]!;
    this.ctx.setRow(workstreamId, { state: "starting", lastError, busy: false });
    this.ctx.log(`coordinator session ${ws.name}: crashed (${crashes} in a row), restarting in ${Math.round(wait / 1000)}s: ${lastError}`);
    this.retryTimers.set(
      workstreamId,
      setTimeout(() => {
        this.retryTimers.delete(workstreamId);
        void this.ctx.start(workstreamId);
      }, wait),
    );
  }

  /**
   * One hook from the session (POST /workstreams/:id/session/hook calls
   * this; the route answers PreToolUse itself, through the gate).
   * SessionStart records the session id and transcript path, and refuses
   * a session id that isn't the one it was started with (--session-id or
   * --resume); UserPromptSubmit marks a turn running; Stop marks it ended,
   * takes starting to live, and lets queued input in. A hook from a
   * session this board doesn't run is ignored.
   */
  async hook(workstreamId: string, input: SessionHookInput): Promise<HookOutcome> {
    const ok: HookOutcome = { ok: true, output: {} };
    const live = this.live.get(workstreamId);
    if (!live || live.stopping) return ok;
    const row = this.ctx.row(workstreamId);
    switch (input.hook_event_name) {
      case "SessionStart": {
        const sessionId = typeof input.session_id === "string" && input.session_id ? input.session_id : undefined;
        if (sessionId && row.sessionId && sessionId !== row.sessionId) {
          const error = `SessionStart reports session ${sessionId}, not ${row.sessionId}, the one it was started with; its session id and transcript path are not recorded`;
          this.ctx.log(`coordinator session ${live.ws.name}: ${error}`);
          this.ctx.record(workstreamId, { kind: "system", text: error });
          return { ok: false, error };
        }
        const path = typeof input.transcript_path === "string" && input.transcript_path ? input.transcript_path : undefined;
        this.ctx.setRow(workstreamId, {
          ...(sessionId ? { sessionId } : {}),
          // Another file than the row's guess is read from its start.
          ...(path ? { transcriptPath: path, ...(path !== row.transcriptPath ? { transcriptOffset: 0 } : {}) } : {}),
          ...(live.resumed && row.state === "starting" ? { state: "live" as const, busy: false } : {}),
        });
        void live.tail?.read();
        break;
      }
      case "UserPromptSubmit":
        live.promptSeq = ++live.hookSeq;
        this.ctx.setRow(workstreamId, { busy: true });
        break;
      case "Stop":
        live.stopSeq = ++live.hookSeq;
        this.crashes.delete(workstreamId);
        this.ctx.setRow(workstreamId, { busy: false, state: "live", lastTurnAt: this.ctx.clock().toISOString() });
        // The turn's lines (and its usage, for the cap) before more input.
        await live.tail?.read();
        if (live.stopping || this.live.get(workstreamId) !== live) return ok;
        break;
      default:
        return ok;
    }
    await this.pump(workstreamId, input.hook_event_name === "Stop" ? "stop" : "send");
    return ok;
  }

  /** Idle (§4.3): no turn running, and the last Stop came after the last
   *  UserPromptSubmit (or none has come since this board adopted it). */
  private idle(row: CoordinatorSessionRow, live: TmuxLive): boolean {
    return row.state === "live" && !row.busy && (live.promptSeq === 0 || live.stopSeq > live.promptSeq);
  }

  /** Nudges the session about the queued input, one pump at a time; a
   *  call while one runs makes it run once more after. A Stop clears an
   *  earlier give-up (the wait for an empty prompt ran out). */
  private pump(workstreamId: string, from: "stop" | "send" | "retry"): Promise<void> {
    const live = this.live.get(workstreamId);
    if (!live || live.stopping) return Promise.resolve();
    if (from === "stop") live.gaveUp = false;
    if (live.pumping) {
      live.pumpAgain = true;
      return live.pumping;
    }
    live.pumping = (async () => {
      do {
        live.pumpAgain = false;
        await this.nudge(workstreamId, live);
      } while (live.pumpAgain && !live.stopping && this.live.get(workstreamId) === live);
    })().finally(() => {
      live.pumping = undefined;
    });
    return live.pumping;
  }

  /**
   * Input while idle (§4.3). Only when the session is idle, only when the
   * prompt line is empty, and only a one-line nudge naming what waits,
   * never the payload: the session reads that with wissel_inbox. The nudge
   * goes as a bracketed paste, then Enter. A prompt with text in it (someone
   * attached is typing) is checked again every PROMPT_RETRY_MS; after
   * PROMPT_WAIT_MS the nudge goes to the chat view instead, and the next
   * Stop tries again. Input a nudge already named waits for wissel_inbox
   * without another nudge, until new input comes.
   */
  private async nudge(workstreamId: string, live: TmuxLive): Promise<void> {
    if (live.stopping || live.gaveUp || this.live.get(workstreamId) !== live) return;
    if (!this.idle(this.ctx.row(workstreamId), live)) return;
    const q = this.queues.get(workstreamId) ?? [];
    const fresh = q.filter((i) => !i.announced);
    if (fresh.length === 0) return this.endPromptWait(live);
    const empty = promptLineEmpty(await this.tmux.capture(live.name));
    if (live.stopping || this.live.get(workstreamId) !== live || !this.idle(this.ctx.row(workstreamId), live)) return;
    const pending = this.queues.get(workstreamId) ?? [];
    if (pending.length === 0) return this.endPromptWait(live);
    const text = nudgeText(pending.map((i) => i.text));
    if (!empty) return this.waitForPrompt(workstreamId, live, text);
    this.endPromptWait(live);
    const named = pending.filter((i) => !i.announced);
    for (const i of named) i.announced = true;
    this.ctx.setRow(workstreamId, { busy: true });
    live.pasted.push(text);
    if (live.pasted.length > PASTED_MEMORY) live.pasted.shift();
    if (!(await this.tmux.pasteAndSubmit(live.name, text))) {
      const i = live.pasted.lastIndexOf(text);
      if (i >= 0) live.pasted.splice(i, 1);
      for (const n of named) n.announced = false;
      this.ctx.setRow(workstreamId, { busy: false });
      this.ctx.log(`coordinator session ${live.ws.name}: the nudge into ${live.name} failed; the input waits`);
    }
  }

  /** The prompt has text: check again soon, or, once the wait is over,
   *  post the nudge to the chat view and wait for the next Stop. */
  private waitForPrompt(workstreamId: string, live: TmuxLive, text: string): void {
    const now = Date.now();
    live.promptSince ??= now;
    const waitMs = this.opts.promptWaitMs ?? PROMPT_WAIT_MS;
    if (now - live.promptSince >= waitMs) {
      this.endPromptWait(live);
      live.gaveUp = true;
      this.ctx.record(workstreamId, { kind: "system", text: `${text} (Not typed into the terminal: its prompt had text in it for ${Math.round(waitMs / 1000)}s, so someone attached is typing there. Wissel tries again when the session's next turn ends.)`, data: { nudge: text } });
      this.ctx.log(`coordinator session ${live.ws.name}: the prompt in ${live.name} kept its text; the nudge went to the chat view`);
      return;
    }
    if (live.promptTimer) return;
    live.promptTimer = setTimeout(() => {
      live.promptTimer = undefined;
      void this.pump(workstreamId, "retry");
    }, this.opts.promptRetryMs ?? PROMPT_RETRY_MS);
    (live.promptTimer as { unref?: () => void }).unref?.();
  }

  private endPromptWait(live: TmuxLive): void {
    if (live.promptTimer) clearTimeout(live.promptTimer);
    live.promptTimer = undefined;
    live.promptSince = undefined;
  }

  /** Stop: /exit, a wait, then kill-session. Also for a session this
   *  board only knows from its row (adopted or not). */
  async stop(workstreamId: string): Promise<void> {
    const t = this.retryTimers.get(workstreamId);
    if (t) clearTimeout(t);
    this.retryTimers.delete(workstreamId);
    this.crashes.delete(workstreamId);
    const live = this.live.get(workstreamId);
    const name = live?.name ?? this.ctx.row(workstreamId).tmuxSession;
    if (live) {
      live.stopping = true;
      this.unwatch(live);
      await live.checking?.catch(() => undefined);
    }
    if (name) {
      const pane = await this.tmux.pane(name);
      if (pane && !pane.dead) {
        await this.tmux.typeAndSubmit(name, "/exit");
        const end = Date.now() + (this.opts.exitWaitMs ?? EXIT_WAIT_MS);
        while (Date.now() < end) {
          const p = await this.tmux.pane(name);
          if (!p || p.dead) break;
          await Bun.sleep(100);
        }
      }
      if (pane) await this.tmux.killSession(name);
    }
    if (live) {
      await this.endTail(live);
      this.revoke(live);
      if (this.live.get(workstreamId) === live) this.live.delete(workstreamId);
    } else if (name) this.ctx.deps.revokeCredentials?.(workstreamId);
    this.ctx.setRow(workstreamId, { busy: false });
  }

  /** Board shutdown: the sessions keep running (and keep their tokens);
   *  only this board's watchers and timers stop. */
  shutdown(): void {
    for (const t of this.retryTimers.values()) clearTimeout(t);
    this.retryTimers.clear();
    for (const live of this.live.values()) {
      this.unwatch(live);
      live.tail?.stop();
      live.tail = undefined;
    }
    this.live.clear();
  }
}

/** The wait-for channel the session's pane-died hook signals. */
const diedChannel = (name: string) => `${name}-died`;
/** The wait-for channel its client-attached and client-detached hooks signal. */
const clientsChannel = (name: string) => `${name}-clients`;

/** Whoever runs the board: the tmux server is theirs, so a client with no
 *  client_user (an older tmux) is theirs too. */
function osUser(): string {
  try {
    return userInfo().username;
  } catch {
    return "the board's user";
  }
}
