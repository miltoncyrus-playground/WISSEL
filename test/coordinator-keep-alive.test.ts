import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Harness, Project } from "../src/core/types.ts";
import { SqliteBoard } from "../src/services/board.ts";
import { CoordinatorSessionHost, CoordinatorSessionStore, KEEP_ALIVE_BACKOFF_MS, SIGN_IN_REQUIRED, TICK_MS, type CoordinatorSessionDeps } from "../src/services/coordinator-session.ts";
import { DecisionStore } from "../src/services/decisions.ts";
import { OwnerTaskStore } from "../src/services/owner-tasks.ts";
import { WorkstreamStore } from "../src/services/workstreams.ts";

// docs/SDD-project-coordinator.md §4.2, §6, card P2: keep-alive on the
// session host's tick for a wanted workstream, its 1, 5, 30 minute backoff,
// the skips, and Stop. Driven on the stream host by the stand-in claude
// with a clock the test moves; no model is called and no tmux is started
// (the tmux host's crash hand-off is in coordinator-tmux.test.ts).

const STAND_IN = join(import.meta.dir, "fixtures", "claude-stream", "claude");
const MIN = 60_000;

const cleanups: (() => unknown)[] = [];
afterEach(async () => {
  for (const c of cleanups.splice(0).reverse()) await c();
});

async function waitFor(cond: () => boolean, ms = 5000, what = "condition"): Promise<void> {
  const end = Date.now() + ms;
  while (!cond()) {
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await Bun.sleep(10);
  }
}

function setup(script: unknown = {}, deps: Partial<CoordinatorSessionDeps> = {}) {
  const dir = mkdtempSync(join(tmpdir(), "wissel-keep-alive-"));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  const logPath = join(dir, "claude.log");
  writeFileSync(join(dir, "script.json"), JSON.stringify(script));
  const board = new SqliteBoard();
  const workstreams = new WorkstreamStore(board.db);
  const ownerTasks = new OwnerTaskStore(board.db, board);
  const store = new CoordinatorSessionStore(board.db);
  const created = workstreams.create({ name: "Checkout flow", projects: [], coordinator: { mode: "session" } });
  if (!created.ok) throw new Error(created.error);
  const ws = created.workstream;
  let now = Date.parse("2026-12-08T10:00:00.000Z");
  const world = {
    signIn: true,
    trusted: true,
    harnesses: [{ id: "h1", tool: "claude-cli", label: "Main", enabled: true, env: { CLAUDE_CONFIG_DIR: join(dir, "cfg") } }] as Harness[],
  };
  const host = new CoordinatorSessionHost({
    store,
    workstreams,
    projects: async () => [{ id: "p1", name: "Wissel", path: "/repo/wissel", source: "local", createdAt: "2026-11-01T00:00:00.000Z" } as Project],
    board,
    ownerTasks,
    decisions: new DecisionStore(board.db),
    harnesses: { all: () => world.harnesses },
    homeDir: dir,
    command: [process.execPath, STAND_IN],
    extraEnv: { FAKE_CLAUDE_LOG: logPath, FAKE_CLAUDE_SCRIPT: join(dir, "script.json") },
    isTrusted: async () => world.trusted,
    instructions: async () => "STANDING INSTRUCTIONS",
    signIn: () => world.signIn,
    // The hosts' own crash retry would fire at once: it must not, for a wanted session.
    backoffMs: [1, 1, 1],
    tickMs: 0,
    clock: () => new Date(now),
    log: () => {},
    ...deps,
  });
  cleanups.push(() => host.dispose());
  const spawns = () => (existsSync(logPath) ? readFileSync(logPath, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l) as { event: string }) : []).filter((e) => e.event === "spawn");
  return { dir, workstreams, ownerTasks, store, ws, host, world, spawns, advance: (ms: number) => (now += ms), now: () => now };
}

