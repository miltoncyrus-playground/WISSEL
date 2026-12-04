import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createApp } from "../src/api/server.ts";
import { HarnessPool } from "../src/core/harness-pool.ts";
import { Registry } from "../src/core/registry.ts";
import { SqliteBoard } from "../src/services/board.ts";
import { parseDecision } from "../src/services/decisions.ts";
import { planOrder, startPlan, type PlanCard } from "../src/services/plan-start.ts";
import { cardLanded, StartConditionChecker } from "../src/services/start-conditions.ts";
import type { StartCondition, TaskCard } from "../src/core/types.ts";

// A planned card names the siblings it waits for by key. Before
// 2026-12-04 those keys reached card start as they were, were refused, and
// the decision still read "done": five of six planned cards were dropped.

const block = (o: unknown) => "```decision\n" + JSON.stringify(o) + "\n```";

describe("planOrder", () => {
  test("each card comes after the siblings it waits for, stable otherwise", () => {
    const cards: PlanCard[] = [
      { key: "T1", title: "a" },
      { key: "T3", title: "c", waitsFor: ["T2"] },
      { key: "T2", title: "b", waitsFor: ["T1"] },
      { key: "T4", title: "d", waitsFor: ["T1"] },
    ];
    const r = planOrder(cards);
    expect(r.ok && r.order.map((c) => c.key)).toEqual(["T1", "T2", "T3", "T4"]);
  });

  test("an unknown key, a card waiting for itself, a circle and a repeated key are refused", () => {
    expect(planOrder([{ key: "T1", title: "a", waitsFor: ["T9"] }])).toEqual({ ok: false, error: '"a" waits for T9, which is not a key of a card in this plan' });
    expect(planOrder([{ key: "T1", title: "a", waitsFor: ["T1"] }])).toEqual({ ok: false, error: "T1 waits for itself" });
    const circle = planOrder([{ key: "T1", title: "a", waitsFor: ["T2"] }, { key: "T2", title: "b", waitsFor: ["T1"] }]);
    expect(circle.ok).toBe(false);
    expect(!circle.ok && circle.error).toContain("circle");
    expect(planOrder([{ key: "T1", title: "a" }, { key: "T1", title: "b" }]).ok).toBe(false);
  });

  test("ordinary start conditions pass through untouched", () => {
    const held: StartCondition = { kind: "held" };
    const r = planOrder([{ key: "T1", title: "a", waitsFor: [held] }]);
    expect(r.ok).toBe(true);
  });
});

describe("startPlan", () => {
  test("keys become card-done on the sibling's new id", async () => {
    const seen: Array<[string | undefined, StartCondition[] | undefined]> = [];
    let n = 0;
    const lines = await startPlan([{ key: "T2", title: "b", waitsFor: ["T1", { kind: "held" }] }, { key: "T1", title: "a" }], async (c, waits) => {
      seen.push([c.key, waits]);
      return { ok: true, id: `id-${++n}` };
    });
    expect(seen).toEqual([
      ["T1", undefined],
      ["T2", [{ kind: "card-done", cardId: "id-1" }, { kind: "held" }]],
    ]);
    expect(lines.map((l) => [l.key, l.ok, l.id])).toEqual([
      ["T1", true, "id-1"],
      ["T2", true, "id-2"],
    ]);
  });

  test("a card whose sibling didn't start doesn't start, and says why", async () => {
    const started: string[] = [];
    const lines = await startPlan([{ key: "T1", title: "a" }, { key: "T2", title: "b", waitsFor: ["T1"] }, { key: "T3", title: "c" }], async (c) => {
      if (c.key === "T1") return { ok: false, error: "refused" };
      started.push(c.key!);
      return { ok: true, id: c.key! };
    });
    expect(started).toEqual(["T3"]);
    expect(lines.map((l) => [l.key, l.ok, l.error ?? null])).toEqual([
      ["T1", false, "refused"],
      ["T2", false, "not started: it waits for T1, which did not start"],
      ["T3", true, null],
    ]);
  });
});

describe("parseDecision", () => {
  test("waitsFor may name a sibling's key; a key outside the plan or a circle is off-schema", () => {
    expect(parseDecision(block({ kind: "plan-batch", cards: [{ key: "T1", title: "a", body: "x" }, { key: "T2", title: "b", body: "y", waitsFor: ["T1"] }] }))).toMatchObject({ cards: [{ key: "T1" }, { key: "T2", waitsFor: ["T1"] }] });
    expect(parseDecision(block({ kind: "plan-batch", cards: [{ key: "T2", title: "b", body: "y", waitsFor: ["T1"] }] }))).toBeNull();
    expect(parseDecision(block({ kind: "plan-batch", cards: [{ key: "T1", title: "a", body: "x", waitsFor: ["T2"] }, { key: "T2", title: "b", body: "y", waitsFor: ["T1"] }] }))).toBeNull();
    expect(parseDecision(block({ kind: "plan-batch", cards: [{ key: "T1", title: "a", body: "x", waitsFor: [7] }] }))).toBeNull();
  });
});

