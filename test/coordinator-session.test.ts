import { afterEach, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SqliteBoard } from "../src/services/board.ts";
import { WorkstreamStore, type Workstream } from "../src/services/workstreams.ts";
import { DecisionStore, type Decision } from "../src/services/decisions.ts";
import { OwnerTaskStore } from "../src/services/owner-tasks.ts";
import { HarnessPool } from "../src/core/harness-pool.ts";
import type { Project, TaskCard } from "../src/core/types.ts";
import { buildBriefing, claudeTrustsFolder, contextWindowFor, SIGN_IN_REQUIRED, signInOn, CoordinatorSessionHost, EVENT_BATCH_MS, EVENTS_HEADER, OWNER_MESSAGE_HEADER, CoordinatorSessionStore, SCRIPTED_SESSION_HOME, scriptedSessionDeps, type CoordinatorSessionDeps, type CoordinatorSessionRow, type CoordinatorSessionState } from "../src/services/coordinator-session.ts";

// docs/SDD-coordinator-session.md §4.1, §6, card 1: the session host,
// driven by the multi-turn stand-in claude. No model is called.

const STAND_IN = join(import.meta.dir, "fixtures", "claude-stream", "claude");

const hosts: CoordinatorSessionHost[] = [];
afterEach(async () => {
  await Promise.all(hosts.splice(0).map((h) => h.dispose()));
});

async function waitFor(cond: () => boolean, ms = 5000, what = "condition"): Promise<void> {
  const end = Date.now() + ms;
  while (!cond()) {
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await Bun.sleep(10);
  }
}

interface LogEntry {
  event: "spawn" | "stdin";
  argv?: string[];
  line?: string;
}

function setup(opts: { script?: unknown; deps?: Partial<CoordinatorSessionDeps>; cap?: number; timezone?: string } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "wissel-coord-session-"));
  const logPath = join(dir, "claude.log");
  const scriptPath = join(dir, "script.json");
  writeFileSync(scriptPath, JSON.stringify(opts.script ?? {}));
  const board = new SqliteBoard();
  const workstreams = new WorkstreamStore(board.db);
  const decisions = new DecisionStore(board.db);
  const ownerTasks = new OwnerTaskStore(board.db, board);
  const store = new CoordinatorSessionStore(board.db);
  const project: Project = { id: "p1", name: "Wissel", path: "/repo/wissel", source: "local", createdAt: "2026-11-01T00:00:00.000Z" } as Project;
  const created = workstreams.create({
    name: "Checkout flow",
    ticket: "CHK-1",
    projects: [{ projectId: "p1", role: "decide", decideAlone: ["plan-batch"], mustAsk: ["pr.merge-forward"], never: ["host.restart-when-idle"] }],
    coordinator: { mode: "session", ...(opts.cap !== undefined ? { dailySpendUsd: opts.cap } : {}) },
    ...(opts.timezone ? { quietHours: { start: "22:00", end: "07:00", timezone: opts.timezone } } : {}),
  });
  if (!created.ok) throw new Error(created.error);
  const ws = created.workstream;
  const host = new CoordinatorSessionHost({
    store,
    workstreams,
    projects: async () => [project],
    board,
    ownerTasks,
    decisions,
    harnesses: HarnessPool.from([{ id: "h1", tool: "claude-cli", label: "Main", enabled: true, env: { CLAUDE_CONFIG_DIR: join(dir, "cfg") } }]),
    homeDir: dir,
    command: [process.execPath, STAND_IN],
    extraEnv: { FAKE_CLAUDE_LOG: logPath, FAKE_CLAUDE_SCRIPT: scriptPath },
    isTrusted: async () => true,
    instructions: async () => "STANDING INSTRUCTIONS",
    signIn: () => true,
    tickMs: 0,
    log: () => {},
    ...opts.deps,
  });
  hosts.push(host);
  const results: { workstreamId: string; result: string }[] = [];
  const states: CoordinatorSessionState[] = [];
  host.subscribe((e) => {
    // The transitions: a state event also comes for any other change of
    // the row (spend, context), with the state unchanged.
    if (e.kind === "state") {
      if (states[states.length - 1] !== e.row.state) states.push(e.row.state);
    } else if ((e.message as { type?: string }).type === "result") results.push({ workstreamId: e.workstreamId, result: (e.message as { result: string }).result });
  });
  const log = (): LogEntry[] => (existsSync(logPath) ? readFileSync(logPath, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l) as LogEntry) : []);
  const spawns = () => log().filter((e) => e.event === "spawn");
  const userTurns = () => log().filter((e) => e.event === "stdin").map((e) => JSON.parse(e.line!) as { type: string; message?: { content: string } }).filter((m) => m.type === "user").map((m) => m.message!.content);
  return { dir, board, workstreams, decisions, ownerTasks, store, ws, host, results, states, log, spawns, userTurns };
}

