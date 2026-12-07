// The browser terminal (docs/SDD-coordinator-tmux.md §4.7, card 5): a
// websocket on the board's Bun.serve, bridged to the coordinator's tmux
// session.
//
// The bridge (TerminalBridge) keeps one tmux control-mode client per open
// browser terminal: `tmux -L wissel -C attach -t <name>` on pipes, so no PTY
// is needed. On connect it sends the current screen (capture-pane -p -e -J)
// and then follows: each `%output` line is unescaped into the bytes the
// pane wrote. Browser keys go in as `send-keys -H <hex>`, a resize as
// `refresh-client -C <cols>x<rows>`. A read-only client attaches with -r
// and its keys are dropped before they reach tmux.
//
// The websocket (terminalSockets) decides who may connect (§4.7):
// - only with sign-in on (WISSEL_AUTH=tokens), else 403 with that reason;
// - the Origin must be the board's own (its Host, or WISSEL_PUBLIC_URL);
// - the token travels in the first message, never the URL: nothing in the
//   query string is read;
// - policy.edit on the workstream types; board.read watches, read-only;
// - at most MAX_TERMINALS browser terminals per session.
// Connect and disconnect go to the audit log and the transcript (who,
// read-only or not). Keystrokes are never logged.
//
// The protocol: the browser's first message is JSON {"token": "..."}. The
// board answers {"type":"ready","readOnly":bool,"session":name} (text),
// then terminal output as binary messages. After that the browser sends
// keys as binary (or text), and {"type":"resize","cols":n,"rows":n} as
// JSON text. A refusal closes the socket with a 44xx code and the reason.
import type { Server, ServerWebSocket, WebSocketHandler } from "bun";
import type { AuthorizationLog } from "./authorization.ts";
import type { NewTranscriptEntry } from "./coordinator-transcript.ts";
import { bridgeClientPids, type Tmux } from "./coordinator-tmux.ts";
import type { IdentityStore } from "./identity.ts";
import type { GrantStore } from "./permissions.ts";
import type { PolicyRevisions } from "./policy-revision.ts";

/** At most this many browser terminals per session (§4.7). */
export const MAX_TERMINALS = 3;
/** How long a socket may wait before its first message, the token. */
export const AUTH_TIMEOUT_MS = 10_000;
/** The most bytes one send-keys command carries. */
const KEYS_CHUNK = 512;

// ---------------------------------------------------------------------------
// The bridge.

/** Unescapes a %output line's data: tmux writes every byte below 0x20 and
 *  the backslash as \ooo (three octal digits); everything else is raw. */
export function unescapeOutput(data: Uint8Array): Uint8Array {
  const out = new Uint8Array(data.length);
  let n = 0;
  for (let i = 0; i < data.length; i++) {
    const b = data[i]!;
    if (b === 0x5c && i + 3 < data.length && isOctal(data[i + 1]) && isOctal(data[i + 2]) && isOctal(data[i + 3])) {
      out[n++] = ((data[i + 1]! - 48) << 6) | ((data[i + 2]! - 48) << 3) | (data[i + 3]! - 48);
      i += 3;
    } else out[n++] = b;
  }
  return out.subarray(0, n);
}
const isOctal = (b: number | undefined) => b !== undefined && b >= 48 && b <= 55;

const OUTPUT_PREFIX = new TextEncoder().encode("%output ");
const startsWith = (line: Uint8Array, prefix: Uint8Array) => line.length >= prefix.length && prefix.every((b, i) => line[i] === b);

/** The data of a `%output %<pane> <data>` line, unescaped; undefined for
 *  any other line. */
export function outputOf(line: Uint8Array): Uint8Array | undefined {
  if (!startsWith(line, OUTPUT_PREFIX)) return undefined;
  const space = line.indexOf(0x20, OUTPUT_PREFIX.length);
  if (space === -1) return undefined;
  return unescapeOutput(line.subarray(space + 1));
}

