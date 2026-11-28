import { afterEach, describe, expect, test } from "bun:test";
import { createApp } from "../src/api/server.ts";
import { HarnessPool } from "../src/core/harness-pool.ts";
import { setLiveFlags } from "../src/core/live-flags.ts";
import { autoMergeAllowed, autoMergeSwitchOn, Orchestrator, reviewGuardOn, sweepRules, type SweepSettings } from "../src/core/orchestrator.ts";
import { parallelHintOn } from "../src/core/prompt.ts";
import { Registry } from "../src/core/registry.ts";
import { Router } from "../src/core/router.ts";
import type { AgentDef, Executor, TaskCard } from "../src/core/types.ts";
import type { CommandRunner } from "../src/executors/claude-cli.ts";
import { ReadOnlyExecutor } from "../src/executors/readonly.ts";
import { SqliteBoard } from "../src/services/board.ts";
import { InstanceSettings } from "../src/services/instance-settings.ts";

// docs/SDD-settings-tab.md §4.3 and §7, build plan item 3: the running-work
// switches are read when they are needed, not once at start. Turning the
// orchestrator on makes the next sweep route with no restart; turning it
// off stops new routing and lets running cards finish.

const OFF: SweepSettings = { orchestrator: false, executeWriteTier: false, autoChain: false, maxConcurrentTasks: null, sweepSpendCeilingUsd: null };

function recorder(seen: string[], gate?: Promise<void>): Executor {
  return {
    id: "fake-readonly",
    harnessTool: "claude-cli",
    canHandle: (agent: AgentDef) => agent.tier === "readonly",
    run: async (task, agent) => {
      seen.push(task.id);
      await gate;
      return { taskId: task.id, agentId: agent.id, ok: true, summary: "ok" };
    },
  };
}

async function setup(executors: Executor[], settings: () => SweepSettings) {
  const board = new SqliteBoard();
  const registry = await Registry.load();
  const orchestrator = new Orchestrator(board, registry, new Router(registry), executors, undefined, { settings });
  return { board, orchestrator };
}

async function waitFor(check: () => Promise<boolean>, ms = 3000): Promise<void> {
  const until = Date.now() + ms;
  while (Date.now() < until) {
    if (await check()) return;
    await new Promise((r) => setTimeout(r, 10));
  }
  throw new Error("timed out waiting");
}

describe("sweepRules", () => {
  test("off routes nothing; auto-chain alone is chain-only and runs the write tier; with the orchestrator it is not chain-only", () => {
    expect(sweepRules(OFF)).toEqual({ routes: false, chainOnly: false, executeWriteTier: false, maxConcurrentTasks: undefined, spendCeilingUsd: undefined });
    expect(sweepRules({ ...OFF, autoChain: true })).toMatchObject({ routes: true, chainOnly: true, executeWriteTier: true });
    expect(sweepRules({ ...OFF, orchestrator: true, autoChain: true })).toMatchObject({ routes: true, chainOnly: false, executeWriteTier: false });
    expect(sweepRules({ ...OFF, orchestrator: true, executeWriteTier: true, maxConcurrentTasks: 2, sweepSpendCeilingUsd: 5 })).toEqual({
      routes: true,
      chainOnly: false,
      executeWriteTier: true,
      maxConcurrentTasks: 2,
      spendCeilingUsd: 5,
    });
  });
});