describe("start and briefing", () => {
  test("start spawns one stream-json process, sends Remote Control first and the briefing as the first turn, and goes live on the first result", async () => {
    const t = setup();
    const card = await t.board.create({ title: "Add the payment step", body: "", labels: [], workstreamId: t.ws.id });
    await t.board.create({ title: "Old work", body: "", labels: [], workstreamId: t.ws.id }).then((c) => t.board.move(c.id, "done"));
    await t.ownerTasks.create({ title: "Sign in to the work account", why: "Expired.", steps: ["Run claude /login"] });
    t.decisions.add({ workstreamId: t.ws.id, text: "Batch the checkout cards", alternative: "One at a time", by: "wissel" });

    expect(await t.host.start(t.ws.id)).toEqual({ ok: true });
    expect(t.host.row(t.ws.id).state).toBe("starting");
    await waitFor(() => t.host.row(t.ws.id).state === "live", 5000, "live");

    const [spawn] = t.spawns();
    expect(spawn!.argv).toEqual(["-p", "--input-format", "stream-json", "--output-format", "stream-json", "--verbose", "--permission-mode", "default", "--mcp-config", join(t.dir, ".wissel", "coordinator", t.ws.id, "wissel-mcp.json"), "--strict-mcp-config", "--allowedTools", "mcp__wissel__*,mcp__wissel__wissel_inbox"]);
    const stdin = t.log().filter((e) => e.event === "stdin").map((e) => JSON.parse(e.line!) as { type: string; request?: { subtype: string } });
    expect(stdin[0]).toMatchObject({ type: "control_request", request: { subtype: "remote_control" } });
    expect(stdin[1]!.type).toBe("user");

    const briefing = t.userTurns()[0]!;
    expect(briefing.startsWith("STANDING INSTRUCTIONS")).toBe(true);
    for (const s of ["# Workstream: Checkout flow", "ticket: CHK-1", "Wissel (/repo/wissel): role decide", "decideAlone: plan-batch", "mustAsk: pr.merge-forward", "never: host.restart-when-idle", card.id.slice(0, 8), "Add the payment step", "Sign in to the work account", "Batch the checkout cards"]) {
      expect(briefing).toContain(s);
    }
    expect(briefing).not.toContain("Old work");
    // The owner task's own backing card shows once, as an owner task.
    expect(briefing.match(/Sign in to the work account/g)?.length).toBe(1);

    const row = t.host.row(t.ws.id);
    expect(row.sessionId).toMatch(/^fake-session-/);
    expect(row.remoteSessionUrl).toBe(`https://claude.ai/code/${row.sessionId}`);
    expect(row.contextTokens).toBe(1000);
    expect(row.startedAt).toBeDefined();
    expect(row.lastTurnAt).toBeDefined();
    expect(t.host.isRunning(t.ws.id)).toBe(true);
    // At most one process per workstream.
    expect(await t.host.start(t.ws.id)).toEqual({ ok: true });
    expect(t.spawns()).toHaveLength(1);
  });

  test("the briefing lists only the last 20 decisions, newest first", () => {
    const ws = { id: "w", name: "W", projects: [], createdAt: "" } as Workstream;
    const decisions = Array.from({ length: 25 }, (_, i) => ({ id: `d${i}`, workstreamId: "w", text: `decision ${24 - i}`, alternative: "", by: "wissel", status: "taken", at: `t${24 - i}` }) as Decision);
    const text = buildBriefing({ instructions: "I", workstream: ws, projects: [], cards: [] as TaskCard[], ownerTasks: [], decisions });
    expect(text).toContain("## Last decisions (20)");
    expect(text).toContain("decision 24");
    expect(text).toContain("decision 5");
    expect(text).not.toContain("decision 4\n");
    expect(text.endsWith("decision 5")).toBe(true);
  });
});

