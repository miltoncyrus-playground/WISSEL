import { afterEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { Database } from "bun:sqlite";
import { randomBytes } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { attachArgv, findWorkstream, main, readWorkstreams, type WorkstreamRef } from "../scripts/coordinator-attach.ts";
import { createApp } from "../src/api/server.ts";
import { HarnessPool } from "../src/core/harness-pool.ts";
import { Registry } from "../src/core/registry.ts";
import { SqliteBoard } from "../src/services/board.ts";
import { CoordinatorSessionHost, CoordinatorSessionStore } from "../src/services/coordinator-session.ts";
import { attachCommand, clientEntryText, parseClients, Tmux, tmuxSessionName } from "../src/services/coordinator-tmux.ts";
import { CoordinatorTranscript } from "../src/services/coordinator-transcript.ts";
import { DecisionStore } from "../src/services/decisions.ts";
import { OwnerTaskStore } from "../src/services/owner-tasks.ts";
import { TerminalBridge } from "../src/services/terminal-bridge.ts";
import { WorkstreamStore } from "../src/services/workstreams.ts";

// docs/SDD-coordinator-tmux.md §4.5, card 5: the attach line on
// GET .../session, `bun run coordinator:attach`'s lookup, and the tmux
// client-attached and client-detached hooks as `terminal` transcript
// entries. tmux tests use a server of their own (`tmux -L
// wissel-test-<random>`), killed after each test; nothing here attaches to
// the "wissel" socket or the owner's tmux.

const STAND_IN = join(import.meta.dir, "fixtures", "claude-stream", "claude");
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

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "wissel-coord-attach-"));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

describe("the attach line", () => {
  test("is `tmux -L wissel attach -t wissel-coord-<ws8>`", () => {
    expect(attachCommand(tmuxSessionName("3f2a9c1e-aaaa-4bbb-8ccc-dddddddddddd"))).toBe("tmux -L wissel attach -t wissel-coord-3f2a9c1e");
  });

  test("GET .../session gives it for a tmux workstream, and not for a stream one", async () => {
    const dir = tempDir();
    const board = new SqliteBoard();
    const workstreams = new WorkstreamStore(board.db);
    const tmuxWs = workstreams.create({ name: "Checkout flow", projects: [], coordinator: { mode: "session", host: "tmux" } });
    const streamWs = workstreams.create({ name: "Billing", projects: [], coordinator: { mode: "session" } });
    if (!tmuxWs.ok || !streamWs.ok) throw new Error("workstreams");
    // A socket of its own: the board's reconnect looks at no tmux without
    // a tmux row, and this one never touches the "wissel" server either.
    const socket = `wissel-test-${randomBytes(4).toString("hex")}`;
    const host = new CoordinatorSessionHost({
      store: new CoordinatorSessionStore(board.db),
      workstreams,
      projects: async () => [],
      board,
      ownerTasks: new OwnerTaskStore(board.db, board),
      decisions: new DecisionStore(board.db),
      harnesses: HarnessPool.from([]),
      homeDir: dir,
      tickMs: 0,
      log: () => {},
      tmux: { socket, systemdScope: false },
    });
    cleanups.push(() => host.dispose());
    const app = createApp(board, Registry.from([]), undefined, { harnesses: HarnessPool.from([]), coordinatorSession: host });
    expect(app.sessionHost).toBe(host);
    const get = async (id: string) => (await (await app(new Request(`http://board/workstreams/${id}/session`))).json()) as { attach?: string };
    expect((await get(tmuxWs.workstream.id)).attach).toBe(`tmux -L ${socket} attach -t ${tmuxSessionName(tmuxWs.workstream.id)}`);
    expect((await get(streamWs.workstream.id)).attach).toBeUndefined();
  });
});

