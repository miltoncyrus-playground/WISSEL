import { afterEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { randomBytes } from "node:crypto";
import { AuthorizationLog, OWNER_PRINCIPAL_ID } from "../src/services/authorization.ts";
import { SqliteBoard } from "../src/services/board.ts";
import type { NewTranscriptEntry } from "../src/services/coordinator-transcript.ts";
import { bridgeClientPids, Tmux } from "../src/services/coordinator-tmux.ts";
import { IdentityStore } from "../src/services/identity.ts";
import { GrantStore } from "../src/services/permissions.ts";
import { noTerminalReason, originAllowed, outputOf, screenBytes, sendKeysCommands, SIGN_IN_OFF, TerminalBridge, terminalRouteOf, terminalSockets, unescapeOutput, type TerminalSocketData } from "../src/services/terminal-bridge.ts";

// docs/SDD-coordinator-tmux.md §4.7, §6 (Bridge), card 5: the browser
// terminal's bridge over tmux control mode, and the websocket's access
// rules and audit. Every tmux test runs a server of its own
// (`tmux -L wissel-test-<random>`), killed after the test: never the
// "wissel" socket, never the owner's tmux. The session runs `cat`, so what
// goes in comes back out; no claude is involved.

const HAVE_TMUX = Tmux.available();
setDefaultTimeout(30_000);

const cleanups: (() => unknown)[] = [];
afterEach(async () => {
  for (const c of cleanups.splice(0).reverse()) await c();
});

async function waitFor(cond: () => boolean | Promise<boolean>, ms = 10_000, what = "condition"): Promise<void> {
  const end = Date.now() + ms;
  while (!(await cond())) {
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await Bun.sleep(20);
  }
}

const enc = (s: string) => new TextEncoder().encode(s);
const dec = (b: Uint8Array) => new TextDecoder().decode(b);

/** A tmux server of its own with one session printing a line, then `cat`. */
async function tmuxWorld() {
  const socket = `wissel-test-${randomBytes(4).toString("hex")}`;
  const tmux = new Tmux({ socket, systemdScope: false });
  cleanups.push(() => tmux.killServer());
  const name = `wissel-coord-${randomBytes(4).toString("hex")}`;
  const r = await tmux.startSession(["new-session", "-d", "-s", name, "-x", "80", "-y", "24", "sh", "-c", "printf 'hello-screen\\n'; exec cat"]);
  if (r.code !== 0) throw new Error(`tmux: ${r.stderr}`);
  await waitFor(async () => (await tmux.capture(name)).includes("hello-screen"), 5000, "the session's first line");
  return { tmux, name, bridge: new TerminalBridge(tmux) };
}

/** A sink that keeps what the bridge sends. */
function sink() {
  const chunks: Uint8Array[] = [];
  let closed: string | undefined;
  return {
    chunks,
    text: () => chunks.map(dec).join(""),
    closedWith: () => closed,
    sink: { data: (b: Uint8Array) => void chunks.push(b), closed: (reason: string) => void (closed = reason) },
  };
}

describe("the control-mode protocol", () => {
  test("%output data is unescaped: \\ooo octal for control bytes and the backslash, the rest raw", () => {
    expect(dec(unescapeOutput(enc("a\\015\\012b\\134c")))).toBe("a\r\nb\\c");
    expect(dec(outputOf(enc("%output %0 hi\\033[1m é"))!)).toBe("hi\x1b[1m é");
    expect(outputOf(enc("%begin 1 2 0"))).toBeUndefined();
    expect(outputOf(enc("%session-changed $1 x"))).toBeUndefined();
  });

  test("keys become send-keys -H with hex bytes, in chunks, so no browser text is parsed as a tmux command", () => {
    expect(sendKeysCommands("wissel-coord-ab12cd34", enc("ls; kill-server\r"))).toEqual(["send-keys -t =wissel-coord-ab12cd34: -H 6c 73 3b 20 6b 69 6c 6c 2d 73 65 72 76 65 72 0d"]);
    expect(sendKeysCommands("s", new Uint8Array(1200))).toHaveLength(3);
  });

  // 2026-12-07: a tmux workstream whose start failed (an untrusted
  // workspace) said "doesn't run on the tmux host", which hid the cause.
  test("with no tmux session, the refusal says why: not set to tmux, starting, its last error, still on stream, or not started", () => {
    expect(noTerminalReason(undefined, undefined)).toBe("this workstream's coordinator doesn't run on the tmux host: set its session host to tmux in the coordinator window");
    expect(noTerminalReason("stream", { state: "live", host: "stream" })).toContain("set its session host to tmux");
    expect(noTerminalReason("tmux", { state: "starting" })).toBe("the coordinator session is still starting: try again in a moment");
    const untrusted = "claude doesn't trust the coordinator workspace /home/me/.wissel/coordinator/w1 on the claude account";
    expect(noTerminalReason("tmux", { state: "stopped", lastError: untrusted })).toBe(`the coordinator session isn't running: ${untrusted}`);
    expect(noTerminalReason("tmux", { state: "live", host: "stream" })).toBe("the coordinator session still runs on the stream host: Restart it to move it to tmux");
    expect(noTerminalReason("tmux", { state: "stopped" })).toBe("the coordinator session isn't running: Start it from the session header");
    expect(noTerminalReason("tmux", undefined)).toBe("the coordinator session isn't running: Start it from the session header");
  });

  test("the screen clears, draws the captured lines with CRLF, and puts the cursor where the pane has it", () => {
    expect(dec(screenBytes("one\ntwo\n", { x: 3, y: 1 }))).toBe("\x1b[0m\x1b[H\x1b[2Jone\x1b[0m\r\ntwo\x1b[0m\x1b[2;4H");
  });

  test("blank lines below the cursor are dropped, so a terminal shorter than the pane keeps the text on screen", () => {
    const pane = ["> hi", "answer", "> ", ...Array(47).fill(""), "\x1b[0m"].join("\n") + "\n";
    expect(dec(screenBytes(pane, { x: 2, y: 2 }))).toBe("\x1b[0m\x1b[H\x1b[2J> hi\x1b[0m\r\nanswer\x1b[0m\r\n> \x1b[0m\x1b[3;3H");
    // A blank line at or above the cursor stays: the cursor's row exists.
    expect(dec(screenBytes("top\n\n\n\n", { x: 0, y: 2 }))).toBe("\x1b[0m\x1b[H\x1b[2Jtop\x1b[0m\r\n\x1b[0m\r\n\x1b[0m\x1b[3;1H");
  });

  test("the route and the Origin: the board's own Host or its public URL, nothing else, and none at all is refused", () => {
    expect(terminalRouteOf(new Request("http://b/workstreams/w1/session/terminal"))).toBe("w1");
    expect(terminalRouteOf(new Request("http://b/workstreams/w1/session/terminal?token=x"))).toBe("w1");
    expect(terminalRouteOf(new Request("http://b/workstreams/w1/session"))).toBeUndefined();
    expect(terminalRouteOf(new Request("http://b/workstreams/w1/session/terminal", { method: "POST" }))).toBeUndefined();
    const req = (origin?: string) => new Request("http://board.local:8787/workstreams/w/session/terminal", { headers: { host: "board.local:8787", ...(origin ? { origin } : {}) } });
    expect(originAllowed(req("http://board.local:8787"))).toBe(true);
    expect(originAllowed(req("https://wissel.example.com"), "https://wissel.example.com/")).toBe(true);
    expect(originAllowed(req("https://wissel.example.com"))).toBe(false);
    expect(originAllowed(req("http://evil.example"))).toBe(false);
    expect(originAllowed(req())).toBe(false);
  });
});

describe.skipIf(!HAVE_TMUX)("the bridge", () => {
  test("on connect it sends the current screen, then follows the pane's output", async () => {
    const w = await tmuxWorld();
    const s = sink();
    const opened = await w.bridge.open(w.name, s.sink, { readOnly: false });
    if (!opened.ok) throw new Error(opened.error);
    cleanups.push(() => opened.client.close());
    // Its own client, marked so the host's attach hook leaves it out.
    expect(bridgeClientPids.has(opened.client.pid)).toBe(true);
    await waitFor(() => s.text().includes("hello-screen"), 5000, "the screen");
    expect(dec(s.chunks[0]!)).toStartWith("\x1b[0m\x1b[H\x1b[2J");
    expect(dec(s.chunks[0]!)).toContain("hello-screen");
    // Output from elsewhere (another client typing) arrives as it comes.
    await w.tmux.run(["send-keys", "-t", `=${w.name}:`, "-l", "from-elsewhere"]);
    await w.tmux.run(["send-keys", "-t", `=${w.name}:`, "Enter"]);
    await waitFor(() => s.text().split("from-elsewhere").length >= 3, 5000, "the echo and cat's copy");
  });

  test("keys go in as hex: what the browser types reaches the pane, control bytes included", async () => {
    const w = await tmuxWorld();
    const s = sink();
    const opened = await w.bridge.open(w.name, s.sink, { readOnly: false });
    if (!opened.ok) throw new Error(opened.error);
    cleanups.push(() => opened.client.close());
    expect(opened.client.keys("typed-in-browser; $(x) \\ 'q'\r")).toBe(true);
    await waitFor(async () => (await w.tmux.capture(w.name)).includes("typed-in-browser; $(x) \\ 'q'"), 5000, "the typed line in the pane");
    await waitFor(() => s.text().includes("typed-in-browser"), 5000, "the typed line in the output");
    expect(opened.client.resize(100, 30)).toBe(true);
  });

  test("a read-only client's keys are dropped, and it may not size the window", async () => {
    const w = await tmuxWorld();
    const s = sink();
    const opened = await w.bridge.open(w.name, s.sink, { readOnly: true });
    if (!opened.ok) throw new Error(opened.error);
    cleanups.push(() => opened.client.close());
    await waitFor(() => s.text().includes("hello-screen"), 5000, "the screen");
    expect(opened.client.keys("read-only-keys\r")).toBe(false);
    expect(opened.client.resize(100, 30)).toBe(false);
    await Bun.sleep(300);
    expect(await w.tmux.capture(w.name)).not.toContain("read-only-keys");
    // It still watches.
    await w.tmux.run(["send-keys", "-t", `=${w.name}:`, "-l", "watched"]);
    await waitFor(() => s.text().includes("watched"), 5000, "output for the read-only client");
  });

  test("no session: refused; the session ending closes the client", async () => {
    const w = await tmuxWorld();
    const missing = await w.bridge.open("wissel-coord-nothere", sink().sink, { readOnly: false });
    expect(missing).toMatchObject({ ok: false });
    const s = sink();
    const opened = await w.bridge.open(w.name, s.sink, { readOnly: false });
    if (!opened.ok) throw new Error(opened.error);
    await w.tmux.killSession(w.name);
    await waitFor(() => s.closedWith() !== undefined, 5000, "the close");
  });
});

// ---------------------------------------------------------------------------
// The websocket.

const WS_ID = "3f2a9c1e-0000-4000-8000-000000000001";

async function socketWorld(opts: { mode?: "owner" | "tokens"; max?: number; authTimeoutMs?: number } = {}) {
  const w = await tmuxWorld();
  const board = new SqliteBoard();
  const authLog = new AuthorizationLog(board.db);
  authLog.ensureOwner("milton");
  const identity = new IdentityStore(board.db);
  const grants = new GrantStore(board.db);
  const person = (handle: string, perms: ("policy.edit" | "board.read")[]) => {
    const p = identity.addPerson(handle, handle);
    if (!p.ok) throw new Error(p.error);
    if (perms.length) expect(grants.grant(OWNER_PRINCIPAL_ID, p.principal.id, { kind: "workstream", id: WS_ID }, perms).ok).toBe(true);
    const t = identity.createToken(p.principal.id, "terminal");
    if (!t.ok) throw new Error(t.error);
    return { id: p.principal.id, token: t.secret };
  };
  const dana = person("dana", ["policy.edit", "board.read"]);
  const rob = person("rob", ["board.read"]);
  const eve = person("eve", []);
  const records: { workstreamId: string; entry: NewTranscriptEntry }[] = [];
  const sockets = terminalSockets({
    mode: opts.mode ?? "tokens",
    identity,
    grants,
    log: authLog,
    bridge: w.bridge,
    sessions: { exists: (id) => id === WS_ID, sessionName: (id) => (id === WS_ID ? w.name : undefined), record: (workstreamId, entry) => void records.push({ workstreamId, entry }) },
    ...(opts.max !== undefined ? { maxTerminals: opts.max } : {}),
    ...(opts.authTimeoutMs !== undefined ? { authTimeoutMs: opts.authTimeoutMs } : {}),
    logLine: () => {},
  });
  const server = Bun.serve<TerminalSocketData>({
    port: 0,
    hostname: "127.0.0.1",
    fetch: (req, srv) => {
      const t = sockets.handle(req, srv);
      if (t === "upgraded") return undefined;
      return t ?? new Response("the app", { status: 200 });
    },
    websocket: sockets.websocket,
  });
  cleanups.push(() => server.stop(true));
  const base = `http://127.0.0.1:${server.port}`;
  const path = `/workstreams/${WS_ID}/session/terminal`;

  /** A browser terminal: its messages, and how it closed. */
  const connect = (query = "", origin = base) => {
    const ws = new WebSocket(`ws://127.0.0.1:${server.port}${path}${query}`, { headers: { Origin: origin } } as unknown as string[]);
    ws.binaryType = "arraybuffer";
    const texts: Record<string, unknown>[] = [];
    const bytes: Uint8Array[] = [];
    let closed: { code: number; reason: string } | undefined;
    const opened = new Promise<boolean>((resolve) => {
      ws.onopen = () => resolve(true);
      ws.onerror = () => resolve(false);
    });
    ws.onmessage = (e) => {
      if (typeof e.data === "string") texts.push(JSON.parse(e.data) as Record<string, unknown>);
      else bytes.push(new Uint8Array(e.data as ArrayBuffer));
    };
    ws.onclose = (e) => void (closed = { code: e.code, reason: e.reason });
    cleanups.push(() => ws.close());
    return { ws, opened, texts, output: () => bytes.map(dec).join(""), closed: () => closed, ready: () => texts.find((t) => t.type === "ready") };
  };
  const signIn = async (c: ReturnType<typeof connect>, token: string) => {
    expect(await c.opened).toBe(true);
    c.ws.send(JSON.stringify({ token }));
    await waitFor(() => c.ready() !== undefined || c.closed() !== undefined, 5000, "ready or close");
  };
  return { ...w, identity, grants, authLog, dana, rob, eve, records, sockets, base, path, connect, signIn };
}

describe.skipIf(!HAVE_TMUX)("GET /workstreams/:id/session/terminal", () => {
  test("refused without sign-in (403, with the reason), whatever the token or Origin", async () => {
    const t = await socketWorld({ mode: "owner" });
    const r = await fetch(`${t.base}${t.path}`, { headers: { origin: t.base, upgrade: "websocket", connection: "Upgrade", "sec-websocket-key": "dGhlIHNhbXBsZSBub25jZQ==", "sec-websocket-version": "13" } });
    expect(r.status).toBe(403);
    expect(((await r.json()) as { error: string }).error).toBe(SIGN_IN_OFF);
    expect(SIGN_IN_OFF).toContain("WISSEL_AUTH=tokens");
    const c = t.connect();
    expect(await c.opened).toBe(false);
    // Other routes are the app's.
    expect((await fetch(`${t.base}/workstreams/${WS_ID}/session`)).status).toBe(200);
  });

  test("a wrong Origin, or none, is refused before the upgrade", async () => {
    const t = await socketWorld();
    expect((await fetch(`${t.base}${t.path}`, { headers: { origin: "http://evil.example" } })).status).toBe(403);
    expect((await fetch(`${t.base}${t.path}`)).status).toBe(403);
    const c = t.connect("", "http://evil.example");
    expect(await c.opened).toBe(false);
    expect((await fetch(`${t.base}/workstreams/nope/session/terminal`, { headers: { origin: t.base } })).status).toBe(404);
  });

  test("a token in the URL is ignored: only the first message signs in", async () => {
    const t = await socketWorld({ authTimeoutMs: 400 });
    const c = t.connect(`?token=${encodeURIComponent(t.dana.token)}`);
    expect(await c.opened).toBe(true);
    c.ws.send("{}");
    await waitFor(() => c.closed() !== undefined, 5000, "the close");
    expect(c.closed()!.code).toBe(4401);
    expect(c.ready()).toBeUndefined();
    // Nothing sent at all: closed when the wait for the token is over.
    const quiet = t.connect(`?token=${encodeURIComponent(t.dana.token)}`);
    expect(await quiet.opened).toBe(true);
    await waitFor(() => quiet.closed() !== undefined, 5000, "the timeout");
    expect(quiet.closed()!.code).toBe(4408);
    expect(t.records).toEqual([]);
  });

  test("policy.edit types: the screen on connect, keys reach the pane, output follows", async () => {
    const t = await socketWorld();
    const c = t.connect();
    await t.signIn(c, t.dana.token);
    expect(c.ready()).toEqual({ type: "ready", readOnly: false, session: t.name });
    await waitFor(() => c.output().includes("hello-screen"), 5000, "the screen");
    c.ws.send(enc("from-the-socket\r"));
    await waitFor(async () => (await t.tmux.capture(t.name)).includes("from-the-socket"), 5000, "the keys in the pane");
    await waitFor(() => c.output().split("from-the-socket").length >= 3, 5000, "the echo and cat's copy");
    c.ws.send(JSON.stringify({ type: "resize", cols: 90, rows: 20 }));
  });

  test("board.read gets a read-only terminal: output only, its keys dropped", async () => {
    const t = await socketWorld();
    const c = t.connect();
    await t.signIn(c, t.rob.token);
    expect(c.ready()).toEqual({ type: "ready", readOnly: true, session: t.name });
    await waitFor(() => c.output().includes("hello-screen"), 5000, "the screen");
    c.ws.send(enc("rob-was-here\r"));
    c.ws.send("rob-as-text\r");
    await Bun.sleep(300);
    const pane = await t.tmux.capture(t.name);
    expect(pane).not.toContain("rob-was-here");
    expect(pane).not.toContain("rob-as-text");
    await t.tmux.run(["send-keys", "-t", `=${t.name}:`, "-l", "for-rob"]);
    await waitFor(() => c.output().includes("for-rob"), 5000, "output for the viewer");
  });

  test("no grant, a bad token, or the session's own coordinator token: refused, and the refusal of a person is audited", async () => {
    const t = await socketWorld();
    const eve = t.connect();
    await t.signIn(eve, t.eve.token);
    expect(eve.closed()?.code).toBe(4403);
    expect(t.authLog.list({ principalId: t.eve.id }).map((r) => [r.action.kind, r.outcome])).toEqual([["terminal.connect", "denied"]]);
    const bad = t.connect();
    await t.signIn(bad, "wsl_not-a-token");
    expect(bad.closed()?.code).toBe(4401);
    const coord = t.identity.issueCoordinatorToken(WS_ID, "Checkout flow");
    if (!coord.ok) throw new Error(coord.error);
    const session = t.connect();
    await t.signIn(session, coord.secret);
    expect(session.closed()?.code).toBe(4403);
  });

  test("the fourth terminal on a session is refused", async () => {
    const t = await socketWorld();
    const three = [t.connect(), t.connect(), t.connect()];
    for (const c of three) expect([await c.opened, c.closed()]).toEqual([true, undefined]);
    // Counted from the upgrade: these haven't sent their tokens yet.
    const r = await fetch(`${t.base}${t.path}`, { headers: { origin: t.base } });
    expect(r.status).toBe(429);
    expect(((await r.json()) as { error: string }).error).toContain("at most 3");
    expect(await t.connect().opened).toBe(false);
    // One closes: room for another.
    three[0]!.ws.close();
    await waitFor(() => t.sockets.count(WS_ID) === 2, 5000, "the close to count");
    const again = t.connect();
    await t.signIn(again, t.dana.token);
    expect(again.ready()).toBeDefined();
  });

  test("connect and disconnect are in the audit log and the transcript, with who and read-only or not; keystrokes are not", async () => {
    const t = await socketWorld();
    const dana = t.connect();
    await t.signIn(dana, t.dana.token);
    const rob = t.connect();
    await t.signIn(rob, t.rob.token);
    dana.ws.send(enc("secret-keystrokes\r"));
    await waitFor(async () => (await t.tmux.capture(t.name)).includes("secret-keystrokes"), 5000, "the keys");
    dana.ws.close();
    rob.ws.close();
    await waitFor(() => t.records.length === 4, 5000, "four transcript entries");

    const audit = (id: string) => t.authLog.list({ principalId: id }).reverse().map((r) => ({ kind: r.action.kind, target: r.action.target, outcome: r.outcome, reason: r.reason }));
    expect(audit(t.dana.id)).toEqual([
      { kind: "terminal.connect", target: WS_ID, outcome: "allowed", reason: "can type" },
      { kind: "terminal.disconnect", target: WS_ID, outcome: "allowed", reason: "can type" },
    ]);
    expect(audit(t.rob.id)).toEqual([
      { kind: "terminal.connect", target: WS_ID, outcome: "allowed", reason: "read-only" },
      { kind: "terminal.disconnect", target: WS_ID, outcome: "allowed", reason: "read-only" },
    ]);
    const byEvent = (handle: string, event: string) => t.records.find((r) => (r.entry.data as { handle?: string; event?: string }).handle === handle && (r.entry.data as { event?: string }).event === event);
    expect(byEvent("dana", "connect")!.entry).toEqual({ kind: "terminal", text: "dana opened a browser terminal (can type)", data: { event: "connect", via: "browser", principalId: t.dana.id, handle: "dana", readOnly: false } });
    expect(byEvent("rob", "connect")!.entry.text).toBe("rob opened a browser terminal (read-only)");
    expect(byEvent("dana", "disconnect")!.entry.text).toBe("dana closed a browser terminal (can type)");
    expect(byEvent("rob", "disconnect")!.entry.text).toBe("rob closed a browser terminal (read-only)");
    expect(t.records.every((x) => x.workstreamId === WS_ID)).toBe(true);
    expect(JSON.stringify(t.records)).not.toContain("secret-keystrokes");
    expect(JSON.stringify(t.authLog.list({}))).not.toContain("secret-keystrokes");
  });
});
