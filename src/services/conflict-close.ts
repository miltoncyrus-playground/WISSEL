// The conflict card closes itself once its work has landed
// (docs/SDD-first-users.md §3.5, item 1).
//
// A conflict integrator card ("Resolve merge conflict: <id>", label
// `conflict`) resolves its source card's conflict in the source card's
// own worktree, and finishes in `review`. Its resolution lands with the
// source card (the merge path commits it there). Before this, nothing
// closed the integrator card afterwards: it sat in review with an empty
// worktree of its own until someone noticed.
//
// The PR watcher's tick and ConflictResume.tick both run this look. A
// conflict card in `review` whose source card is done and landed
// (cardLanded), or was superseded by a card that is, is closed to `done`.
// Its own worktree is removed when it holds no commits of its own, and
// the reason is logged. A conflict card that does hold work of its own
// is left alone, with a Needs-you line saying so.
import { existsSync } from "node:fs";
import type { CommandRunner } from "../executors/claude-cli.ts";
import type { NeedsYou, TaskCard } from "../core/types.ts";
import type { Board } from "./board.ts";
import { resolveLiveTip } from "../core/orchestrator.ts";
import { cardLanded } from "./start-conditions.ts";
import { cardHref } from "./feed.ts";
import { RaisedLines } from "./needs-you.ts";
import { removeTaskWorktree, worktreeHasChanges } from "./worktree.ts";

const CONFLICT_LABEL = "conflict";
const CONFLICT_TITLE = /^Resolve merge conflict: (\S+)$/;

/** The source card id a conflict integrator card was spawned for, from
 *  its title (orchestrator.ts conflictIntegratorTitle), or undefined for
 *  any other card. */
export function conflictSourceId(card: Pick<TaskCard, "title" | "labels">): string | undefined {
  if (!card.labels.includes(CONFLICT_LABEL)) return undefined;
  return CONFLICT_TITLE.exec(card.title)?.[1];
}

/** The card whose landing carried the source's work: the source itself
 *  when it is done and landed, else the live card that superseded it, when
 *  that one is. undefined while neither has landed. */
export function landedFor(source: TaskCard, byId: Map<string, TaskCard>): TaskCard | undefined {
  if (cardLanded(source)) return source;
  if (!source.supersededBy) return undefined;
  const tip = resolveLiveTip(source, byId);
  return tip && tip.id !== source.id && cardLanded(tip) ? tip : undefined;
}

/** Why the conflict card can close, in words for the log. */
export function landedReason(source: TaskCard, landed: TaskCard): string {
  const via = landed.pr ? `PR #${landed.pr.number}` : `"${landed.title}" (${landed.id.slice(0, 8)})`;
  return landed.id === source.id ? `its resolution landed with ${via}` : `its source card was replaced by ${landed.id.slice(0, 8)}, and its resolution landed with ${via}`;
}

export interface ConflictCloseDeps {
  board: Board;
  runner: CommandRunner;
  /** Where a conflict card with work of its own gets its Needs-you line. */
  raised?: RaisedLines;
  log?: (line: string) => void;
}

export interface ConflictCloseOutcome {
  taskId: string;
  outcome: "closed" | "left";
  reason: string;
}

export class ConflictClose {
  private running = false;
  /** Cards already logged as left alone, so the log says it once. */
  private readonly leftLogged = new Set<string>();
  readonly raised: RaisedLines;

  constructor(private readonly deps: ConflictCloseDeps) {
    this.raised = deps.raised ?? new RaisedLines();
  }

  /** One look over the board. Returns what it closed or left alone. */
  async tick(): Promise<ConflictCloseOutcome[]> {
    if (this.running) return [];
    this.running = true;
    try {
      return await this.look();
    } finally {
      this.running = false;
    }
  }

  private async look(): Promise<ConflictCloseOutcome[]> {
    const { board, runner } = this.deps;
    const log = this.deps.log ?? console.log;
    const all = await board.list();
    const byId = new Map(all.map((c) => [c.id, c]));
    const out: ConflictCloseOutcome[] = [];
    const seen = new Set<string>();
    for (const card of all) {
      const sourceId = conflictSourceId(card);
      if (!sourceId || card.status !== "review" || card.archivedAt || card.supersededBy) continue;
      const source = byId.get(sourceId);
      const landed = source ? landedFor(source, byId) : undefined;
      if (!source || !landed) continue;
      seen.add(card.id);
      const reason = landedReason(source, landed);
      const worktree = (await board.getResult(card.id))?.worktree;
      let changed: boolean | undefined = false;
      if (worktree && existsSync(worktree.path)) changed = await worktreeHasChanges(runner, worktree.path, card.mergeTarget, worktree.base);
      if (changed !== false) {
        this.raised.set(card.id, ownWorkLine(card, reason, changed));
        if (!this.leftLogged.has(card.id)) {
          this.leftLogged.add(card.id);
          log(`conflict close: ${card.title}: left in review: ${reason}, but its worktree ${changed ? "holds commits or changes of its own" : "can't be read"}`);
        }
        out.push({ taskId: card.id, outcome: "left", reason });
        continue;
      }
      // Another look (the other tick) may have closed it meanwhile.
      if ((await board.get(card.id))?.status !== "review") continue;
      if (worktree && existsSync(worktree.path) && card.repo) await removeTaskWorktree(card.repo, worktree, runner).catch(() => undefined);
      await board.move(card.id, "done");
      this.raised.clear(card.id);
      this.leftLogged.delete(card.id);
      log(`conflict close: ${card.title}: closed to done: ${reason}${worktree ? "; its empty worktree was removed" : ""}`);
      out.push({ taskId: card.id, outcome: "closed", reason });
    }
    // A line clears once its card is no longer a landed conflict card in
    // review (closed by hand, discarded, archived).
    for (const id of this.raised.ids()) {
      if (seen.has(id)) continue;
      this.raised.clear(id);
      this.leftLogged.delete(id);
    }
    return out;
  }
}

function ownWorkLine(card: TaskCard, reason: string, changed: boolean | undefined): NeedsYou {
  const what = changed ? "holds commits or changes of its own" : "can't be read, so Wissel can't tell whether it holds work of its own";
  return {
    kind: "conflict-landed",
    lane: "human",
    value: changed ? "conflict-landed:own-work" : "conflict-landed:unknown",
    line: changed ? "Its conflict is resolved and landed, but it has work of its own" : "Its conflict is resolved and landed; its worktree can't be read",
    why: `This conflict card would close itself: ${reason}. But its worktree ${what}, and closing it would throw that away. Nothing happens until you decide.`,
    checklist: ["Open the card and look at its worktree's diff", "Merge it if the work is wanted, or Discard it", "Or close the card if the work is already in"],
    action: { label: "Open", href: cardHref(card.id), method: "GET" },
  };
}