describe("bun run coordinator:attach", () => {
  const list: WorkstreamRef[] = [
    { id: "3f2a9c1e-0000-4000-8000-000000000001", name: "Checkout flow", host: "tmux" },
    { id: "3f2a77aa-0000-4000-8000-000000000002", name: "Billing", host: "tmux", rowHost: "tmux", tmuxSession: "wissel-coord-3f2a77aa" },
    { id: "9b9b9b9b-0000-4000-8000-000000000003", name: "Twin" },
    { id: "9c9c9c9c-0000-4000-8000-000000000004", name: "twin" },
  ];

  test("finds a workstream by id, by name in any case, or by the start of its id when only one matches", () => {
    expect(findWorkstream(list, "3f2a9c1e-0000-4000-8000-000000000001")).toMatchObject({ ok: true, workstream: { name: "Checkout flow" } });
    expect(findWorkstream(list, "checkout FLOW")).toMatchObject({ ok: true, workstream: { name: "Checkout flow" } });
    expect(findWorkstream(list, "3f2a9c")).toMatchObject({ ok: true, workstream: { name: "Checkout flow" } });
    expect(findWorkstream(list, "3f2a")).toMatchObject({ ok: false, error: expect.stringContaining("starts 2 workstream ids") });
    expect(findWorkstream(list, "3f2")).toMatchObject({ ok: false, error: expect.stringContaining('no workstream "3f2"') });
    expect(findWorkstream(list, "twin")).toMatchObject({ ok: false, error: expect.stringContaining("2 workstreams are called") });
    expect(findWorkstream(list, "Nope")).toMatchObject({ ok: false, error: expect.stringContaining("Checkout flow (3f2a9c1e)") });
    expect(findWorkstream(list, "  ")).toMatchObject({ ok: false });
  });

  test("runs tmux attach on the wissel socket, and refuses a stream-host workstream", () => {
    expect(attachArgv(list[0]!)).toEqual({ ok: true, argv: ["tmux", "-L", "wissel", "attach", "-t", "wissel-coord-3f2a9c1e"] });
    expect(attachArgv(list[1]!)).toEqual({ ok: true, argv: ["tmux", "-L", "wissel", "attach", "-t", "wissel-coord-3f2a77aa"] });
    expect(attachArgv(list[2]!)).toMatchObject({ ok: false, error: expect.stringContaining("doesn't run on the tmux host") });
  });

  test("reads the board named by WISSEL_DB_PATH, read-only, and runs the attach for the workstream it names", async () => {
    const dir = tempDir();
    const dbPath = join(dir, "board.sqlite");
    const db = new Database(dbPath);
    const workstreams = new WorkstreamStore(db);
    const store = new CoordinatorSessionStore(db);
    const ws = workstreams.create({ name: "Checkout flow", projects: [], coordinator: { mode: "session", host: "tmux" } });
    const stream = workstreams.create({ name: "Billing", projects: [], coordinator: { mode: "session" } });
    if (!ws.ok || !stream.ok) throw new Error("workstreams");
    store.update(ws.workstream.id, { state: "live", host: "tmux", tmuxSession: tmuxSessionName(ws.workstream.id) });
    db.close();

    expect(readWorkstreams(dbPath).map((w) => w.name)).toEqual(["Checkout flow", "Billing"]);
    const ran: string[][] = [];
    const errors: string[] = [];
    const run = async (argv: string[]) => (ran.push(argv), 0);
    const err = (l: string) => void errors.push(l);
    expect(await main(["checkout", "flow"], { WISSEL_DB_PATH: dbPath }, run, err)).toBe(0);
    expect(ran).toEqual([["tmux", "-L", "wissel", "attach", "-t", tmuxSessionName(ws.workstream.id)]]);
    expect(await main([ws.workstream.id.slice(0, 8)], { WISSEL_DB_PATH: dbPath }, run, err)).toBe(0);
    expect(ran).toHaveLength(2);

    expect(await main(["Billing"], { WISSEL_DB_PATH: dbPath }, run, err)).toBe(2);
    expect(errors.at(-1)).toContain("doesn't run on the tmux host");
    expect(await main(["Nope"], { WISSEL_DB_PATH: dbPath }, run, err)).toBe(2);
    expect(await main([], { WISSEL_DB_PATH: dbPath }, run, err)).toBe(2);
    expect(errors.at(-1)).toContain("usage");
    expect(await main(["Checkout flow"], { WISSEL_DB_PATH: join(dir, "missing.sqlite") }, run, err)).toBe(2);
    expect(errors.at(-1)).toContain("WISSEL_DB_PATH");
    expect(ran).toHaveLength(2);
  });
});

