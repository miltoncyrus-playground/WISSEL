// Resume an auto-merge once its conflict integrator has finished.
//
// An approved card whose agent may auto-merge (autoMergeAllowed) lands
// through the merge path straight away (resumeAfterApproval). When that
// merge conflicts, the conflict is left in the card's worktree, a
// conflict integrator card resolves it there, and the card waits in
// `review`. The merge path commits the resolution only on the next merge
// (worktree.ts finishResolvedMerge), and for a card with no PR yet
// nothing ran that next merge: merge-forward only looks at delivered
// PRs. So the card sat in `review` until someone pressed Merge.
//
// This sweep runs that next merge: for each card in `review` with no PR,
// whose agent may auto-merge, and whose conflict integrator for the
// worktree's current conflict (MERGE_HEAD) has finished, it merges again
// through the Merge button's own path (board-actions.ts mergeTask). It
// tries each conflict once per process: a merge that still fails leaves
// what mergeTask did (pushback, a new integrator, an escalation, or the
// card in review with the reason) and is not retried for the same HEAD.
import type { Board } from "./board.ts";
import type { Registry } from "../core/registry.ts";
import type { TaskCard } from "../core/types.ts";
import type { MergeContext } from "./worktree.ts";
import { autoMergeAllowed, conflictIntegratorCards, conflictIntegratorState } from "../core/orchestrator.ts";
import { mergeTask } from "./board-actions.ts";
import { MERGE_FORWARD_LABEL } from "./merge-forward.ts";
import { ConflictClose } from "./conflict-close.ts";

export interface ConflictResumeDeps {
  board: Board;
  registry: Registry;
  merge: MergeContext;
  log?: (line: string) => void;
  /** Closes conflict cards whose work has landed (conflict-close.ts), at
   *  the end of each tick. Shared with the PR watcher in the server; made
   *  from `board` and `merge` when not given. */
  conflictClose?: ConflictClose;
}

/** What one card's look came to: "merged" when it landed (or was
 *  delivered as a PR), "failed" with mergeTask's reason otherwise. */
export interface ConflictResumeOutcome {
  taskId: string;
  outcome: "merged" | "failed";
  message: string;
}

/** The worktree's MERGE_HEAD, or undefined when no merge is in progress
 *  there (or git can't say). */
async function mergeHead(merge: MergeContext, worktreePath: string): Promise<string | undefined> {
  const r = await merge.runner(["git", "rev-parse", "-q", "--verify", "MERGE_HEAD"], { cwd: worktreePath }).catch(() => undefined);
  return r && r.exitCode === 0 ? r.stdout.trim() || undefined : undefined;
}

export class ConflictResume {
  private running = false;
  /** taskId@head already merged again by this process. */
  private readonly tried = new Set<string>();
  private readonly close: ConflictClose;

  constructor(private readonly deps: ConflictResumeDeps) {
    this.close = deps.conflictClose ?? new ConflictClose({ board: deps.board, runner: deps.merge.runner, ...(deps.log ? { log: deps.log } : {}) });
  }

  /** A card this sweep may merge again: waiting in review with no PR,
   *  not itself a follow-up card, its agent allowed to auto-merge. */
  private candidate(card: TaskCard): boolean {
    if (card.status !== "review" || card.pr || card.archivedAt || card.supersededBy || !card.repo) return false;
    if (card.labels.includes("conflict") || card.labels.includes(MERGE_FORWARD_LABEL)) return false;
    const agent = card.routedTo ? this.deps.registry.get(card.routedTo) : undefined;
    return autoMergeAllowed(agent);
  }

  /** One pass over the board. Returns what it merged or tried. */
  async tick(): Promise<ConflictResumeOutcome[]> {
    if (this.running) return [];
    this.running = true;
    const out: ConflictResumeOutcome[] = [];
    try {
      const { board, registry, merge } = this.deps;
      const log = this.deps.log ?? console.log;
      for (const card of (await board.list()).filter((c) => this.candidate(c))) {
        if ((await conflictIntegratorCards(board, card)).length === 0) continue;
        const worktree = (await board.getResult(card.id))?.worktree;
        if (!worktree) continue;
        const head = await mergeHead(merge, worktree.path);
        // No merge in progress: the integrator committed the resolution
        // itself, or the conflict is gone. The latest integrator card
        // having finished is then enough. With one in progress, the
        // integrator for that HEAD must have finished.
        const state = await conflictIntegratorState(board, card, head);
        if (!state.finished) continue;
        const key = `${card.id}@${head ?? state.cardId ?? ""}`;
        if (this.tried.has(key)) continue;
        this.tried.add(key);
        const res = await mergeTask(board, card.id, merge, registry);
        if (res.ok) {
          log(`conflict resume: ${card.title}: merged after its conflict integrator finished`);
          out.push({ taskId: card.id, outcome: "merged", message: res.value.message });
        } else {
          log(`conflict resume: ${card.title}: ${res.error}`);
          out.push({ taskId: card.id, outcome: "failed", message: res.error });
        }
      }
      // A card merged just now may have landed a conflict card's work.
      await this.close.tick().catch((e) => log(`conflict close: ${(e as Error).message}`));
    } finally {
      this.running = false;
    }
    return out;
  }
}
