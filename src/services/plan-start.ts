// Starting a plan-batch's cards in order (docs/SDD-coordinator.md §4.4).
//
// The decider names a card's prerequisites before any card exists, so a
// planned card's `waitsFor` may name a sibling by its key ("T1") as well
// as hold ordinary start conditions. The keys are checked when the
// decision is parsed (planOrder: every key is a sibling, no card waits for
// itself, no cycle) and turned into card-done conditions when the cards
// start (startPlan): each card starts after the cards it waits for, with
// their real ids.
//
// Before 2026-12-04 the keys went through as they were, card start
// refused them ("each waitsFor condition must be an object"), and the
// decision still finished as done: five of six planned cards of the
// Coordinator tmux workstream were dropped without a word.
import type { StartCondition } from "../core/types.ts";

/** A planned card's wait: a start condition, or a sibling's key. */
export type PlannedWait = StartCondition | string;

export interface PlanCard {
  key?: string;
  title: string;
  waitsFor?: PlannedWait[];
}

/** The cards in an order where each comes after the siblings it waits
 *  for (stable otherwise), or why the plan can't be ordered. */
export function planOrder<T extends PlanCard>(cards: T[]): { ok: true; order: T[] } | { ok: false; error: string } {
  const byKey = new Map<string, T>();
  for (const c of cards) {
    if (!c.key) continue;
    if (byKey.has(c.key)) return { ok: false, error: `two planned cards have the key ${c.key}` };
    byKey.set(c.key, c);
  }
  for (const c of cards) {
    for (const w of c.waitsFor ?? []) {
      if (typeof w !== "string") continue;
      if (!byKey.has(w)) return { ok: false, error: `"${c.title}" waits for ${w}, which is not a key of a card in this plan` };
      if (w === c.key) return { ok: false, error: `${w} waits for itself` };
    }
  }
  const order: T[] = [];
  const state = new Map<T, "visiting" | "done">();
  const visit = (c: T, path: string[]): string | undefined => {
    if (state.get(c) === "done") return undefined;
    if (state.get(c) === "visiting") return `the plan's waitsFor go round in a circle: ${[...path, c.key].join(" -> ")}`;
    state.set(c, "visiting");
    for (const w of c.waitsFor ?? []) {
      if (typeof w !== "string") continue;
      const err = visit(byKey.get(w)!, [...path, c.key ?? c.title]);
      if (err) return err;
    }
    state.set(c, "done");
    order.push(c);
    return undefined;
  };
  for (const c of cards) {
    const err = visit(c, []);
    if (err) return { ok: false, error: err };
  }
  return { ok: true, order };
}

export type StartOne = (card: PlanCard, waitsFor: StartCondition[] | undefined) => Promise<{ ok: true; id: string } | { ok: false; error: string }>;

export interface PlanStartLine {
  key?: string;
  title: string;
  ok: boolean;
  id?: string;
  error?: string;
}

/** Starts `cards` in planOrder, with each sibling key turned into a
 *  card-done condition on that sibling's new card. A card whose sibling
 *  didn't start doesn't start either, and says why. */
export async function startPlan(cards: PlanCard[], start: StartOne): Promise<PlanStartLine[]> {
  const ordered = planOrder(cards);
  if (!ordered.ok) return cards.map((c) => ({ ...(c.key ? { key: c.key } : {}), title: c.title, ok: false, error: ordered.error }));
  const ids = new Map<string, string>();
  const lines: PlanStartLine[] = [];
  for (const c of ordered.order) {
    const missing = (c.waitsFor ?? []).filter((w): w is string => typeof w === "string" && !ids.has(w));
    const head = { ...(c.key ? { key: c.key } : {}), title: c.title };
    if (missing.length) {
      lines.push({ ...head, ok: false, error: `not started: it waits for ${missing.join(", ")}, which did not start` });
      continue;
    }
    const waits = c.waitsFor?.map((w): StartCondition => (typeof w === "string" ? { kind: "card-done", cardId: ids.get(w)! } : w));
    const r = await start(c, waits && waits.length ? waits : undefined);
    if (r.ok) {
      if (c.key) ids.set(c.key, r.id);
      lines.push({ ...head, ok: true, id: r.id });
    } else {
      lines.push({ ...head, ok: false, error: r.error });
    }
  }
  return lines;
}