describe("keep-alive", () => {
  test("the tick runs every minute and waits 1, 5, then 30 minutes (repeating) after a crash", () => {
    expect(TICK_MS).toBe(MIN);
    expect(KEEP_ALIVE_BACKOFF_MS).toEqual([1 * MIN, 5 * MIN, 30 * MIN]);
  });

  test("a tick starts a wanted session, and leaves one that isn't wanted", async () => {
    const t = setup();
    await t.host.tick();
    expect(t.spawns()).toHaveLength(0);
    t.workstreams.setWanted(t.ws.id, true);
    await t.host.tick();
    await waitFor(() => t.host.row(t.ws.id).state === "live", 5000, "live");
    expect(t.spawns()).toHaveLength(1);
    // Up: the next tick starts nothing more.
    await t.host.tick();
    expect(t.spawns()).toHaveLength(1);
    expect(t.host.keepAliveOf(t.ws.id)).toEqual({ wanted: true, failures: 0 });
  });

  test("keep-alive restarts after a crash with backoff 1, 5, 30, 30 minutes; never failed; live resets it", async () => {
    const crash = { crashOnStart: true };
    const t = setup({ spawns: [crash, crash, crash, crash, {}] });
    t.workstreams.setWanted(t.ws.id, true);
    const crashed = async (n: number) => {
      await waitFor(() => t.host.keepAliveOf(t.ws.id).failures === n, 5000, `crash ${n}`);
      // The host's own retry (1 ms here) doesn't run for a wanted session.
      await Bun.sleep(50);
      expect(t.spawns()).toHaveLength(n);
      expect(t.host.row(t.ws.id)).toMatchObject({ state: "starting", lastError: expect.stringContaining("claude exited 3") });
    };
    await t.host.tick();
    await crashed(1);
    for (const [n, wait] of [[1, 1], [2, 5], [3, 30], [4, 30]] as const) {
      expect(t.host.keepAliveOf(t.ws.id).retryAt).toBe(new Date(t.now() + wait * MIN).toISOString());
      // Before the wait is over, ticks (and input) start nothing.
      t.advance(wait * MIN - 1000);
      await t.host.tick();
      expect(await t.host.send(t.ws.id, `queued ${n}`)).toEqual({ ok: true });
      await Bun.sleep(50);
      expect(t.spawns()).toHaveLength(n);
      t.advance(1000);
      await t.host.tick();
      if (n < 4) await crashed(n + 1);
    }
    await waitFor(() => t.host.row(t.ws.id).state === "live", 5000, "live");
    expect(t.spawns()).toHaveLength(5);
    expect(t.host.keepAliveOf(t.ws.id)).toEqual({ wanted: true, failures: 0 });
    expect(t.ownerTasks.list("open").map((x) => x.title)).not.toContain("The coordinator session for Checkout flow keeps crashing");
  });

  test("it skips refused starts, saying why, and starts once the refusal is gone", async () => {
    const t = setup();
    t.workstreams.setWanted(t.ws.id, true);

    t.world.signIn = false;
    await t.host.tick();
    expect(t.host.keepAliveOf(t.ws.id).skipped).toEqual({ reason: "sign-in", text: SIGN_IN_REQUIRED });
    expect(t.host.row(t.ws.id).lastError).toBe(SIGN_IN_REQUIRED);
    t.world.signIn = true;

    t.world.harnesses = [];
    await t.host.tick();
    expect(t.host.keepAliveOf(t.ws.id).skipped?.reason).toBe("harness");
    t.world.harnesses = [{ id: "h1", tool: "claude-cli", label: "Main", enabled: true, env: { CLAUDE_CONFIG_DIR: join(t.dir, "cfg") } }];

    t.world.trusted = false;
    await t.host.tick();
    await t.host.tick();
    expect(t.host.keepAliveOf(t.ws.id).skipped).toMatchObject({ reason: "untrusted", text: expect.stringContaining("doesn't trust") });
    // The trust owner task once, not once a tick.
    expect(t.ownerTasks.list("open").filter((x) => x.title === "Trust the coordinator workspace for Checkout flow")).toHaveLength(1);
    t.world.trusted = true;

    t.workstreams.update(t.ws.id, { coordinator: { mode: "cards" } });
    await t.host.tick();
    expect(t.host.keepAliveOf(t.ws.id).skipped?.reason).toBe("cards");
    t.workstreams.update(t.ws.id, { coordinator: { mode: "session" } });

    expect(t.spawns()).toHaveLength(0);
    await t.host.tick();
    await waitFor(() => t.host.row(t.ws.id).state === "live", 5000, "live");
    expect(t.host.keepAliveOf(t.ws.id).skipped).toBeUndefined();
    expect(t.spawns()).toHaveLength(1);
  });

  test("it skips a session paused at the cap; the next UTC day it is back", async () => {
    const t = setup();
    t.workstreams.setWanted(t.ws.id, true);
    t.store.update(t.ws.id, { state: "stopped", spendTodayUsd: 5, spendDay: "2026-12-08", capDay: "2026-12-08" });
    await t.host.tick();
    expect(t.host.keepAliveOf(t.ws.id).skipped).toMatchObject({ reason: "cap", text: expect.stringContaining("paused until tomorrow") });
    t.advance(6 * 60 * MIN);
    await t.host.tick();
    expect(t.spawns()).toHaveLength(0);
    expect(await t.host.send(t.ws.id, "over the cap")).toMatchObject({ ok: false });
    // After UTC midnight the day's spend is 0 again: the row is back
    // (idle, which on the stream host resumes on its next input and costs
    // nothing meanwhile), and keep-alive no longer skips it.
    t.advance(10 * 60 * MIN);
    await t.host.tick();
    expect(t.host.keepAliveOf(t.ws.id).skipped).toBeUndefined();
    expect(t.host.row(t.ws.id)).toMatchObject({ state: "idle", spendTodayUsd: 0 });
    expect(await t.host.send(t.ws.id, "a new day")).toEqual({ ok: true });
    await waitFor(() => t.spawns().length === 1, 5000, "the start");
  });

  test("a failed start backs off like a crash", async () => {
    const t = setup({}, { credentials: () => ({ ok: false, error: "no tokens" }) });
    t.workstreams.setWanted(t.ws.id, true);
    expect(await t.host.keepUp(t.ws.id)).toMatchObject({ ok: false, error: expect.stringContaining("no tokens") });
    expect(t.host.keepAliveOf(t.ws.id)).toMatchObject({ failures: 1, retryAt: new Date(t.now() + MIN).toISOString() });
    expect(await t.host.keepUp(t.ws.id)).toEqual({ ok: true });
    expect(t.host.keepAliveOf(t.ws.id).failures).toBe(1);
  });

  test("Stop clears wanted, so nothing restarts it; a crash then is the host's own", async () => {
    const t = setup();
    t.workstreams.setWanted(t.ws.id, true);
    await t.host.tick();
    await waitFor(() => t.host.row(t.ws.id).state === "live", 5000, "live");
    // What POST /projects/:id/coordinator/stop does.
    t.workstreams.setWanted(t.ws.id, false);
    await t.host.stop(t.ws.id);
    for (let i = 0; i < 3; i++) {
      t.advance(60 * MIN);
      await t.host.tick();
    }
    expect(t.spawns()).toHaveLength(1);
    expect(t.host.row(t.ws.id).state).toBe("stopped");
    expect(t.host.keepAliveOf(t.ws.id)).toEqual({ wanted: false, failures: 0 });
    expect(await t.host.keepUp(t.ws.id)).toMatchObject({ ok: false });
  });
});
