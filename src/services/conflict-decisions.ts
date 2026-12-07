// When a merge-forward's conflict integrator gives up, a resolve-conflict
// decision decides what happens next (docs/SDD-coordinator.md §4.4). This
// says whether one may start.
//
// 2026-12-05 to 12-06: F5's integrator failed on the usage limit, and the
// only guard was "no decision live right now". Each decision finished in
// about a minute, its answer became an owner question, and the next PR
// watch tick started another: 590 decisions (about $135) for one
// one-line conflict. Now:
// - one decision per give-up (its key: the integrator card and the PR
//   head), ever;
// - none while an owner question from an earlier one is still open;
// - at most MAX_CONFLICT_DECISIONS per card; past that, the owner is
//   asked once to resolve it by hand.
import type { TaskCard } from "../core/types.ts";

export const MAX_CONFLICT_DECISIONS = 3;
/** On a resolve-conflict decision card: which give-up it is about. */
export const CONFLICT_KEY_LABEL_PREFIX = "conflict:";

export type ConflictDecisionGate =
  | { start: true }
  | { start: false; reason: "live" | "decided" | "owner-asked" }
  | { start: false; reason: "capped"; count: number };

/** `cards`: the board's cards. `ownerAsked`: an open owner task already
 *  asks about a resolve-conflict for this card (see
 *  conflictQuestionOpen). */
export function conflictDecisionGate(cards: readonly TaskCard[], subjectId: string, key: string, ownerAsked: boolean): ConflictDecisionGate {
  const decisions = cards.filter((t) => t.labels.includes("decision:resolve-conflict") && t.labels.includes(`subject:${subjectId}`) && !t.archivedAt);
  if (decisions.some((t) => t.status !== "done" && t.status !== "failed")) return { start: false, reason: "live" };
  if (decisions.some((t) => t.labels.includes(`${CONFLICT_KEY_LABEL_PREFIX}${key}`))) return { start: false, reason: "decided" };
  if (ownerAsked) return { start: false, reason: "owner-asked" };
  if (decisions.length >= MAX_CONFLICT_DECISIONS) return { start: false, reason: "capped", count: decisions.length };
  return { start: true };
}

/** Whether one of the open owner tasks asks about a resolve-conflict
 *  for `subjectId`: the gate's question names the decision kind in its
 *  title and lists the subject in `blocks`; the cap's task names the
 *  card in its title. */
export function conflictQuestionOpen(openOwnerTasks: readonly { title: string; blocks: string[] }[], subject: Pick<TaskCard, "id" | "title">): boolean {
  const capTitle = conflictCapTask({ ...subject, pr: undefined }, 0).title;
  return openOwnerTasks.some((t) => (t.title.includes("(resolve-conflict)") && t.blocks.includes(subject.id)) || t.title === capTitle);
}

/** The owner task raised once a card reaches the cap. */
export function conflictCapTask(card: Pick<TaskCard, "id" | "title" | "pr">, count: number): { title: string; why: string; steps: string[] } {
  return {
    title: `Resolve the conflict on "${card.title}" by hand`,
    why: `Main conflicts with${card.pr ? ` PR #${card.pr.number} of` : ""} card ${card.id.slice(0, 8)}, and ${count} resolve-conflict decisions didn't settle it. Wissel starts no more decisions for it, so nothing more is spent on it until someone resolves it.`,
    steps: [
      `Resolve the conflict in the card's worktree and \`git commit --no-edit\`, or merge main into its branch yourself`,
      "Then merge the card again (or let the PR watcher pick it up)",
    ],
  };
}