describe("turns", () => {
  test("turns go in order, and input sent during a turn waits and goes as the next turn", async () => {
    const t = setup({ script: { turns: [{}, { delayMs: 400, text: "slow" }, { text: "batched" }] } });
    await t.host.start(t.ws.id);
    await waitFor(() => t.host.row(t.ws.id).state === "live");

    await t.host.send(t.ws.id, "one");
    await t.host.send(t.ws.id, "two");
    await t.host.send(t.ws.id, "three");
    expect(t.host.queued(t.ws.id)).toEqual(["two", "three"]);

    await waitFor(() => t.results.length === 3, 5000, "three results");
    expect(t.userTurns().slice(1)).toEqual(["one", "two\n\nthree"]);
    expect(t.results.map((r) => r.result)).toEqual([expect.stringMatching(/^reply 1/), "slow", "batched"]);
    expect(t.host.queued(t.ws.id)).toEqual([]);
    expect(t.spawns()).toHaveLength(1);
  });

  test("input sent while the briefing runs waits for it", async () => {
    const t = setup({ script: { turns: [{ delayMs: 200 }] } });
    await t.host.start(t.ws.id);
    await t.host.send(t.ws.id, "hello");
    expect(t.host.queued(t.ws.id)).toEqual(["hello"]);
    await waitFor(() => t.results.length === 2);
    expect(t.userTurns()[1]).toBe("hello");
  });
});

describe("events and owner messages (card 3)", () => {
  test("events arriving within the batch window go as one turn; a later one goes as its own", async () => {
    const t = setup({ deps: { batchMs: 300 } });
    await t.host.start(t.ws.id);
    await waitFor(() => t.host.row(t.ws.id).state === "live");
    t.host.sendEvent(t.ws.id, "- card.review one");
    await Bun.sleep(50);
    t.host.sendEvent(t.ws.id, "- card.review two");
    t.host.sendEvent(t.ws.id, "- pr.merged three");
    expect(t.host.pendingEvents(t.ws.id)).toHaveLength(3);
    expect(t.userTurns()).toHaveLength(1);
    await waitFor(() => t.results.length === 2, 5000, "the batch's result");
    expect(t.userTurns()[1]).toBe(`${EVENTS_HEADER}\n- card.review one\n- card.review two\n- pr.merged three`);
    t.host.sendEvent(t.ws.id, "- card.failed four");
    await waitFor(() => t.results.length === 3, 5000, "the second batch's result");
    expect(t.userTurns()[2]).toBe(`${EVENTS_HEADER}\n- card.failed four`);
    expect(t.userTurns()).toHaveLength(3);
    expect(EVENT_BATCH_MS).toBe(5000);
  });

  test("an owner message is marked as the owner's, after the events already waiting", async () => {
    const t = setup({ deps: { batchMs: 60_000 } });
    await t.host.start(t.ws.id);
    await waitFor(() => t.host.row(t.ws.id).state === "live");
    t.host.sendEvent(t.ws.id, "- card.review one");
    expect(await t.host.sendOwnerMessage(t.ws.id, "Hold the checkout cards until Monday.")).toEqual({ ok: true });
    expect(t.host.pendingEvents(t.ws.id)).toEqual([]);
    await waitFor(() => t.results.length === 3, 5000, "both turns' results");
    // The waiting event went straight away as its own turn; the owner's
    // message waited for it and went next.
    expect(t.userTurns().slice(1)).toEqual([`${EVENTS_HEADER}\n- card.review one`, `${OWNER_MESSAGE_HEADER}\nHold the checkout cards until Monday.`]);
  });

  test("sendTurn goes unbatched after the events waiting, and reports a failed session", async () => {
    const t = setup({ deps: { batchMs: 60_000 } });
    await t.host.start(t.ws.id);
    await waitFor(() => t.host.row(t.ws.id).state === "live");
    t.host.sendEvent(t.ws.id, "- card.review one");
    expect(await t.host.sendTurn(t.ws.id, "Decision: triage-red, for card c1.")).toEqual({ ok: true });
    expect(t.host.pendingEvents(t.ws.id)).toEqual([]);
    await waitFor(() => t.results.length === 3, 5000, "both turns' results");
    expect(t.userTurns().slice(1)).toEqual([`${EVENTS_HEADER}\n- card.review one`, "Decision: triage-red, for card c1."]);
    await t.host.stop(t.ws.id);
    t.store.update(t.ws.id, { state: "failed", lastError: "crashed" });
    const r = await t.host.sendTurn(t.ws.id, "Decision: triage-red, for card c2.");
    expect(r.ok).toBe(false);
  });

  test("in use while starting, live or idle; not when never started, stopped or failed", async () => {
    const t = setup();
    expect(t.host.inUse(t.ws.id)).toBe(false);
    await t.host.start(t.ws.id);
    expect(t.host.inUse(t.ws.id)).toBe(true);
    await waitFor(() => t.host.row(t.ws.id).state === "live");
    expect(t.host.inUse(t.ws.id)).toBe(true);
    await t.host.stop(t.ws.id);
    expect(t.host.inUse(t.ws.id)).toBe(false);
    t.store.update(t.ws.id, { state: "idle" });
    expect(t.host.inUse(t.ws.id)).toBe(true);
    t.store.update(t.ws.id, { state: "failed" });
    expect(t.host.inUse(t.ws.id)).toBe(false);
  });
});

