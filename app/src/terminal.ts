// The browser terminal's connection (docs/SDD-coordinator-tmux.md §4.7):
// the coordinator window's Terminal tab talks to the board's websocket,
// GET /workstreams/:id/session/terminal (src/services/terminal-bridge.ts).
//
// The protocol, as the bridge has it:
// - the first message is JSON {"token": "..."}: never in the URL. The
//   browser holds only an HttpOnly session cookie, so the tab mints a
//   short-lived personal token (POST /tokens, the caller's own, expiring in
//   TOKEN_TTL_MS), sends it, and revokes it once the board answers: the
//   socket stays signed in, the token is gone;
// - the board answers {"type":"ready","readOnly":bool,"session":name}, then
//   sends the terminal's output as binary messages;
// - keys go as binary, a resize as {"type":"resize","cols":n,"rows":n};
// - a refusal is {"type":"error","error":"..."} and a close. A refusal
//   before the upgrade (sign-in off: 403, a fourth terminal: 429) is an
//   HTTP answer the browser's WebSocket can't read, so the tab asks the
//   same route with a plain GET for the reason.

export type TerminalStatus = "connecting" | "open" | "closed" | "refused";

/** What the tab shows about the connection. */
export interface TerminalView {
  status: TerminalStatus;
  /** board.read without policy.edit: output only, keys dropped. */
  readOnly: boolean;
  /** Why it was refused or closed. */
  message?: string;
}

/** How long the token the tab mints may live: long enough to connect. */
export const TOKEN_TTL_MS = 2 * 60_000;
/** The name the token shows under in the member's token list. */
export const TOKEN_NAME = "browser terminal";

export const terminalPath = (workstreamId: string) => `/workstreams/${encodeURIComponent(workstreamId)}/session/terminal`;

/** The websocket URL on the page's own origin (the board checks Origin). */
export const terminalUrl = (loc: { protocol: string; host: string }, workstreamId: string) => `${loc.protocol === "https:" ? "wss" : "ws"}://${loc.host}${terminalPath(workstreamId)}`;

/** The WebSocket the connection opens; tests pass their own. */
export interface SocketLike {
  binaryType: string;
  onopen: ((ev: unknown) => void) | null;
  onmessage: ((ev: { data: unknown }) => void) | null;
  onclose: ((ev: { code: number; reason: string }) => void) | null;
  onerror: ((ev: unknown) => void) | null;
  send(data: string | Uint8Array): void;
  close(code?: number, reason?: string): void;
}

export interface TerminalDeps {
  openSocket(url: string): SocketLike;
  /** A short-lived token of the signed-in person's own. */
  mintToken(): Promise<{ id: string; secret: string } | { error: string }>;
  revokeToken(id: string): Promise<void>;
  /** The route's answer to a plain GET: why the upgrade was refused. */
  refusalReason(): Promise<string | undefined>;
}

/** The browser's own: WebSocket, POST and DELETE /tokens, a GET of the route. */
export function browserTerminalDeps(workstreamId: string, now: () => number = Date.now): TerminalDeps {
  return {
    openSocket: (url) => new WebSocket(url) as unknown as SocketLike,
    mintToken: async () => {
      try {
        const res = await fetch("/tokens", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ name: TOKEN_NAME, expiresAt: new Date(now() + TOKEN_TTL_MS).toISOString() }) });
        const body = (await res.json().catch(() => ({}))) as { id?: unknown; secret?: unknown; error?: unknown };
        if (!res.ok || typeof body.id !== "string" || typeof body.secret !== "string") return { error: String(body.error ?? `HTTP ${res.status}`) };
        return { id: body.id, secret: body.secret };
      } catch (err) {
        return { error: String(err) };
      }
    },
    revokeToken: async (id) => {
      await fetch(`/tokens/${encodeURIComponent(id)}`, { method: "DELETE" }).catch(() => undefined);
    },
    refusalReason: async () => {
      try {
        const res = await fetch(terminalPath(workstreamId), { headers: { accept: "application/json" } });
        if (res.ok) return undefined;
        const body = (await res.json().catch(() => ({}))) as { error?: unknown };
        return typeof body.error === "string" ? body.error : `HTTP ${res.status}`;
      } catch {
        return undefined;
      }
    },
  };
}

/** What the terminal writes to (xterm.js's Terminal.write). */
export interface TerminalSink {
  write(data: Uint8Array | string): void;
}

export interface TerminalConnection {
  /** Keys typed in the terminal. Dropped unless open and allowed to type. */
  keys(data: string): void;
  /** The terminal's size, sent once open (a read-only one never sizes it). */
  resize(cols: number, rows: number): void;
  close(): void;
}

/**
 * Opens one browser terminal: the socket, the token as the first message,
 * the output into `sink`, and each change of state to `onView`.
 */
export function connectTerminal(url: string, sink: TerminalSink, onView: (v: TerminalView) => void, deps: TerminalDeps): TerminalConnection {
  let view: TerminalView = { status: "connecting", readOnly: false };
  const show = (v: TerminalView) => {
    view = v;
    onView(v);
  };
  show(view);
  let stopped = false;
  let tokenId: string | undefined;
  let refusal: string | undefined;
  let size: { cols: number; rows: number } | undefined;
  const revoke = () => {
    if (!tokenId) return;
    const id = tokenId;
    tokenId = undefined;
    void deps.revokeToken(id);
  };
  const sendSize = () => {
    if (size && view.status === "open" && !view.readOnly) ws.send(JSON.stringify({ type: "resize", cols: size.cols, rows: size.rows }));
  };

  const ws = deps.openSocket(url);
  ws.binaryType = "arraybuffer";
  ws.onopen = () => {
    void deps.mintToken().then((t) => {
      if (stopped) {
        if ("id" in t) void deps.revokeToken(t.id);
        return;
      }
      if ("error" in t) {
        refusal = `no token for the terminal: ${t.error}`;
        ws.close(1000, "no token");
        return;
      }
      tokenId = t.id;
      ws.send(JSON.stringify({ token: t.secret }));
    });
  };
  ws.onmessage = (ev) => {
    const data = ev.data;
    if (typeof data === "string") {
      let msg: { type?: unknown; readOnly?: unknown; error?: unknown } | undefined;
      try {
        msg = JSON.parse(data) as typeof msg;
      } catch {
        msg = undefined;
      }
      if (msg?.type === "ready") {
        revoke();
        show({ status: "open", readOnly: msg.readOnly === true });
        sendSize();
      } else if (msg?.type === "error" && typeof msg.error === "string") refusal = msg.error;
      return;
    }
    if (data instanceof ArrayBuffer) sink.write(new Uint8Array(data));
    else if (data instanceof Uint8Array) sink.write(data);
  };
  ws.onerror = () => undefined;
  ws.onclose = (ev) => {
    revoke();
    if (stopped) return;
    if (view.status === "open") return show({ status: "closed", readOnly: view.readOnly, message: refusal ?? (ev.reason || "the terminal closed") });
    const known = refusal ?? (ev.reason || undefined);
    if (known) return show({ status: "refused", readOnly: false, message: known });
    void deps.refusalReason().then((reason) => {
      if (!stopped) show({ status: "refused", readOnly: false, message: reason ?? "the terminal could not connect" });
    });
  };

  return {
    keys(data) {
      if (stopped || view.status !== "open" || view.readOnly || !data) return;
      ws.send(new TextEncoder().encode(data));
    },
    resize(cols, rows) {
      size = { cols, rows };
      sendSize();
    },
    close() {
      if (stopped) return;
      stopped = true;
      revoke();
      ws.close(1000, "closed");
    },
  };
}