describe("the orchestrator reads its settings getter on each sweep", () => {
  test("off routes nothing; turned on, the next sweep routes, with no new orchestrator", async () => {
    let s = { ...OFF };
    const seen: string[] = [];
    const { board, orchestrator } = await setup([recorder(seen)], () => s);
    const card = await board.create({ title: "raw", body: "", labels: ["intake"], repo: "r" });

    await orchestrator.sweep();
    expect(seen).toEqual([]);
    expect((await board.get(card.id))?.routedTo).toBeUndefined();

    s = { ...s, orchestrator: true };
    await orchestrator.sweep();
    expect(seen).toEqual([card.id]);
    expect((await board.get(card.id))?.status).toBe("done");
  });

  test("turned off mid-sweep: the running card finishes, a new card is not routed", async () => {
    let s = { ...OFF, orchestrator: true };
    let release!: () => void;
    const gate = new Promise<void>((r) => {
      release = r;
    });
    const seen: string[] = [];
    const { board, orchestrator } = await setup([recorder(seen, gate)], () => s);
    const running = await board.create({ title: "running", body: "", labels: ["intake"], repo: "r" });

    const sweep = orchestrator.sweep();
    await waitFor(async () => seen.length === 1);
    s = { ...s, orchestrator: false };
    release();
    await sweep;
    expect((await board.get(running.id))?.status).toBe("done");

    const fresh = await board.create({ title: "fresh", body: "", labels: ["intake"], repo: "r" });
    await orchestrator.sweep();
    expect(seen).toEqual([running.id]);
    expect((await board.get(fresh.id))?.routedTo).toBeUndefined();
  });

  test("maxConcurrentTasks is read per sweep", async () => {
    let s: SweepSettings = { ...OFF, orchestrator: true, maxConcurrentTasks: 1 };
    let release!: () => void;
    const gate = new Promise<void>((r) => {
      release = r;
    });
    const seen: string[] = [];
    const { board, orchestrator } = await setup([recorder(seen, gate)], () => s);
    await board.create({ title: "a", body: "", labels: ["intake"], repo: "r" });
    await board.create({ title: "b", body: "", labels: ["intake"], repo: "r" });

    const first = orchestrator.sweep();
    await waitFor(async () => seen.length === 1);
    s = { ...s, maxConcurrentTasks: null };
    const second = orchestrator.sweep();
    await waitFor(async () => seen.length === 2);
    release();
    await Promise.all([first, second]);
    expect(seen.length).toBe(2);
  });

  test("executeWriteTier is read per run: off hands a write-tier card off, on runs it here", async () => {
    let s: SweepSettings = { ...OFF, orchestrator: true };
    const ran: string[] = [];
    const writer: Executor = {
      id: "fake-write",
      harnessTool: "claude-cli",
      canHandle: (agent) => agent.tier === "write",
      run: async (task, agent) => {
        ran.push(task.id);
        return { taskId: task.id, agentId: agent.id, ok: false, summary: "stop here" };
      },
    };
    const { board, orchestrator } = await setup([writer], () => s);
    const handed = await board.create({ title: "handed off", body: "", labels: ["code"], repo: "r" });
    await orchestrator.sweep();
    expect((await board.get(handed.id))?.status).toBe("dispatched");
    expect(ran).toEqual([]);

    s = { ...s, executeWriteTier: true };
    const here = await board.create({ title: "run here", body: "", labels: ["code"], repo: "r" });
    await orchestrator.sweep();
    expect(ran).toEqual([here.id]);
  });
});

describe("createApp: the loop follows the orchestrator setting with no restart", () => {
  test("turning orchestrator on routes a waiting card; turning it off stops routing new ones", async () => {
    const board = new SqliteBoard();
    const settings = new InstanceSettings(board.db, {});
    createApp(board, await Registry.load(), undefined, { harnesses: HarnessPool.from([]), instanceSettings: settings });
    // A write-tier card: with executeWriteTier off it is routed and handed
    // off (`dispatched`), so nothing real runs.
    const waiting = await board.create({ title: "waiting", body: "", labels: ["code"], repo: "r" });
    await new Promise((r) => setTimeout(r, 50));
    expect((await board.get(waiting.id))?.routedTo).toBeUndefined();

    expect(settings.set("orchestrator", true, "test").ok).toBe(true);
    await waitFor(async () => (await board.get(waiting.id))?.status === "dispatched");
    expect((await board.get(waiting.id))?.routedTo).toBe("implementer");

    // Still on: a new card routes from its own board event.
    const next = await board.create({ title: "next", body: "", labels: ["code"], repo: "r" });
    await waitFor(async () => (await board.get(next.id))?.status === "dispatched");

    expect(settings.set("orchestrator", false, "test").ok).toBe(true);
    const after = await board.create({ title: "after", body: "", labels: ["code"], repo: "r" });
    await new Promise((r) => setTimeout(r, 50));
    const t = (await board.get(after.id)) as TaskCard;
    expect(t.status).toBe("inbox");
    expect(t.routedTo).toBeUndefined();
  });

  test("an option given to createApp fixes the value: the setting does not override it", async () => {
    const board = new SqliteBoard();
    const settings = new InstanceSettings(board.db, {});
    createApp(board, await Registry.load(), undefined, { harnesses: HarnessPool.from([]), instanceSettings: settings, orchestratorEnabled: false });
    settings.set("orchestrator", true, "test");
    const card = await board.create({ title: "fixed off", body: "", labels: ["code"], repo: "r" });
    await new Promise((r) => setTimeout(r, 50));
    expect((await board.get(card.id))?.routedTo).toBeUndefined();
  });

  test("WISSEL_ORCHESTRATOR set at start still wins: the setting is locked and the loop runs", async () => {
    const board = new SqliteBoard();
    const settings = new InstanceSettings(board.db, { WISSEL_ORCHESTRATOR: "1" });
    expect(settings.set("orchestrator", false, "test").ok).toBe(false);
    createApp(board, await Registry.load(), undefined, { harnesses: HarnessPool.from([]), instanceSettings: settings });
    const card = await board.create({ title: "env on", body: "", labels: ["code"], repo: "r" });
    await waitFor(async () => (await board.get(card.id))?.status === "dispatched");
  });
});