describe("idle and resume", () => {
  test("with no turn for IDLE_MS the process exits; the next input starts it again with --resume and no new briefing", async () => {
    const t = setup({ deps: { idleMs: 150 } });
    await t.host.send(t.ws.id, "first");
    await waitFor(() => t.results.length === 2, 5000, "briefing and first");
    const sessionId = t.host.row(t.ws.id).sessionId!;
    await waitFor(() => t.host.row(t.ws.id).state === "idle" && !t.host.isRunning(t.ws.id), 5000, "idle");

    await t.host.send(t.ws.id, "back again");
    await waitFor(() => t.results.length === 3, 5000, "resumed result");
    const second = t.spawns()[1]!;
    expect(second.argv!.slice(-2)).toEqual(["--resume", sessionId]);
    expect(t.userTurns()).toEqual([expect.stringContaining("STANDING INSTRUCTIONS"), "first", "back again"]);
    expect(t.host.row(t.ws.id)).toMatchObject({ state: "live", sessionId });
    expect(t.states).toEqual(["starting", "live", "idle", "starting", "live"]);
  });

  test("stop ends the process and keeps the session id; shutdown leaves the row idle to resume", async () => {
    const t = setup();
    await t.host.start(t.ws.id);
    await waitFor(() => t.host.row(t.ws.id).state === "live");
    await t.host.stop(t.ws.id);
    expect(t.host.isRunning(t.ws.id)).toBe(false);
    expect(t.host.row(t.ws.id).state).toBe("stopped");
    expect(t.host.row(t.ws.id).sessionId).toBeDefined();

    // Resumable and nothing to say: it waits idle, with no process.
    expect(await t.host.start(t.ws.id)).toEqual({ ok: true });
    expect(t.host.row(t.ws.id).state).toBe("idle");
    expect(t.spawns()).toHaveLength(1);

    await t.host.send(t.ws.id, "again");
    await waitFor(() => t.host.row(t.ws.id).state === "live" && t.spawns().length === 2);
    t.host.shutdown();
    await waitFor(() => !t.host.isRunning(t.ws.id), 5000, "shutdown");
    await waitFor(() => t.host.row(t.ws.id).state === "idle");
    await Bun.sleep(50);
    expect(t.spawns()).toHaveLength(2);
  });
});

