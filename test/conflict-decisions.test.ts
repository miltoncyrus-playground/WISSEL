import { describe, expect, test } from "bun:test";
import { CONFLICT_KEY_LABEL_PREFIX, conflictCapTask, conflictDecisionGate, conflictQuestionOpen, MAX_CONFLICT_DECISIONS } from "../src/services/conflict-decisions.ts";
import type { TaskCard } from "../src/core/types.ts";

// src/services/conflict-decisions.ts: when a resolve-conflict decision may
// start (after 2026-12-05's 590 decisions for one conflict).

const SUBJECT = "cbcacc21-5896-45c5-826e-a3dc9c12f98b";
let n = 0;
function decision(status: TaskCard["status"], key?: string, extra: Partial<TaskCard> = {}): TaskCard {
  n++;
  return {
    id: `d${n}`,
    title: `Decide resolve-conflict for ${SUBJECT.slice(0, 8)}`,
    body: "",
    labels: ["decision", "decision:resolve-conflict", `subject:${SUBJECT}`, ...(key ? [`${CONFLICT_KEY_LABEL_PREFIX}${key}`] : [])],
    status,
    ...extra,
  } as TaskCard;
}

describe("conflictDecisionGate", () => {
  test("the first give-up starts one", () => {
    expect(conflictDecisionGate([], SUBJECT, "d96be5a7@00a8462147e2", false)).toEqual({ start: true });
  });

  test("not while one is live", () => {
    expect(conflictDecisionGate([decision("running", "k1")], SUBJECT, "k2", false)).toEqual({ start: false, reason: "live" });
  });

  test("never twice for the same give-up, however long ago the first finished", () => {
    expect(conflictDecisionGate([decision("done", "k1")], SUBJECT, "k1", false)).toEqual({ start: false, reason: "decided" });
    expect(conflictDecisionGate([decision("failed", "k1")], SUBJECT, "k1", false)).toEqual({ start: false, reason: "decided" });
  });

  test("not while the owner is already asked about this card", () => {
    expect(conflictDecisionGate([decision("done", "k1")], SUBJECT, "k2", true)).toEqual({ start: false, reason: "owner-asked" });
  });

  test("a new give-up starts another, up to the cap; past it, none", () => {
    const keys = Array.from({ length: MAX_CONFLICT_DECISIONS }, (_, i) => `k${i}`);
    const done = keys.map((k) => decision("done", k));
    expect(conflictDecisionGate(done.slice(0, -1), SUBJECT, "new", false)).toEqual({ start: true });
    expect(conflictDecisionGate(done, SUBJECT, "new", false)).toEqual({ start: false, reason: "capped", count: MAX_CONFLICT_DECISIONS });
  });

  test("archived decisions and other cards' decisions don't count", () => {
    const archived = Array.from({ length: 10 }, (_, i) => decision("done", `k${i}`, { archivedAt: "2026-12-07T00:00:00Z" }));
    const other = { ...decision("done", "x"), labels: ["decision", "decision:resolve-conflict", "subject:someone-else"] } as TaskCard;
    expect(conflictDecisionGate([...archived, other], SUBJECT, "k1", false)).toEqual({ start: true });
  });
});

describe("conflictQuestionOpen", () => {
  const subject = { id: SUBJECT, title: "F5: macOS process support" };
  test("the gate's question for this card, or the cap's task, counts; another card's doesn't", () => {
    expect(conflictQuestionOpen([{ title: "Wissel asks the owner: decision (resolve-conflict)", blocks: [SUBJECT] }], subject)).toBe(true);
    expect(conflictQuestionOpen([{ title: "Wissel asks the owner: decision (resolve-conflict)", blocks: ["other"] }], subject)).toBe(false);
    expect(conflictQuestionOpen([{ title: "Wissel asks the owner: decision (triage-red)", blocks: [SUBJECT] }], subject)).toBe(false);
    expect(conflictQuestionOpen([{ title: conflictCapTask({ ...subject, pr: undefined }, 3).title, blocks: [] }], subject)).toBe(true);
    expect(conflictQuestionOpen([], subject)).toBe(false);
  });

  test("the cap's task says what happened and what to do", () => {
    const t = conflictCapTask({ id: SUBJECT, title: "F5: macOS", pr: { number: 96, url: "u", head: "h" } as TaskCard["pr"] }, 3);
    expect(t.title).toBe('Resolve the conflict on "F5: macOS" by hand');
    expect(t.why).toContain("PR #96");
    expect(t.why).toContain("3 resolve-conflict decisions");
    expect(t.steps.length).toBeGreaterThan(0);
  });
});