/** The send-keys commands for `bytes`, as hex, in chunks: no text a
 *  browser sends is ever parsed by tmux as a command or a key name. */
export function sendKeysCommands(name: string, bytes: Uint8Array): string[] {
  const out: string[] = [];
  for (let i = 0; i < bytes.length; i += KEYS_CHUNK) {
    const hex = Array.from(bytes.subarray(i, i + KEYS_CHUNK), (b) => b.toString(16).padStart(2, "0")).join(" ");
    out.push(`send-keys -t =${name}: -H ${hex}`);
  }
  return out;
}

/** The screen a terminal starts from: clear, the captured lines (with
 *  their escapes, -e), and the cursor where the pane has it. Blank lines
 *  below the cursor are dropped: the pane is TMUX_HEIGHT rows, and in a
 *  shorter browser terminal they would scroll the text off its screen. */
export function screenBytes(capture: string, cursor?: { x: number; y: number }): Uint8Array {
  const lines = capture.replace(/\n$/, "").split("\n");
  const blank = (line: string) => line.replace(/\x1b\[[0-9;:]*m/g, "").trim() === "";
  let keep = lines.length;
  while (keep > (cursor ? cursor.y + 1 : 1) && blank(lines[keep - 1]!)) keep--;
  lines.length = keep;
  const at = cursor ? `\x1b[${cursor.y + 1};${cursor.x + 1}H` : "";
  return new TextEncoder().encode(`\x1b[0m\x1b[H\x1b[2J${lines.join("\x1b[0m\r\n")}\x1b[0m${at}`);
}

export interface TerminalSink {
  /** Bytes for the browser terminal. */
  data(bytes: Uint8Array): void;
  /** The tmux client went (the session ended, or close()). */
  closed(reason: string): void;
}

export type OpenOutcome = { ok: true; client: TerminalClient } | { ok: false; error: string };

export class TerminalBridge {
  constructor(readonly tmux: Tmux) {}

  /** Attaches a control-mode client to `name` and sends `sink` the screen,
   *  then the output as it comes. */
  async open(name: string, sink: TerminalSink, opts: { readOnly: boolean }): Promise<OpenOutcome> {
    if (!(await this.tmux.hasSession(name))) return { ok: false, error: `no tmux session ${name}: start the coordinator session first` };
    const proc = Bun.spawn([...this.tmux.base(), "-C", "attach-session", ...(opts.readOnly ? ["-r"] : []), "-t", `=${name}`], { env: this.tmux.env(), stdin: "pipe", stdout: "pipe", stderr: "pipe" });
    bridgeClientPids.add(proc.pid);
    const client = new TerminalClient(name, proc, sink, opts.readOnly);
    void proc.exited.then(() => {
      // Kept a little while, so the host's look at the clients after the
      // client-detached hook still knows it was the bridge's.
      setTimeout(() => bridgeClientPids.delete(proc.pid), 10_000).unref?.();
      client.ended();
    });
    await client.attached;
    if (client.isClosed) return { ok: false, error: client.closeReason ?? `tmux would not attach to ${name}` };
    const [capture, pos] = await Promise.all([
      this.tmux.run(["capture-pane", "-p", "-e", "-J", "-t", `=${name}:`]),
      this.tmux.run(["display-message", "-p", "-t", `=${name}:`, "#{cursor_x} #{cursor_y}"]),
    ]);
    const [x, y] = pos.stdout.trim().split(" ").map(Number);
    client.start(screenBytes(capture.code === 0 ? capture.stdout : "", Number.isInteger(x) && Number.isInteger(y) ? { x: x!, y: y! } : undefined));
    return { ok: true, client };
  }
}

/** One browser terminal's tmux client. */
export class TerminalClient {
  readonly pid: number;
  /** Resolves once tmux has answered the attach (or the client went). */
  readonly attached: Promise<void>;
  isClosed = false;
  closeReason?: string;
  private markAttached!: () => void;
  /** Output that came before the screen was sent: sent after it. */
  private held: Uint8Array[] | undefined = [];
  private stderr = "";

  constructor(
    readonly session: string,
    private readonly proc: Bun.Subprocess<"pipe", "pipe", "pipe">,
    private readonly sink: TerminalSink,
    readonly readOnly: boolean,
  ) {
    this.pid = proc.pid;
    this.attached = new Promise((resolve) => (this.markAttached = resolve));
    void this.read();
    void new Response(proc.stderr).text().then((t) => (this.stderr = t.trim()));
  }

  private async read(): Promise<void> {
    let buf = new Uint8Array(0);
    const reader = this.proc.stdout.getReader();
    try {
      for (;;) {
        const { value: chunk, done } = await reader.read();
        if (done) break;
        const joined = new Uint8Array(buf.length + chunk.length);
        joined.set(buf);
        joined.set(chunk, buf.length);
        let start = 0;
        for (let i = 0; i < joined.length; i++) {
          if (joined[i] !== 0x0a) continue;
          this.line(joined.subarray(start, i));
          start = i + 1;
        }
        buf = joined.slice(start);
      }
    } catch {
      // the pipe went with the process
    }
  }

  private line(line: Uint8Array): void {
    // The attach's own %begin/%end block (or its %error) comes first.
    if (line[0] === 0x25 /* % */ && (startsWith(line, END) || startsWith(line, ERROR) || startsWith(line, SESSION_CHANGED))) this.markAttached();
    if (startsWith(line, EXIT)) return;
    const data = outputOf(line);
    if (!data || data.length === 0) return;
    if (this.held) this.held.push(data);
    else this.sink.data(data);
  }

  /** Sends the screen, then whatever output came while it was captured. */
  start(screen: Uint8Array): void {
    this.sink.data(screen);
    const held = this.held ?? [];
    this.held = undefined;
    for (const d of held) this.sink.data(d);
  }

  private command(line: string): boolean {
    if (this.isClosed) return false;
    try {
      this.proc.stdin.write(`${line}\n`);
      void this.proc.stdin.flush();
      return true;
    } catch {
      return false;
    }
  }

  /** Browser keys, as send-keys -H. A read-only client's are dropped. */
  keys(input: Uint8Array | string): boolean {
    if (this.readOnly || this.isClosed) return false;
    const bytes = typeof input === "string" ? new TextEncoder().encode(input) : input;
    if (bytes.length === 0) return true;
    return sendKeysCommands(this.session, bytes).every((c) => this.command(c));
  }

  /** The browser terminal's size. A read-only viewer doesn't size the
   *  window for the others (window-size latest). */
  resize(cols: number, rows: number): boolean {
    if (this.readOnly || !Number.isInteger(cols) || !Number.isInteger(rows) || cols < 2 || rows < 2 || cols > 1000 || rows > 1000) return false;
    return this.command(`refresh-client -C ${cols}x${rows}`);
  }

  /** Detaches: the tmux client exits, the session keeps running. */
  close(): void {
    if (this.isClosed) return;
    this.command("detach-client");
    try {
      this.proc.stdin.end();
    } catch {
      // already closed
    }
    setTimeout(() => {
      try {
        this.proc.kill();
      } catch {
        // gone
      }
    }, 1000).unref?.();
  }

  /** The process exited. */
  ended(): void {
    if (this.isClosed) return;
    this.isClosed = true;
    this.closeReason = this.stderr || "the tmux session ended";
    this.markAttached();
    this.sink.closed(this.closeReason);
  }
}

const enc = (s: string) => new TextEncoder().encode(s);
const END = enc("%end ");
const ERROR = enc("%error ");
const SESSION_CHANGED = enc("%session-changed ");
const EXIT = enc("%exit");

// ---------------------------------------------------------------------------
// The websocket.

const NOT_ON_TMUX = "this workstream's coordinator doesn't run on the tmux host";

/** Why a workstream has no tmux session to attach to, in words the
 *  Terminal tab shows. Before 2026-12-07 every case read "doesn't run on
 *  the tmux host", even when it was set to tmux and its start had failed
 *  (an untrusted workspace), which sent the owner looking in the wrong
 *  place. */
export function noTerminalReason(configuredHost: "stream" | "tmux" | undefined, row: { state: string; host?: string; lastError?: string } | undefined): string {
  if (configuredHost !== "tmux") return `${NOT_ON_TMUX}: set its session host to tmux in the coordinator window`;
  if (row?.state === "starting") return "the coordinator session is still starting: try again in a moment";
  if (row?.lastError) return `the coordinator session isn't running: ${row.lastError}`;
  if (row && row.host !== "tmux" && (row.state === "live" || row.state === "idle")) return "the coordinator session still runs on the stream host: Restart it to move it to tmux";
  return "the coordinator session isn't running: Start it from the session header";
}

/** What the websocket needs of the session host. */
export interface TerminalSessions {
  /** The workstream exists. */
  exists(workstreamId: string): boolean;
  /** The tmux session a workstream's coordinator runs in, if it runs on
   *  the tmux host. */
  sessionName(workstreamId: string): string | undefined;
  /** Why there is no tmux session to attach to (noTerminalReason). */
  whyNoSession?(workstreamId: string): string;
  /** Appends a transcript entry. */
  record(workstreamId: string, entry: NewTranscriptEntry): void;
}

export interface TerminalSocketOptions {
  /** authMode(process.env): the terminal needs "tokens". */
  mode: "owner" | "tokens";
  identity: Pick<IdentityStore, "authenticate">;
  grants: Pick<GrantStore, "can">;
  /** The authorization (audit) log. */
  log?: AuthorizationLog;
  policy?: PolicyRevisions;
  /** WISSEL_PUBLIC_URL: its origin is the board's own too. */
  publicUrl?: string;
  sessions: TerminalSessions;
  bridge: TerminalBridge;
  /** Default MAX_TERMINALS. */
  maxTerminals?: number;
  /** Default AUTH_TIMEOUT_MS. */
  authTimeoutMs?: number;
  logLine?: (line: string) => void;
}

export interface TerminalSocketData {
  kind: "terminal";
  workstreamId: string;
  /** Set once the token checked out. */
  principalId?: string;
  handle?: string;
  readOnly?: boolean;
  client?: TerminalClient;
  /** The first message is being checked. */
  authing?: boolean;
  authTimer?: ReturnType<typeof setTimeout>;
  closed?: boolean;
}

export type TerminalSocket = ServerWebSocket<TerminalSocketData>;

/** The route: GET /workstreams/:id/session/terminal. */
export function terminalRouteOf(req: Request): string | undefined {
  if (req.method !== "GET") return undefined;
  const p = new URL(req.url).pathname.split("/").filter(Boolean);
  if (p.length !== 4 || p[0] !== "workstreams" || p[2] !== "session" || p[3] !== "terminal") return undefined;
  try {
    return decodeURIComponent(p[1]!);
  } catch {
    return undefined;
  }
}

/** Whether the request's Origin is the board's own: the Host it was sent
 *  to (a page on another site can't choose that), or the public URL. */
export function originAllowed(req: Request, publicUrl?: string): boolean {
  const origin = req.headers.get("origin");
  if (!origin) return false;
  const host = req.headers.get("host");
  const own = new Set<string>();
  if (host) for (const scheme of ["http", "https"]) own.add(`${scheme}://${host}`.toLowerCase());
  if (publicUrl) {
    try {
      own.add(new URL(publicUrl).origin.toLowerCase());
    } catch {
      // not a URL: only the Host
    }
  }
  return own.has(origin.toLowerCase());
}

const jsonResponse = (body: unknown, status: number) => new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });

export const SIGN_IN_OFF = "the browser terminal needs sign-in on (WISSEL_AUTH=tokens): without it nobody can be told apart, so nobody gets a terminal";

/**
 * The websocket side: `handle` answers the upgrade (or says the request is
 * not its route), and `websocket` is the handler for Bun.serve.
 */
export function terminalSockets(opts: TerminalSocketOptions): {
  handle(req: Request, server: Pick<Server<TerminalSocketData>, "upgrade">): Response | "upgraded" | undefined;
  websocket: WebSocketHandler<TerminalSocketData>;
  /** Open sockets per workstream (tests). */
  count(workstreamId: string): number;
} {
  const max = opts.maxTerminals ?? MAX_TERMINALS;
  const sockets = new Map<string, Set<TerminalSocket>>();
  const logLine = opts.logLine ?? ((l: string) => console.log(l));
  /** Upgraded, not yet open. */
  const pendingCount = new Map<string, number>();
  const count = (id: string) => (sockets.get(id)?.size ?? 0) + (pendingCount.get(id) ?? 0);

  const audit = (kind: "terminal.connect" | "terminal.disconnect", workstreamId: string, principalId: string, outcome: "allowed" | "denied", reason: string) => {
    if (!opts.log) return;
    try {
      const rec = opts.log.begin({ action: { kind, target: workstreamId }, principalId, via: "direct", ...(opts.policy ? { policyRevision: opts.policy.current() } : {}) });
      opts.log.complete(rec.id, outcome, { reason });
    } catch (err) {
      logLine(`browser terminal: the audit record for ${kind} could not be written: ${(err as Error).message}`);
    }
  };

  const refuse = (ws: TerminalSocket, code: number, reason: string) => {
    try {
      ws.send(JSON.stringify({ type: "error", error: reason }));
      ws.close(code, reason.slice(0, 120));
    } catch {
      // already closed
    }
  };

  async function authenticate(ws: TerminalSocket, message: string | Buffer): Promise<void> {
    const d = ws.data;
    d.authing = true;
    if (d.authTimer) clearTimeout(d.authTimer);
    let token: unknown;
    try {
      token = (JSON.parse(typeof message === "string" ? message : message.toString("utf8")) as { token?: unknown }).token;
    } catch {
      token = undefined;
    }
    if (typeof token !== "string" || !token) return refuse(ws, 4401, 'send the token in the first message: {"token": "..."}');
    const caller = opts.identity.authenticate(new Request("http://terminal.invalid/", { headers: { authorization: `Bearer ${token}` } }));
    if (!caller) return refuse(ws, 4401, "that token is not a live one");
    const principalId = caller.principal.id;
    const place = { workstreamId: d.workstreamId };
    // A card run or the session itself never gets a terminal: only people.
    const agent = caller.cardId !== undefined || caller.coordinatorOf !== undefined || caller.principal.kind !== "person";
    const canType = !agent && opts.grants.can(principalId, "policy.edit", place);
    const canRead = canType || (!agent && opts.grants.can(principalId, "board.read", place));
    if (!canRead) {
      audit("terminal.connect", d.workstreamId, principalId, "denied", "needs board.read (to watch) or policy.edit (to type) on the workstream");
      return refuse(ws, 4403, "the terminal needs board.read on this workstream to watch, policy.edit to type");
    }
    const name = opts.sessions.sessionName(d.workstreamId);
    if (!name) return refuse(ws, 4404, opts.sessions.whyNoSession?.(d.workstreamId) ?? NOT_ON_TMUX);
    const readOnly = !canType;
    const opened = await opts.bridge.open(
      name,
      {
        data: (bytes) => {
          if (!d.closed) ws.send(bytes);
        },
        closed: (reason) => {
          if (!d.closed) ws.close(1000, reason.slice(0, 120));
        },
      },
      { readOnly },
    );
    if (!opened.ok) return refuse(ws, 4404, opened.error);
    if (d.closed) return opened.client.close();
    d.client = opened.client;
    d.principalId = principalId;
    d.handle = caller.principal.handle;
    d.readOnly = readOnly;
    d.authing = false;
    const how = readOnly ? "read-only" : "can type";
    audit("terminal.connect", d.workstreamId, principalId, "allowed", how);
    opts.sessions.record(d.workstreamId, { kind: "terminal", text: `${d.handle} opened a browser terminal (${how})`, data: { event: "connect", via: "browser", principalId, handle: d.handle, readOnly } });
    ws.send(JSON.stringify({ type: "ready", readOnly, session: name }));
  }

  return {
    count,
    handle(req, server) {
      const workstreamId = terminalRouteOf(req);
      if (workstreamId === undefined) return undefined;
      if (opts.mode !== "tokens") return jsonResponse({ error: SIGN_IN_OFF }, 403);
      if (!originAllowed(req, opts.publicUrl)) return jsonResponse({ error: "the Origin must be the board's own" }, 403);
      if (!opts.sessions.exists(workstreamId)) return jsonResponse({ error: "no such workstream" }, 404);
      if (count(workstreamId) >= max) return jsonResponse({ error: `at most ${max} browser terminals per session; close one first` }, 429);
      // Nothing from the URL beyond the workstream id: a ?token= is never read.
      const data: TerminalSocketData = { kind: "terminal", workstreamId };
      // Counted from the upgrade, so a fourth can't slip in before the
      // first three open and send their tokens; open() (which may run
      // inside upgrade()) moves it from pending to the open set.
      pendingCount.set(workstreamId, (pendingCount.get(workstreamId) ?? 0) + 1);
      if (!server.upgrade(req, { data })) {
        pendingCount.set(workstreamId, Math.max(0, (pendingCount.get(workstreamId) ?? 1) - 1));
        return jsonResponse({ error: "this route is a websocket: send an Upgrade request" }, 426);
      }
      return "upgraded";
    },
    websocket: {
      open(ws) {
        const d = ws.data;
        const p = pendingCount.get(d.workstreamId) ?? 0;
        if (p > 0) pendingCount.set(d.workstreamId, p - 1);
        const set = sockets.get(d.workstreamId) ?? new Set<TerminalSocket>();
        set.add(ws);
        sockets.set(d.workstreamId, set);
        d.authTimer = setTimeout(() => refuse(ws, 4408, "no token in time: send it in the first message"), opts.authTimeoutMs ?? AUTH_TIMEOUT_MS);
      },
      message(ws, message) {
        const d = ws.data;
        if (!d.client) {
          if (d.authing) return;
          void authenticate(ws, message).catch((err) => refuse(ws, 1011, `the terminal could not open: ${(err as Error).message}`));
          return;
        }
        if (typeof message === "string") {
          let parsed: { type?: unknown; cols?: unknown; rows?: unknown; data?: unknown } | undefined;
          try {
            parsed = JSON.parse(message) as typeof parsed;
          } catch {
            parsed = undefined;
          }
          if (parsed && typeof parsed === "object" && parsed.type === "resize") return void d.client.resize(Number(parsed.cols), Number(parsed.rows));
          if (parsed && typeof parsed === "object" && parsed.type === "keys" && typeof parsed.data === "string") return void d.client.keys(parsed.data);
          return void d.client.keys(message);
        }
        d.client.keys(new Uint8Array(message));
      },
      close(ws) {
        const d = ws.data;
        d.closed = true;
        if (d.authTimer) clearTimeout(d.authTimer);
        sockets.get(d.workstreamId)?.delete(ws);
        if (!d.client) return;
        d.client.close();
        const how = d.readOnly ? "read-only" : "can type";
        audit("terminal.disconnect", d.workstreamId, d.principalId!, "allowed", how);
        opts.sessions.record(d.workstreamId, { kind: "terminal", text: `${d.handle} closed a browser terminal (${how})`, data: { event: "disconnect", via: "browser", principalId: d.principalId, handle: d.handle, readOnly: d.readOnly } });
      },
    },
  };
}