describe("crashes", () => {
  test("a crash restarts after each backoff; when none is left the session is failed, with an owner task", async () => {
    const t = setup({ script: { crashOnStart: true }, deps: { backoffMs: [20, 20, 20] } });
    await t.host.send(t.ws.id, "hello");
    await waitFor(() => t.host.row(t.ws.id).state === "failed", 5000, "failed");
    expect(t.spawns()).toHaveLength(4);
    expect(t.host.row(t.ws.id).lastError).toContain("claude exited 3");
    const tasks = t.ownerTasks.list("open").filter((x) => x.title === "The coordinator session for Checkout flow keeps crashing");
    expect(tasks).toHaveLength(1);
    expect(tasks[0]!.why).toContain("decision cards");
    // The input is kept for when it runs again.
    expect(t.host.queued(t.ws.id)).toEqual(["hello"]);
    expect(await t.host.send(t.ws.id, "more")).toMatchObject({ ok: false, error: expect.stringContaining("failed") });
    await Bun.sleep(100);
    expect(t.spawns()).toHaveLength(4);
  });

  test("a crash mid-turn resumes the session and sends the unanswered turn again; a result resets the count", async () => {
    const t = setup({ script: { spawns: [{ turns: [{}, { crash: true }] }, {}] }, deps: { backoffMs: [20] } });
    await t.host.start(t.ws.id);
    await waitFor(() => t.host.row(t.ws.id).state === "live");
    const sessionId = t.host.row(t.ws.id).sessionId!;
    await t.host.send(t.ws.id, "will crash");
    await waitFor(() => t.spawns().length === 2 && t.results.length === 2, 5000, "resumed answer");
    expect(t.spawns()[1]!.argv!.slice(-2)).toEqual(["--resume", sessionId]);
    expect(t.userTurns().slice(-1)).toEqual(["will crash"]);
    expect(t.host.row(t.ws.id).state).toBe("live");
  });

  test("restart clears a failed session and starts it again", async () => {
    const t = setup({ script: { spawns: [{ crashOnStart: true }, {}] }, deps: { backoffMs: [] } });
    await t.host.start(t.ws.id);
    await waitFor(() => t.host.row(t.ws.id).state === "failed");
    expect(await t.host.restart(t.ws.id)).toEqual({ ok: true });
    await waitFor(() => t.host.row(t.ws.id).state === "live");
    expect(t.host.row(t.ws.id).lastError).toBeUndefined();
  });
});

describe("workspace trust", () => {
  test("start refuses an untrusted workspace with an owner task, and spawns nothing", async () => {
    const t = setup({ deps: { isTrusted: async () => false } });
    const r = await t.host.start(t.ws.id);
    expect(r).toMatchObject({ ok: false, error: expect.stringContaining("doesn't trust") });
    expect(t.spawns()).toHaveLength(0);
    const folder = join(t.dir, ".wissel", "coordinator", t.ws.id);
    expect(existsSync(folder)).toBe(true);
    expect(t.host.row(t.ws.id)).toMatchObject({ state: "failed" });
    const [task] = t.ownerTasks.list("open").filter((x) => x.title === "Trust the coordinator workspace for Checkout flow");
    expect(task!.steps[0]).toContain(`cd ${folder} && CLAUDE_CONFIG_DIR=${join(t.dir, "cfg")} claude`);
    // A second refusal doesn't raise a second task.
    await t.host.restart(t.ws.id);
    expect(t.ownerTasks.list("open").filter((x) => x.title.startsWith("Trust the coordinator"))).toHaveLength(1);
  });

  test("claude's own untrusted-workspace refusal is not a crash: no retry, an owner task", async () => {
    const t = setup({ script: { untrusted: true }, deps: { backoffMs: [20, 20, 20] } });
    await t.host.start(t.ws.id);
    await waitFor(() => t.host.row(t.ws.id).state === "failed");
    await Bun.sleep(100);
    expect(t.spawns()).toHaveLength(1);
    expect(t.ownerTasks.list("open").some((x) => x.title === "Trust the coordinator workspace for Checkout flow")).toBe(true);
  });

  test("trust is read from the harness account's .claude.json", async () => {
    const dir = mkdtempSync(join(tmpdir(), "wissel-trust-"));
    writeFileSync(join(dir, ".claude.json"), JSON.stringify({ projects: { "/a": { hasTrustDialogAccepted: true }, "/b": { hasTrustDialogAccepted: false } } }));
    expect(await claudeTrustsFolder("/a", { CLAUDE_CONFIG_DIR: dir })).toBe(true);
    expect(await claudeTrustsFolder("/b", { CLAUDE_CONFIG_DIR: dir })).toBe(false);
    expect(await claudeTrustsFolder("/c", { CLAUDE_CONFIG_DIR: dir })).toBe(false);
    expect(await claudeTrustsFolder("/a", undefined, dir)).toBe(true);
    expect(await claudeTrustsFolder("/a", undefined, join(dir, "missing"))).toBe(false);
  });

  test("with no enabled claude-cli harness, start refuses", async () => {
    const t = setup({ deps: { harnesses: HarnessPool.from([{ id: "h1", tool: "claude-cli", label: "Off", enabled: false }]) } });
    expect(await t.host.start(t.ws.id)).toMatchObject({ ok: false, error: expect.stringContaining("no enabled claude-cli harness") });
    expect(t.spawns()).toHaveLength(0);
  });
});