describe("terminal entries from tmux's client hooks", () => {
  test("who and from where, from list-clients", () => {
    const [a, b] = parseClients("4242\t/dev/pts/3\tmilton\txterm-256color\t0\t0\n4343\t\t\t\t1\t1\n");
    expect(a).toEqual({ pid: 4242, tty: "/dev/pts/3", user: "milton", termname: "xterm-256color", control: false, readOnly: false });
    expect(clientEntryText(a!, "attached", "board-user")).toBe("milton attached to the session (/dev/pts/3, xterm-256color)");
    expect(clientEntryText(b!, "detached", "board-user")).toBe("board-user detached from the session (tmux control mode, read-only)");
  });

  test.skipIf(!HAVE_TMUX)("attaching and detaching post `terminal` entries; the browser bridge's own clients don't", async () => {
    const dir = tempDir();
    const board = new SqliteBoard();
    const workstreams = new WorkstreamStore(board.db);
    const made = workstreams.create({ name: "Checkout flow", projects: [], coordinator: { mode: "session", host: "tmux" } });
    if (!made.ok) throw new Error(made.error);
    const ws = made.workstream;
    const socket = `wissel-test-${randomBytes(4).toString("hex")}`;
    const tmux = new Tmux({ socket, systemdScope: false });
    cleanups.push(() => tmux.killServer());
    const transcript = new CoordinatorTranscript(board.db);
    const scriptPath = join(dir, "script.json");
    writeFileSync(scriptPath, "{}");
    const host = new CoordinatorSessionHost({
      store: new CoordinatorSessionStore(board.db),
      workstreams,
      projects: async () => [],
      board,
      ownerTasks: new OwnerTaskStore(board.db, board),
      decisions: new DecisionStore(board.db),
      harnesses: HarnessPool.from([{ id: "h1", tool: "claude-cli", label: "Main", enabled: true, env: { CLAUDE_CONFIG_DIR: join(dir, "cfg") } }]),
      homeDir: dir,
      command: [process.execPath, STAND_IN],
      extraEnv: { FAKE_CLAUDE_LOG: join(dir, "claude.log"), FAKE_CLAUDE_SCRIPT: scriptPath },
      isTrusted: async () => true,
      instructions: async () => "STANDING INSTRUCTIONS",
      signIn: () => true,
      tickMs: 0,
      log: () => {},
      transcript,
      tmux: { socket, systemdScope: false, pollMs: 60_000, exitWaitMs: 2000, hooksSettings: () => ({}) },
    });
    cleanups.push(() => host.dispose());
    cleanups.push(() => host.stop(ws.id));
    expect(await host.start(ws.id)).toEqual({ ok: true });
    const name = tmuxSessionName(ws.id);
    const terminalEntries = () => transcript.last(ws.id, 100).filter((e) => e.kind === "terminal");
    // The hooks are on the session once the host has adopted it.
    await waitFor(async () => (await tmux.run(["show-hooks", "-t", `=${name}:`])).stdout.includes("client-detached"), 5000, "the client hooks");

    // A client of its own (control mode, so no PTY is needed).
    const client = Bun.spawn([...tmux.base(), "-C", "attach-session", "-t", `=${name}`], { env: tmux.env(), stdin: "pipe", stdout: "ignore", stderr: "ignore" });
    await waitFor(() => terminalEntries().length === 1, 5000, "the attached entry");
    expect(terminalEntries()[0]).toMatchObject({ kind: "terminal", data: { event: "attached", via: "tmux", control: true } });
    expect(terminalEntries()[0]!.text).toContain("attached to the session (tmux control mode)");
    client.stdin.end();
    await client.exited;
    await waitFor(() => terminalEntries().length === 2, 5000, "the detached entry");
    expect(terminalEntries()[1]).toMatchObject({ kind: "terminal", data: { event: "detached", via: "tmux" } });

    // The bridge's client: the websocket records it, not the hook.
    const bridge = new TerminalBridge(tmux);
    const opened = await bridge.open(name, { data: () => {}, closed: () => {} }, { readOnly: true });
    if (!opened.ok) throw new Error(opened.error);
    await waitFor(async () => ((await tmux.clients(name)) ?? []).some((c) => c.pid === opened.client.pid), 5000, "the bridge's client");
    opened.client.close();
    await waitFor(async () => !((await tmux.clients(name)) ?? []).some((c) => c.pid === opened.client.pid), 5000, "the bridge's client to go");
    await Bun.sleep(300);
    expect(terminalEntries()).toHaveLength(2);
  });
});
