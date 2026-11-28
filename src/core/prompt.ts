import { liveFlag } from "./live-flags.ts";
import type { AgentDef, TaskCard } from "./types.ts";
import { renderVerificationContract, type Verification } from "./verification.ts";

/**
 * Shared framing for every headless `claude -p`/`codex exec` call,
 * read-only or write. `memory`, when given, is the current contents of
 * the global memory/lessons.md file (see src/services/memory.ts) — the
 * caller (runClaude/runCodex) reads that file itself and passes its
 * content through here; this function stays pure and file-I/O-free.
 * Omitted or empty means no section is added at all — the common case
 * before anything has ever been curated (docs/SDD-memory-curator.md §9),
 * and also the default case now that injection is gated off by default
 * behind `WISSEL_MEMORY_INJECTION` (see
 * docs/SDD-memory-injection-toggle.md §3.2): the caller only ever passes
 * a non-empty `memory` through when that flag is on. No per-agent
 * filtering: every agent that does get memory gets the same content,
 * verbatim (see SDD §7's non-goals).
 */
export interface BuildAgentPromptOptions {
  /** True when the caller is about to run this under `--permission-mode
   *  plan` (ReadOnlyExecutor). Appends an explicit note countering a
   *  real, reproduced failure mode: under `--permission-mode plan` in a
   *  headless `claude -p` session, the model periodically believes it
   *  must call `ExitPlanMode` to submit its plan for approval — a tool
   *  that exists only in the interactive TUI and isn't wired up here.
   *  When that happens the model writes a plan file under a local
   *  "plans" directory and ends its turn without ever producing the
   *  required output-contract block, which parseReviewVerdict/
   *  parseSubtaskPlan then correctly (but expensively — this is a real
   *  paid run) fails closed on. Confirmed live 2026-09-24/25: same
   *  signature on the same reviewer task, twice, under two different
   *  harnesses (claude-work then claude) — not harness-specific,
   *  intermittent under plan mode generally. This note is the fix: tell
   *  the model directly that no such tool or approval step exists here. */
  planMode?: boolean;
  /** This run's own pending-approval MCP grants — the tools
   *  splitGrantsByTrust (src/executors/mcp-config.ts) excluded from
   *  --allowedTools because their trust tier is `approval-required`.
   *  When non-empty, appends an instruction naming exactly these
   *  server/tool pairs and the ```mcp-approval-request``` fenced-block
   *  convention for describing (never executing) the one blocked call
   *  the agent would make, if any — see parse-mcp-approval-request.ts
   *  and docs/SDD-mcp-orchestration.md §3.5. Undefined or empty (every
   *  agent with zero approval-required grants — today, every agent,
   *  since no real mcp-servers.yaml entry exists yet) means zero prompt
   *  change, byte-identical to before this option existed. */
  pendingMcpApprovalTools?: { server: string; tool: string }[];
  /** The project's own verification setting (`Project.verification`,
   *  docs/SDD-project-settings.md §7), looked up by WriteExecutor/
   *  CodexWriteExecutor from `task.repo`. When set, the
   *  `{{verification.run}}` and `{{verification.commands}}` tokens in
   *  agent.verificationContract render its `commands` instead of the
   *  Bun defaults (renderVerificationContract, src/core/verification.ts).
   *  Undefined (every project with no settings, and every readonly run)
   *  renders the defaults: byte-identical to before the tokens existed.
   *  A contract without tokens is unaffected either way. */
  verification?: Pick<Verification, "commands">;
  /** Appends the parallel-work hint (PARALLEL_HINT). Set by the claude-cli
   *  executor from `WISSEL_PARALLEL_HINT` (parallelHintOn): only that
   *  harness has the Agent tool and parallel tool calls the hint talks
   *  about. Undefined or false is zero prompt change. docs/SDD-parallel-hint.md. */
  parallelHint?: boolean;
}

/** Whether `WISSEL_PARALLEL_HINT` asks for the hint: off unless `1`/`true`/`on`.
 *  With no `env`, the live `parallelHint` setting (src/core/live-flags.ts)
 *  when the board registered one, else process.env. */
export function parallelHintOn(env?: Record<string, string | undefined>): boolean {
  if (!env) {
    const live = liveFlag("parallelHint");
    if (live !== undefined) return live;
  }
  return ["1", "true", "on"].includes(((env ?? process.env).WISSEL_PARALLEL_HINT ?? "").trim().toLowerCase());
}

/** Measured on 58 runs: 53 to 78 `Read` calls and up to 40 `Bash` calls,
 *  one per turn, and almost no fan-out. The hint asks for fewer turns, not
 *  less checking. */
export const PARALLEL_HINT =
  "Work in as few turns as you can. When several reads, greps or checks do not depend on each other, " +
  "issue them together in one turn instead of one per turn, and read the files a step needs in one batch. " +
  "For read-only investigation that splits into independent parts (surveying several directories, checking several " +
  "criteria, reading several specs), start the sub-agents together in one turn so they run in parallel; keep " +
  "every file write, every edit and the final answer yourself. Do not skip a check to save time.";

export function buildAgentPrompt(task: TaskCard, agent: AgentDef, memory?: string, opts?: BuildAgentPromptOptions): string {
  const lines = [
    `You are acting as the "${agent.name}" agent: ${agent.description}`,
    `When to use you: ${agent.whenToUse}`,
    "",
    `Task: ${task.title}`,
    task.body,
  ];
  if (memory) {
    lines.push("", "Lessons learned from prior sessions:", memory);
  }
  // Appended verbatim, not merged into the framing above — see
  // AgentDef.outputContract. Keeping it a separate trailing block makes
  // it unambiguous to both the model and a reviewer diffing the prompt.
  if (agent.outputContract) {
    lines.push("", agent.outputContract);
  }
  // Verbatim too, except for the two project-commands tokens a write-tier
  // contract may carry — see renderVerificationContract.
  if (agent.verificationContract) {
    lines.push("", renderVerificationContract(agent.verificationContract, opts?.verification));
  }
  if (opts?.pendingMcpApprovalTools && opts.pendingMcpApprovalTools.length > 0) {
    const names = opts.pendingMcpApprovalTools.map((t) => `${t.server}/${t.tool}`).join(", ");
    lines.push(
      "",
      `The following tool(s) require human approval before they can be called, and are NOT available to you in this session: ${names}. ` +
        "Any attempt to call one will be rejected. If completing this task would require calling one of them, do not attempt it — " +
        "instead, end your final message with a fenced block in exactly this form, naming the exact server id and tool name from the list above:\n" +
        '```mcp-approval-request\n{"server": "...", "tool": "...", "args": {...}, "reason": "..."}\n```\n' +
        "If no such call is needed to complete this task, do not emit this block at all — just complete the task normally.",
    );
  }
  if (opts?.planMode) {
    lines.push(
      "",
      "This session is running with --permission-mode plan in a headless, non-interactive context. " +
        "There is no ExitPlanMode tool, no AskUserQuestion tool, and no plan-approval step available here — " +
        "do not attempt to call ExitPlanMode or any other tool to submit, exit, or get approval for a plan, " +
        "and do not write your findings to a plan file instead of answering. " +
        "Plan mode here exists only to enforce read-only access; it is not an interactive planning workflow. " +
        "When your investigation is complete, just end your final message normally, per the output contract above.",
    );
  }
  if (opts?.parallelHint) lines.push("", PARALLEL_HINT);
  return lines.join("\n");
}