describe("mode, fallback and limits (card 6)", () => {
  test("a workstream set to cards (or with no mode) runs on cards: start refuses with why, and nothing spawns", async () => {
    const t = setup();
    t.workstreams.update(t.ws.id, { coordinator: { mode: "cards" } });
    expect(await t.host.start(t.ws.id)).toMatchObject({ ok: false, error: expect.stringContaining("set to decision cards") });
    expect(t.host.inUse(t.ws.id)).toBe(false);
    expect(t.host.judgment(t.ws.id)).toEqual({ runsOn: "cards", reason: "the workstream is set to decision cards" });
    const bare = t.workstreams.create({ name: "No mode", projects: [] });
    if (!bare.ok) throw new Error(bare.error);
    expect(t.host.judgment(bare.workstream.id)).toMatchObject({ runsOn: "cards", reason: "the workstream is set to decision cards" });
    expect(t.spawns()).toHaveLength(0);
  });

  test("sign-in: start refuses unless WISSEL_AUTH=tokens, says why, and spawns nothing", async () => {
    const t = setup({ deps: { signIn: () => false } });
    expect(await t.host.start(t.ws.id)).toEqual({ ok: false, error: SIGN_IN_REQUIRED });
    expect(SIGN_IN_REQUIRED).toContain("WISSEL_AUTH=tokens");
    expect(t.host.row(t.ws.id)).toMatchObject({ state: "stopped", lastError: SIGN_IN_REQUIRED });
    expect(t.host.inUse(t.ws.id)).toBe(false);
    expect(t.spawns()).toHaveLength(0);
    // The default reads WISSEL_AUTH.
    expect(signInOn({ WISSEL_AUTH: "tokens" })).toBe(true);
    expect(signInOn({ WISSEL_AUTH: " tokens " })).toBe(true);
    expect(signInOn({})).toBe(false);
    expect(signInOn({ WISSEL_AUTH: "owner" })).toBe(false);
    const byEnv = setup({ deps: { signIn: undefined } });
    const before = process.env.WISSEL_AUTH;
    delete process.env.WISSEL_AUTH;
    try {
      expect(await byEnv.host.start(byEnv.ws.id)).toEqual({ ok: false, error: SIGN_IN_REQUIRED });
    } finally {
      if (before !== undefined) process.env.WISSEL_AUTH = before;
    }
  });

  test("fallback: a failed session, a stopped one, or no free claude-cli harness sends the workstream to cards", async () => {
    const t = setup();
    t.store.update(t.ws.id, { state: "idle", sessionId: "s1" });
    expect(t.host.judgment(t.ws.id)).toEqual({ runsOn: "session" });
    t.store.update(t.ws.id, { state: "failed", lastError: "claude exited 3" });
    expect(t.host.judgment(t.ws.id)).toMatchObject({ runsOn: "cards", reason: expect.stringContaining("the session is failed (claude exited 3)") });
    expect(t.host.inUse(t.ws.id)).toBe(false);
    t.store.update(t.ws.id, { state: "stopped", lastError: undefined });
    expect(t.host.judgment(t.ws.id)).toMatchObject({ runsOn: "cards", reason: expect.stringContaining("the session is stopped") });

    const none = setup({ deps: { harnesses: HarnessPool.from([{ id: "h1", tool: "claude-cli", label: "Off", enabled: false }]) } });
    none.store.update(none.ws.id, { state: "idle", sessionId: "s1" });
    expect(none.host.judgment(none.ws.id)).toEqual({ runsOn: "cards", reason: "no claude-cli harness is free" });
    expect(none.host.inUse(none.ws.id)).toBe(false);
  });

  test("each turn's spend and context reach the window, though the state stays live", async () => {
    const t = setup();
    const rows: CoordinatorSessionRow[] = [];
    t.host.subscribe((e) => {
      if (e.kind === "state") rows.push(e.row);
    });
    await t.host.send(t.ws.id, "one");
    await waitFor(() => t.results.length === 2, 5000, "briefing and one");
    const last = rows[rows.length - 1]!;
    expect(last.state).toBe("live");
    expect(last.spendTodayUsd).toBeCloseTo(0.02, 6);
    expect(last.contextTokens).toBe(2000);
    // One "Session live" line in the chat, not one per turn.
    expect(t.states).toEqual(["starting", "live"]);
  });

  test("the spend cap: reached, the session stops for the day, cards take over with an owner task; it's back after UTC midnight", async () => {
    let now = new Date("2026-11-30T10:00:00.000Z");
    const t = setup({ cap: 0.025, deps: { clock: () => now } });
    await t.host.send(t.ws.id, "one");
    await waitFor(() => t.results.length === 2, 5000, "briefing and one");
    expect(t.host.row(t.ws.id)).toMatchObject({ state: "live", spendDay: "2026-11-30" });
    expect(t.host.row(t.ws.id).spendTodayUsd).toBeCloseTo(0.02, 6);
    await t.host.send(t.ws.id, "two");
    await waitFor(() => t.host.row(t.ws.id).state === "stopped" && !t.host.isRunning(t.ws.id), 5000, "stopped for the day");

    const row = t.host.row(t.ws.id);
    expect(row).toMatchObject({ capDay: "2026-11-30", lastError: expect.stringContaining("stopped for the day") });
    expect(t.host.inUse(t.ws.id)).toBe(false);
    expect(t.host.judgment(t.ws.id)).toMatchObject({ runsOn: "cards", reason: expect.stringContaining("spend cap") });
    const tasks = t.ownerTasks.list("open").filter((x) => x.title === "The coordinator session for Checkout flow reached its daily spend cap");
    expect(tasks).toHaveLength(1);
    expect(tasks[0]!.why).toContain("decision cards have taken over");
    expect(await t.host.send(t.ws.id, "three")).toMatchObject({ ok: false, error: expect.stringContaining("spend cap") });
    expect(await t.host.start(t.ws.id)).toMatchObject({ ok: false, error: expect.stringContaining("reached the cap") });
    expect(t.spawns()).toHaveLength(1);

    // UTC midnight: the spend resets and the session is back, idle, to
    // resume on its next input.
    now = new Date("2026-12-01T00:00:30.000Z");
    expect(t.host.row(t.ws.id)).toMatchObject({ state: "idle", spendTodayUsd: 0, spendDay: "2026-12-01" });
    expect(t.host.row(t.ws.id).capDay).toBeUndefined();
    expect(t.host.inUse(t.ws.id)).toBe(true);
  });

  test("the context threshold: past 70% of the window, the session starts fresh with a new briefing and no --resume", async () => {
    const t = setup({ script: { spawns: [{ turns: [{}, { inputTokens: 150_000 }] }, {}] } });
    await t.host.start(t.ws.id);
    await waitFor(() => t.host.row(t.ws.id).state === "live");
    const first = t.host.row(t.ws.id).sessionId!;
    await t.host.send(t.ws.id, "big");
    await waitFor(() => t.spawns().length === 2 && t.results.length === 3, 5000, "the fresh start's briefing");
    expect(t.spawns()[1]!.argv).not.toContain("--resume");
    const turns = t.userTurns();
    expect(turns).toHaveLength(3);
    expect(turns[1]).toBe("big");
    expect(turns[2]!.startsWith("STANDING INSTRUCTIONS")).toBe(true);
    await waitFor(() => t.host.row(t.ws.id).state === "live");
    expect(t.host.row(t.ws.id).sessionId).not.toBe(first);
    expect(t.host.row(t.ws.id).contextTokens).toBe(1000);
    // The window: 200k, or 1M for a [1m] model.
    expect(contextWindowFor(undefined)).toBe(200_000);
    expect(contextWindowFor("claude-opus-5-5")).toBe(200_000);
    expect(contextWindowFor("claude-opus-5-5[1m]")).toBe(1_000_000);
  });

  test("daily at 04:00 in the workstream's timezone: a running session starts fresh; an idle one only forgets its session id", async () => {
    let now = new Date("2026-11-30T01:00:00.000Z"); // 02:00 in Madrid
    const t = setup({ timezone: "Europe/Madrid", deps: { clock: () => now } });
    await t.host.start(t.ws.id);
    await waitFor(() => t.host.row(t.ws.id).state === "live");
    expect(t.host.row(t.ws.id).briefedAt).toBe("2026-11-30T01:00:00.000Z");
    now = new Date("2026-11-30T02:59:00.000Z"); // 03:59 in Madrid
    await t.host.tick();
    expect(t.spawns()).toHaveLength(1);

    now = new Date("2026-11-30T03:00:30.000Z"); // 04:00 in Madrid
    await t.host.tick();
    await waitFor(() => t.spawns().length === 2 && t.results.length === 2, 5000, "the fresh briefing");
    expect(t.spawns()[1]!.argv).not.toContain("--resume");
    expect(t.userTurns()[1]!.startsWith("STANDING INSTRUCTIONS")).toBe(true);
    expect(t.host.row(t.ws.id).briefedAt).toBe("2026-11-30T03:00:30.000Z");
    await t.host.tick();
    expect(t.spawns()).toHaveLength(2);

    // Idle, not running: the next 04:00 drops its session id and runs
    // nothing; its next input starts fresh, briefed.
    await t.host.stop(t.ws.id);
    t.store.update(t.ws.id, { state: "idle" });
    now = new Date("2026-12-01T03:05:00.000Z");
    await t.host.tick();
    expect(t.host.row(t.ws.id).sessionId).toBeUndefined();
    expect(t.spawns()).toHaveLength(2);
    await t.host.send(t.ws.id, "morning");
    await waitFor(() => t.results.length === 4, 5000, "the briefing and the morning turn");
    expect(t.spawns()[2]!.argv).not.toContain("--resume");
    expect(t.userTurns().slice(2)).toEqual([expect.stringContaining("STANDING INSTRUCTIONS"), "morning"]);
  });
});