describe("the flag helpers read the live settings when no env is passed", () => {
  let clear: (() => void) | undefined;
  afterEach(() => {
    clear?.();
    clear = undefined;
  });

  test("reviewGuard, autoMerge and parallelHint follow the registered getter, read each call", () => {
    const board = new SqliteBoard();
    const settings = new InstanceSettings(board.db, {});
    clear = setLiveFlags((key) => settings.get(key));
    const trusted = { autoMerge: true, trustLevel: "high" as const };

    expect(reviewGuardOn()).toBe(false);
    expect(autoMergeSwitchOn()).toBe(true);
    expect(autoMergeAllowed(trusted)).toBe(true);
    expect(parallelHintOn()).toBe(false);

    settings.set("reviewGuard", true, "test");
    settings.set("autoMerge", false, "test");
    settings.set("parallelHint", true, "test");
    expect(reviewGuardOn()).toBe(true);
    expect(autoMergeSwitchOn()).toBe(false);
    expect(autoMergeAllowed(trusted)).toBe(false);
    expect(parallelHintOn()).toBe(true);
  });

  test("an env passed in is read alone, as the tests' env-shaped signature asks", () => {
    clear = setLiveFlags((key) => (key === "autoMerge" ? false : true));
    expect(reviewGuardOn({})).toBe(false);
    expect(autoMergeSwitchOn({})).toBe(true);
    expect(parallelHintOn({})).toBe(false);
    expect(reviewGuardOn({ WISSEL_REVIEW_GUARD: "1" })).toBe(true);
  });

  test("with no getter registered they read process.env, as before", () => {
    const before = process.env.WISSEL_REVIEW_GUARD;
    process.env.WISSEL_REVIEW_GUARD = "1";
    try {
      expect(reviewGuardOn()).toBe(true);
    } finally {
      if (before === undefined) delete process.env.WISSEL_REVIEW_GUARD;
      else process.env.WISSEL_REVIEW_GUARD = before;
    }
  });
});

test("remoteControl as a function is read on each run", async () => {
  let on = false;
  const inputFormats: boolean[] = [];
  const runner: CommandRunner = async (cmd) => {
    inputFormats.push(cmd.includes("--input-format"));
    return { stdout: JSON.stringify({ type: "result", subtype: "success", is_error: false, result: "ok" }), stderr: "", exitCode: 0 };
  };
  const exec = new ReadOnlyExecutor({ runner, remoteControl: () => on });
  const registry = await Registry.load();
  const agent = registry.all().find((a) => a.tier === "readonly")!;
  const task = { id: "t1", title: "t", body: "", labels: [], repo: "r", status: "inbox" } as unknown as TaskCard;
  await exec.run(task, agent);
  on = true;
  await exec.run(task, agent);
  expect(inputFormats).toEqual([false, true]);
});
