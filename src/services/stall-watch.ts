// The stall watch (docs/SDD-first-users.md §3.5, item 3).
//
// Runs on the PR watcher's clock. A card that has sat in `review`,
// `pending-review`, `ready` (waiting to start) or `inbox`, not held, for
// longer than the `stallAfterMinutes` setting (WISSEL_STALL_AFTER,
// default 2h) with no new board event, result or PR change gets one
// Needs-you line (kind "stalled"). The line names the wait it is stuck on:
// an unmet start condition, a PR check that is red or pending, no
// reviewer, a merge conflict, or no harness free, in the words
// describeCondition, armBlockedBy and the orchestrator's harness wait use.
// It clears when the card moves or anything about it changes.
//
// It never acts on a card: it only makes sure someone is told.
import type { NeedsYou, StartCondition, TaskCard } from "../core/types.ts";
import { describeCondition } from "./start-conditions.ts";
import { cardHref } from "./feed.ts";
import { RaisedLines } from "./needs-you.ts";

export const DEFAULT_STALL_AFTER_MINUTES = 120;
/** Thirty days: anything longer is as good as off. */
export const MAX_STALL_AFTER_MINUTES = 30 * 24 * 60;

const UNIT_MINUTES: Record<string, number> = { m: 1, min: 1, h: 60, d: 24 * 60 };

/** WISSEL_STALL_AFTER's text in minutes: "2h", "90m", "1d", or a bare
 *  number of minutes; "0" turns the watch off. Empty or unreadable text,
 *  or more than MAX_STALL_AFTER_MINUTES, keeps the default. */
export function parseStallAfter(text: string): number {
  const m = /^(\d+(?:\.\d+)?)\s*(m|min|h|d)?$/i.exec(text.trim());
  if (!m) return DEFAULT_STALL_AFTER_MINUTES;
  const minutes = Number(m[1]) * UNIT_MINUTES[(m[2] ?? "m").toLowerCase()]!;
  return Number.isInteger(minutes) && minutes >= 0 && minutes <= MAX_STALL_AFTER_MINUTES ? minutes : DEFAULT_STALL_AFTER_MINUTES;
}

/** The stall threshold from the environment, in minutes. */
export function stallAfterMinutes(env: Record<string, string | undefined> = process.env): number {
  return parseStallAfter(env.WISSEL_STALL_AFTER ?? "");
}

/** The statuses a card can sit in waiting on something else. */
const WATCHED: ReadonlySet<TaskCard["status"]> = new Set(["review", "pending-review", "ready", "inbox"]);
const CONFLICT_TITLE = /^Resolve merge conflict: (\S+)$/;
const OPEN: ReadonlySet<TaskCard["status"]> = new Set(["inbox", "ready", "running", "dispatched"]);

export type StallWaitKind = "start-condition" | "pr-check" | "no-reviewer" | "conflict" | "no-harness" | "no-change";

export interface StallWait {
  kind: StallWaitKind;
  /** What it waits on, in the board's own words. */
  words: string;
}

/** Held on purpose: a `held` start condition, or a start time still ahead. */
export function isHeld(card: Pick<TaskCard, "waitsFor" | "notBefore">, now: number): boolean {
  if (card.waitsFor?.some((c) => c.kind === "held")) return true;
  const at = card.notBefore ? Date.parse(card.notBefore) : Number.NaN;
  return !Number.isNaN(at) && at > now;
}

export interface StallContext {
  all: TaskCard[];
  byId: Map<string, TaskCard>;
  /** The first start condition that doesn't hold (StartConditionChecker). */
  unmetCondition?(card: TaskCard, byId: Map<string, TaskCard>): Promise<StartCondition | undefined>;
  /** Why the orchestrator holds the card for want of a harness, if it does. */
  harnessWait?(cardId: string): string | undefined;
}

function id8(id: string): string {
  return id.slice(0, 8);
}

/** What a stalled card is waiting on, first match wins: a conflict, a PR
 *  check, an unmet start condition, no harness free, no reviewer. */
export async function stallWait(card: TaskCard, ctx: StallContext): Promise<StallWait> {
  const watch = card.pr?.watch;
  if (watch?.mergeable === "dirty") return { kind: "conflict", words: `a merge conflict: PR #${card.pr!.number} is dirty` };
  const integrator = ctx.all.find((c) => CONFLICT_TITLE.exec(c.title)?.[1] === card.id && c.labels.includes("conflict") && !c.archivedAt && c.status !== "review" && c.status !== "done" && c.status !== "failed");
  if (integrator) return { kind: "conflict", words: `a merge conflict: the conflict integrator card ${id8(integrator.id)} is ${integrator.status}` };
  if (watch && watch.lifecycle !== "merged" && watch.lifecycle !== "closed" && (watch.checks.state === "failing" || watch.checks.state === "pending")) {
    const failing = watch.checks.failing.length ? ` (${watch.checks.failing.join(", ")})` : "";
    return { kind: "pr-check", words: `PR #${card.pr!.number}: checks are ${watch.checks.state}${watch.checks.state === "failing" ? failing : ""}` };
  }
  if ((card.status === "inbox" || card.status === "ready") && card.waitsFor?.length && ctx.unmetCondition) {
    const unmet = await ctx.unmetCondition(card, ctx.byId);
    if (unmet) return { kind: "start-condition", words: `waiting for ${describeCondition(unmet)}` };
  }
  const harness = ctx.harnessWait?.(card.id);
  if (harness) return { kind: "no-harness", words: `no harness free: ${harness}` };
  if (card.status === "pending-review") {
    const reviewers = ctx.all.filter((c) => c.parentTaskId === card.id && !c.archivedAt && !c.supersededBy && (c.routedTo === "reviewer" || c.labels.includes("review")) && OPEN.has(c.status));
    for (const r of reviewers) {
      const why = ctx.harnessWait?.(r.id);
      if (why) return { kind: "no-harness", words: `no harness free for its reviewer ${id8(r.id)}: ${why}` };
    }
    if (reviewers.length === 0) return { kind: "no-reviewer", words: "no reviewer: no reviewer card is open for it" };
    return { kind: "no-reviewer", words: `no reviewer yet: its reviewer card ${id8(reviewers[0]!.id)} is ${reviewers[0]!.status}` };
  }
  if (card.status === "review") return { kind: "no-reviewer", words: "no reviewer: nobody has checked or merged it" };
  return { kind: "no-change", words: `nothing has changed in ${card.status}` };
}