describe("coordinator_sessions table", () => {
  test("rows round-trip, and an older table is healed with the missing columns", () => {
    const db = new Database(":memory:");
    db.run("CREATE TABLE coordinator_sessions (workstreamId TEXT PRIMARY KEY, state TEXT NOT NULL);");
    db.run("INSERT INTO coordinator_sessions (workstreamId, state) VALUES ('old', 'idle')");
    const store = new CoordinatorSessionStore(db);
    expect(store.get("old")).toEqual({ workstreamId: "old", state: "idle", spendTodayUsd: 0 });
    store.update("w", { state: "live", sessionId: "s1", contextTokens: 42, lastError: "x" });
    expect(store.update("w", { lastError: undefined })).toEqual({ workstreamId: "w", state: "live", spendTodayUsd: 0, sessionId: "s1", contextTokens: 42 });
    expect(store.list().map((r) => r.workstreamId)).toEqual(["old", "w"]);
  });
});

describe("WISSEL_COORDINATOR_SESSION_SCRIPT (e2e only)", () => {
  test("unset or empty: no overrides, the host runs as configured", () => {
    expect(scriptedSessionDeps({})).toBeUndefined();
    expect(scriptedSessionDeps({ WISSEL_COORDINATOR_SESSION_SCRIPT: "" })).toBeUndefined();
  });

  test("set: one claude-cli stand-in harness, a temp home, and the script handed to the stand-in", () => {
    const deps = scriptedSessionDeps({ WISSEL_COORDINATOR_SESSION_SCRIPT: "/x/script.json" })!;
    // Its config dir (session JSONL, trust) is the temp home, never ~/.claude.
    expect(deps.harnesses!.all()).toEqual([{ id: "e2e-coordinator-session", tool: "claude-cli", label: "Scripted coordinator session", enabled: true, env: { CLAUDE_CONFIG_DIR: SCRIPTED_SESSION_HOME } }]);
    expect(deps.homeDir).toBe(SCRIPTED_SESSION_HOME);
    expect(SCRIPTED_SESSION_HOME.startsWith(tmpdir())).toBe(true);
    expect(deps.extraEnv).toEqual({ FAKE_CLAUDE_SCRIPT: "/x/script.json" });
    // The e2e board runs without sign-in, on loopback.
    expect(deps.signIn!()).toBe(true);
    // Nothing else is overridden: the real spawn, trust check and command.
    expect(Object.keys(deps).sort()).toEqual(["extraEnv", "harnesses", "homeDir", "signIn", "tmux"]);
  });

  test("set: the tmux host runs on its own wissel-test-<random> server, never the live wissel socket, outside systemd", () => {
    const a = scriptedSessionDeps({ WISSEL_COORDINATOR_SESSION_SCRIPT: "/x/script.json" })!.tmux!;
    const b = scriptedSessionDeps({ WISSEL_COORDINATOR_SESSION_SCRIPT: "/x/script.json" })!.tmux!;
    expect(a.socket).toMatch(/^wissel-test-[0-9a-f]{8}$/);
    expect(a.socket).not.toBe(b.socket);
    expect(a.systemdScope).toBe(false);
    expect(Object.keys(a).sort()).toEqual(["socket", "systemdScope"]);
  });
});
