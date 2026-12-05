import { describe, expect, test } from "bun:test";
import { StallWatch, parseStallAfter, stallAfterMinutes, stallWait, DEFAULT_STALL_AFTER_MINUTES } from "../src/services/stall-watch.ts";
import { needsYouFor, deriveNeedsYou } from "../src/services/needs-you.ts";
import { describeCondition } from "../src/services/start-conditions.ts";
import type { PrWatch, StartCondition, TaskCard } from "../src/core/types.ts";

// The stall watch (docs/SDD-first-users.md §3.5, item 3).

const HOUR = 3_600_000;
const T0 = Date.parse("2026-12-05T08:00:00.000Z");

function card(id: string, over: Partial<TaskCard> = {}): TaskCard {
  return { id, title: `Card ${id}`, body: "", labels: [], repo: "/repo", status: "inbox", ...over };
}

function watch(over: Partial<PrWatch> = {}): PrWatch {
  return {
    lifecycle: "landed",
    checks: { state: "passing", headSha: "a".repeat(40), failing: [] },
    mergeable: "clean",
    armed: false,
    draft: false,
    base: "main",
    armBlockedBy: null,
    observedAt: "2026-12-05T08:00:00.000Z",
    ...over,
  };
}

/** A watch over `cards` with a clock the test moves. */
function rig(cards: TaskCard[], extra: { harness?: Record<string, string>; unmet?: StartCondition; minutes?: number } = {}) {
  let now = T0;
  const logs: string[] = [];
  const w = new StallWatch({
    cards: async () => cards,
    stallAfterMinutes: () => extra.minutes ?? 120,
    now: () => now,
    unmetCondition: async () => extra.unmet,
    harnessWait: (id) => extra.harness?.[id],
    log: (l) => logs.push(l),
  });
  return { w, logs, advance: (ms: number) => (now += ms) };
}

/** Seen once, then past the threshold. */
async function stalled(cards: TaskCard[], extra: Parameters<typeof rig>[1] = {}) {
  const r = rig(cards, extra);
  await r.w.tick();
  r.advance(2 * HOUR + 60_000);
  await r.w.tick();
  return r;
}

describe("WISSEL_STALL_AFTER", () => {
  test("reads 2h, 90m, 1d and bare minutes; 0 is off; bad text keeps the 2h default", () => {
    expect(stallAfterMinutes({})).toBe(DEFAULT_STALL_AFTER_MINUTES);
    expect(DEFAULT_STALL_AFTER_MINUTES).toBe(120);
    expect(stallAfterMinutes({ WISSEL_STALL_AFTER: "2h" })).toBe(120);
    expect(parseStallAfter("90m")).toBe(90);
    expect(parseStallAfter("1d")).toBe(1440);
    expect(parseStallAfter("1.5h")).toBe(90);
    expect(parseStallAfter("45")).toBe(45);
    expect(parseStallAfter("0")).toBe(0);
    for (const bad of ["", "soon", "-1", "2w", "0.5", "99d"]) expect(parseStallAfter(bad)).toBe(120);
  });
});

