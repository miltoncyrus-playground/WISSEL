// What a gated action would do, in plain words, for the owner task the
// gate raises when it asks (docs/SDD-coordinator.md §4.2, §4.3). Before
// this the task showed the action's JSON without its payload, so a
// triage decision asking the owner didn't say what it proposed
// (2026-11-28, the Settings tab run).
import type { DecisionOutput } from "./decisions.ts";

interface ActionLike {
  kind: string;
  decisionKind?: string;
  message?: string;
  payload?: Record<string, unknown>;
}

const cut = (s: string, n = 600) => (s.length > n ? `${s.slice(0, n)}…` : s);

/** Lines describing what Wissel would do. */
export function describeProposal(a: ActionLike): string[] {
  if (a.kind === "decision") {
    const out = a.payload?.output as DecisionOutput | undefined;
    const subject = typeof a.payload?.subjectId === "string" ? ` for card ${(a.payload.subjectId as string).slice(0, 8)}` : "";
    if (!out) return [`A ${a.decisionKind ?? "decision"}${subject}.`];
    if (out.kind === "plan-batch") return [`Start ${out.cards.length} card(s):`, ...out.cards.map((c) => `- ${c.key ? `${c.key}: ` : ""}${c.title}`)];
    if (out.kind === "decide-default") return [`Take the default: ${cut(out.text)}`, `Alternative: ${cut(out.alternative)}`, `Why: ${cut(out.lean)}`];
    if (out.kind === "triage-red") return [`Triage${subject}: ${out.verdict}.`, `Why: ${cut(out.reason, 1500)}`];
    if (out.kind === "resolve-conflict") return out.verdict === "card" ? [`Resolve the conflict${subject} in a fix round: ${cut(out.resolution, 1500)}`] : [`Ask${subject}: ${cut(out.question)}`, `Why: ${cut(out.reason)}`];
    return [`Answer ${out.answers.length} comment(s) on the channel and start ${out.followUps.length} follow-up card(s)${out.followUps.length ? `: ${out.followUps.map((f) => f.title).join("; ")}` : ""}.`];
  }
  const p = a.payload ?? {};
  if (a.kind === "card.start") {
    const card = (p.card ?? {}) as { title?: string; key?: string };
    return [`Start a card: ${card.key ? `${card.key} ` : ""}${card.title ?? "(untitled)"}.`];
  }
  if (a.kind === "channel.post" || a.kind === "chat.post") {
    const m = (p.message ?? {}) as { kind?: string; text?: string };
    return [`Post a ${m.kind ?? a.message ?? "message"} to the ${a.kind === "chat.post" ? "chat" : "channel"}: ${cut(String(m.text ?? p.text ?? ""))}`];
  }
  if (a.kind === "pr.merge-forward") return [`Merge main forward into the PR of card ${String(p.taskId ?? "").slice(0, 8)}.`];
  return [`${a.kind}${a.message ? ` (${a.message})` : ""}.`];
}