describe("card-done on a card delivered as a PR", () => {
  const pr = (lifecycle?: string) => ({ number: 9, url: "https://github.com/o/r/pull/9", head: "a".repeat(40), ...(lifecycle ? { watch: { lifecycle } } : {}) }) as unknown as TaskCard["pr"];

  test("holds once the card is done and, if it has a PR, that PR is merged", () => {
    expect(cardLanded({ status: "done" })).toBe(true);
    expect(cardLanded({ status: "review" })).toBe(false);
    expect(cardLanded({ status: "done", pr: pr() })).toBe(false);
    expect(cardLanded({ status: "done", pr: pr("landed") })).toBe(false);
    expect(cardLanded({ status: "done", pr: pr("merged") })).toBe(true);
    expect(cardLanded(undefined)).toBe(false);
  });

  test("the checker waits for the merge", async () => {
    const checker = new StartConditionChecker({ runner: async () => ({ exitCode: 1, stdout: "", stderr: "" }) });
    const open = { id: "c1", status: "done", pr: pr("landed") } as unknown as TaskCard;
    const cond: StartCondition[] = [{ kind: "card-done", cardId: "c1" }];
    expect(await checker.firstUnmet(cond, new Map([["c1", open]]), (t) => t)).toEqual(cond[0]);
    const merged = { ...open, pr: pr("merged") } as TaskCard;
    expect(await checker.firstUnmet(cond, new Map([["c1", merged]]), (t) => t)).toBeUndefined();
  });
});

describe("through the server", () => {
  let dir: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "wissel-plan-start-"));
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  async function setup() {
    const board = new SqliteBoard();
    const app = createApp(board, await Registry.load(), undefined, { harnesses: HarnessPool.from([]) });
    const call = async (method: string, path: string, body?: unknown) => {
      const r = await app(new Request(`http://x${path}`, { method, headers: { "content-type": "application/json" }, ...(body ? { body: JSON.stringify(body) } : {}) }));
      const text = await r.text();
      return { status: r.status, body: (text ? JSON.parse(text) : null) as Record<string, unknown> };
    };
    const repo = join(dir, "shop");
    mkdirSync(repo);
    Bun.spawnSync(["git", "init", "-q"], { cwd: repo });
    const projectId = (await call("POST", "/projects/local", { path: repo })).body.id as string;
    const ws = (await call("POST", "/workstreams", { name: "Checkout", projects: [{ projectId, role: "decide", decider: "Dana", decideAlone: ["plan-batch"] }] })).body.id as string;
    const plan = async (cards: object[]) => {
      const card = (await call("POST", `/workstreams/${ws}/decisions/start`, { kind: "plan-batch", projectId, context: "Plan it." })).body as unknown as TaskCard;
      await call("POST", `/tasks/${card.id}/result`, { agentId: "decider", ok: true, summary: "planned", decision: { kind: "plan-batch", cards } });
    };
    const made = async () => (await board.list()).filter((t) => t.workstreamId === ws && !t.labels.includes("decision"));
    return { call, plan, made };
  }

  test("every planned card starts, each waiting for its siblings by id", async () => {
    const { plan, made } = await setup();
    await plan([
      { key: "T1", title: "Host", body: "a" },
      { key: "T2", title: "Hooks", body: "b", waitsFor: ["T1"] },
      { key: "T3", title: "Input", body: "c", waitsFor: ["T2"] },
    ]);
    const cards = await made();
    const id = (k: string) => cards.find((c) => c.key === k)!.id;
    expect(cards.map((c) => c.key).sort()).toEqual(["T1", "T2", "T3"]);
    expect(cards.find((c) => c.key === "T1")!.waitsFor ?? []).toEqual([]);
    expect(cards.find((c) => c.key === "T2")!.waitsFor).toEqual([{ kind: "card-done", cardId: id("T1") }]);
    expect(cards.find((c) => c.key === "T3")!.waitsFor).toEqual([{ kind: "card-done", cardId: id("T2") }]);
  });

  test("a plan that starts only in part raises an owner task naming what's missing", async () => {
    const { call, plan, made } = await setup();
    await plan([
      { key: "T1", title: "Host", body: "a", files: ["../outside"] },
      { key: "T2", title: "Hooks", body: "b", waitsFor: ["T1"] },
      { key: "T3", title: "Docs", body: "c" },
    ]);
    expect((await made()).map((c) => c.key)).toEqual(["T3"]);
    const asks = (await call("GET", "/owner-tasks?status=open")).body as unknown as Array<{ title: string; why: string }>;
    const ask = asks.find((t) => t.title.startsWith("Plan started in part"));
    expect(ask?.title).toBe("Plan started in part: 2 of 3 card(s) in Checkout");
    expect(ask?.why).toContain("T1: files:");
    expect(ask?.why).toContain("T2: not started: it waits for T1, which did not start");
  });
});