describe("stall watch", () => {
  test("no line before the threshold, one after it", async () => {
    const c = card("c1");
    const r = rig([c]);
    await r.w.tick();
    r.advance(HOUR);
    expect(await r.w.tick()).toEqual([]);
    r.advance(HOUR + 60_000);
    expect(await r.w.tick()).toEqual(["c1"]);
    expect(r.w.lineFor("c1")).toMatchObject({ kind: "stalled", lane: "human", value: "stalled:no-change" });
    expect(r.w.lineFor("c1")!.line).toBe("Stalled 2h in inbox: nothing has changed in inbox");
  });

  test("each wait reason, in the board's own words", async () => {
    const cond: StartCondition = { kind: "pr-merged", repo: "o/r", number: 7 };
    const waiting = card("w1", { status: "ready", waitsFor: [cond] });
    const red = card("p1", { status: "review", pr: { number: 12, url: "u", head: "h", watch: watch({ checks: { state: "failing", headSha: "h", failing: ["ci", "lint"] } }) } });
    const pending = card("p2", { status: "review", pr: { number: 13, url: "u", head: "h", watch: watch({ checks: { state: "pending", headSha: "h", failing: [] } }) } });
    const dirty = card("d1", { status: "review", pr: { number: 14, url: "u", head: "h", watch: watch({ mergeable: "dirty" }) } });
    const conflicted = card("d2", { status: "review" });
    const integrator = card("i1", { title: "Resolve merge conflict: d2", labels: ["conflict"], status: "running" });
    const noReviewer = card("r1", { status: "pending-review" });
    const noHarness = card("h1", { status: "ready" });
    const cards = [waiting, red, pending, dirty, conflicted, integrator, noReviewer, noHarness];
    const r = await stalled(cards, { unmet: cond, harness: { h1: "every enabled claude-cli harness at capacity" } });
    const line = (id: string) => r.w.lineFor(id);
    expect(line("w1")).toMatchObject({ value: "stalled:start-condition", line: `Stalled 2h in ready: waiting for ${describeCondition(cond)}` });
    expect(line("p1")!.value).toBe("stalled:pr-check");
    expect(line("p1")!.line).toContain("PR #12: checks are failing (ci, lint)");
    expect(line("p2")!.line).toContain("PR #13: checks are pending");
    expect(line("d1")).toMatchObject({ value: "stalled:conflict" });
    expect(line("d1")!.line).toContain("a merge conflict: PR #14 is dirty");
    expect(line("d2")!.line).toContain("a merge conflict: the conflict integrator card i1 is running");
    expect(line("r1")).toMatchObject({ value: "stalled:no-reviewer" });
    expect(line("r1")!.line).toContain("no reviewer");
    expect(line("h1")).toMatchObject({ value: "stalled:no-harness", line: "Stalled 2h in ready: no harness free: every enabled claude-cli harness at capacity" });
    // A running card is not watched.
    expect(line("i1")).toBeUndefined();
    // Never acts: the cards are as they were.
    expect(cards.map((c) => c.status)).toEqual(["ready", "review", "review", "review", "review", "running", "pending-review", "ready"]);
  });

  test("a pending-review card whose reviewer waits for a harness says so", async () => {
    const impl = card("x1", { status: "pending-review" });
    const reviewer = card("rv", { status: "ready", parentTaskId: "x1", routedTo: "reviewer" });
    const wait = await stallWait(impl, { all: [impl, reviewer], byId: new Map(), harnessWait: (id) => (id === "rv" ? "no enabled claude-cli harness" : undefined) });
    expect(wait).toEqual({ kind: "no-harness", words: "no harness free for its reviewer rv: no enabled claude-cli harness" });
  });

  test("held cards are skipped: a held condition, or a start time still ahead", async () => {
    const held = card("k1", { status: "ready", waitsFor: [{ kind: "held" }] });
    const later = card("k2", { notBefore: new Date(T0 + 10 * HOUR).toISOString() });
    const r = await stalled([held, later]);
    expect(r.w.lineFor("k1")).toBeUndefined();
    expect(r.w.lineFor("k2")).toBeUndefined();
  });

  test("the line clears on a move, and on any other event", async () => {
    const c = card("m1");
    const cards = [c];
    const r = await stalled(cards);
    expect(r.w.lineFor("m1")).toBeDefined();
    c.status = "ready";
    expect(await r.w.tick()).toEqual([]);
    expect(r.w.lineFor("m1")).toBeUndefined();
    // Stalls again in its new place, and a board event clears it.
    r.advance(3 * HOUR);
    await r.w.tick();
    expect(r.w.lineFor("m1")!.line).toContain("in ready");
    r.w.touch("m1");
    expect(r.w.lineFor("m1")).toBeUndefined();
    expect(await r.w.tick()).toEqual([]);
    // A PR change resets it too.
    r.advance(3 * HOUR);
    await r.w.tick();
    expect(r.w.lineFor("m1")).toBeDefined();
    c.pr = { number: 3, url: "u", head: "h", watch: watch() };
    expect(await r.w.tick()).toEqual([]);
    // Leaving the watched statuses clears it for good.
    r.advance(3 * HOUR);
    await r.w.tick();
    c.status = "running";
    expect(await r.w.tick()).toEqual([]);
  });

  test("one line per card, logged once, however many looks", async () => {
    const r = await stalled([card("o1"), card("o2", { status: "review" })]);
    r.advance(HOUR);
    await r.w.tick();
    r.advance(HOUR);
    expect((await r.w.tick()).sort()).toEqual(["o1", "o2"]);
    expect(r.logs.filter((l) => l.includes("(o1)")).length).toBe(1);
    expect(r.logs.filter((l) => l.includes("(o2)")).length).toBe(1);
  });

  test("0 turns it off", async () => {
    const r = await stalled([card("z1")], { minutes: 0 });
    expect(r.w.lineFor("z1")).toBeUndefined();
  });

  test("Needs you shows the line where nothing else asks a human, and not over a line that does", async () => {
    const quiet = card("q1");
    const noResult = card("q2", { status: "review" });
    const cards = [quiet, noResult];
    const r = await stalled(cards);
    const board = { getResult: async () => undefined, getLineage: async () => [] };
    const ny = await needsYouFor(board, cards, { raised: (id) => r.w.lineFor(id) });
    expect(ny.get("q1")).toMatchObject({ kind: "stalled" });
    // A review card with no worktree already asks a human ("Result nobody has checked").
    const derived = deriveNeedsYou(noResult, { byId: new Map(), hasWorktree: () => false });
    expect(ny.get("q2")).toEqual(derived!);
  });
});