function duration(ms: number): string {
  const minutes = Math.floor(ms / 60_000);
  if (minutes < 120) return `${minutes}m`;
  const hours = Math.floor(minutes / 60);
  return hours < 48 ? `${hours}h` : `${Math.floor(hours / 24)}d`;
}

/** The Needs-you line for a stalled card. */
export function stallLine(card: Pick<TaskCard, "id" | "status">, wait: StallWait, stalledMs: number): NeedsYou {
  const time = duration(stalledMs);
  return {
    kind: "stalled",
    lane: "human",
    value: `stalled:${wait.kind}`,
    line: `Stalled ${time} in ${card.status}: ${wait.words}`,
    why: `Nothing about this card has changed for ${time}: no move, no result and no PR change. It is stuck on ${wait.words}. Wissel will not act on it by itself.`,
    checklist: ["Open the card and check what it waits on", "Clear the wait, or hold, move or close the card"],
    action: { label: "Open", href: cardHref(card.id), method: "GET" },
  };
}

export interface StallWatchDeps {
  /** Every card on the board. */
  cards(): Promise<TaskCard[]>;
  /** The threshold in minutes, read on each tick; 0 turns the watch off. */
  stallAfterMinutes(): number;
  now?(): number;
  unmetCondition?: StallContext["unmetCondition"];
  harnessWait?: StallContext["harnessWait"];
  /** Anything else about the card that counts as activity, such as its
   *  latest result or gate record; a change resets its clock. */
  activity?(card: TaskCard): Promise<string | undefined>;
  /** Where the lines go (NeedsYouOptions.raised reads them). */
  raised?: RaisedLines;
  log?: (line: string) => void;
}

/** What a card looks like to the watch: its status and what its PR
 *  watch saw, without the time of the look. */
function fingerprint(card: TaskCard, extra: string | undefined): string {
  const w = card.pr?.watch;
  const pr = card.pr ? { n: card.pr.number, head: card.pr.head, w: w ? { l: w.lifecycle, c: w.checks, m: w.mergeable, a: w.armed } : null } : null;
  return JSON.stringify({ s: card.status, pr, extra: extra ?? null });
}

export class StallWatch {
  private readonly seen = new Map<string, { fingerprint: string; since: number }>();
  private running = false;
  readonly raised: RaisedLines;

  constructor(private readonly deps: StallWatchDeps) {
    this.raised = deps.raised ?? new RaisedLines();
  }

  private now(): number {
    return (this.deps.now ?? Date.now)();
  }

  /** Something happened to the card (a board event): its clock restarts
   *  and its line, if any, clears. */
  touch(cardId: string): void {
    this.seen.delete(cardId);
    this.raised.clear(cardId);
  }

  lineFor(cardId: string): NeedsYou | undefined {
    return this.raised.get(cardId);
  }

  /** One look. Returns the ids of the cards with a stall line now. */
  async tick(): Promise<string[]> {
    if (this.running) return this.raised.ids();
    this.running = true;
    try {
      return await this.look();
    } finally {
      this.running = false;
    }
  }

  private async look(): Promise<string[]> {
    const log = this.deps.log ?? console.log;
    const after = this.deps.stallAfterMinutes() * 60_000;
    const now = this.now();
    const all = await this.deps.cards();
    const byId = new Map(all.map((c) => [c.id, c]));
    const watched = new Set<string>();
    for (const card of all) {
      if (!WATCHED.has(card.status) || card.archivedAt || card.supersededBy || isHeld(card, now)) continue;
      watched.add(card.id);
      const fp = fingerprint(card, await this.deps.activity?.(card));
      const entry = this.seen.get(card.id);
      if (!entry || entry.fingerprint !== fp) {
        this.seen.set(card.id, { fingerprint: fp, since: now });
        this.raised.clear(card.id);
        continue;
      }
      if (after <= 0 || now - entry.since < after) continue;
      const wait = await stallWait(card, { all, byId, unmetCondition: this.deps.unmetCondition, harnessWait: this.deps.harnessWait });
      const line = stallLine(card, wait, now - entry.since);
      const before = this.raised.get(card.id);
      this.raised.set(card.id, line);
      if (before?.value !== line.value) log(`stall watch: ${card.title} (${id8(card.id)}): stalled in ${card.status}: ${wait.words}`);
    }
    for (const id of [...this.seen.keys()]) if (!watched.has(id)) this.seen.delete(id);
    for (const id of this.raised.ids()) if (!watched.has(id) || after <= 0) this.raised.clear(id);
    return this.raised.ids();
  }
}
