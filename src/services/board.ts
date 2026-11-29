import { Database } from "bun:sqlite";
import { randomUUID } from "node:crypto";
import { EventEmitter } from "node:events";
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import type { CardReview, McpApprovalRequest, RoutingDecision, StartCondition, TaskCard, TaskPullRequest, TaskResult } from "../core/types.ts";

/** What `escalate` stores when a caller passes an empty or whitespace-only
 *  reason, so an escalated card never shows a blank escalation panel. */
export const ESCALATED_WITHOUT_REASON = "Escalated with no reason recorded";

/**
 * The board is the single source of truth. Everything else is a client
 * of this, including the frontend. Nothing talks to tmux directly.
 */
export interface Board {
  list(filter?: Partial<Pick<TaskCard, "status" | "repo">>): Promise<TaskCard[]>;
  get(id: string): Promise<TaskCard | undefined>;
  create(card: Omit<TaskCard, "id" | "status">): Promise<TaskCard>;
  move(id: string, status: TaskCard["status"]): Promise<TaskCard>;
  setDependencies(id: string, dependsOn: string[]): Promise<TaskCard>;
  /** Records which Harness actually ran a task — called once wissel
   *  starts executing it locally, before the run finishes, so the board
   *  can show a harness as active live. See TaskCard.harness. */
  setHarness(id: string, harnessId: string): Promise<TaskCard>;
  /** Sets (or, with undefined, clears) the harness a card asks to run
   *  on (TaskCard.harnessOverride) after it was created. Validated by
   *  setTaskHarnessOverride (src/services/board-actions.ts), which
   *  `POST /tasks/:id/harness` and Ask's `set_task_harness` both call. */
  setHarnessOverride(id: string, harnessId: string | undefined): Promise<TaskCard>;
  /** Changes the editable fields of a card that hasn't been routed
   *  (docs/SDD-card-edit.md). Only the keys present in `fields` change;
   *  a key set to undefined clears it. Already validated by editTask
   *  (src/services/board-actions.ts), which `PATCH /tasks/:id` calls. */
  updateFields(id: string, fields: CardEdit): Promise<TaskCard>;
  /** Marks `id` as replaced by `supersededByTaskId` — set on the
   *  superseded (old) card of a review-pushback pair, never touching its
   *  `status`. See TaskCard.supersededBy. */
  setSupersededBy(id: string, supersededByTaskId: string): Promise<TaskCard>;
  /** Replaces a card's per-card tool grants (TaskCard.extraAllowedTools),
   *  already validated by validateExtraAllowedTools (src/core/allowed-tools.ts).
   *  `[]` clears them. Used by `POST /tasks/:id/allowed-tools` to grant a
   *  card that exists already (a queued chain, or an escalated card about
   *  to be retried). */
  setExtraAllowedTools(id: string, tools: string[]): Promise<TaskCard>;
  /** Sets (or, with undefined, clears) a card's start time
   *  (TaskCard.notBefore), already validated by validateNotBefore
   *  (src/core/not-before.ts). Used by `POST /tasks/:id/not-before`
   *  through setTaskNotBefore (src/services/board-actions.ts), and by
   *  Orchestrator.runNow to clear it. */
  setNotBefore(id: string, notBefore: string | undefined): Promise<TaskCard>;
  /** Records (or, with undefined, clears) the pull request a card's
   *  work was delivered as (TaskCard.pr). Validated by setTaskPullRequest
   *  (src/services/board-actions.ts). */
  setPullRequest(id: string, pr: TaskPullRequest | undefined): Promise<TaskCard>;
  /** Moves a task to `escalated` and records why in one atomic step —
   *  there's no valid intermediate state where a task is `escalated`
   *  without an `escalationContext`, so this never exists as two calls
   *  the way `move` + a hypothetical `setEscalationContext` would. See
   *  TaskCard.escalationContext. An empty or whitespace-only context is
   *  stored as ESCALATED_WITHOUT_REASON, with a console.warn. */
  escalate(id: string, escalationContext: string, suggestedGrants?: string[]): Promise<TaskCard>;
  /** Moves a task to `review` and records the one blocked MCP tool call
   *  its agent described wanting to make — the human queue's entry
   *  point for docs/SDD-mcp-orchestration.md §3.5's approval gate.
   *  Mirrors `escalate` above exactly: status + context set atomically,
   *  one call, since there's no valid intermediate state where a task
   *  carries `pendingMcpApproval` without actually being in `review`.
   *  See TaskCard.pendingMcpApproval. */
  requestMcpApproval(id: string, request: McpApprovalRequest): Promise<TaskCard>;
  /** Reschedules a task after a transient failure (today: a claude-cli
   *  429 session-limit hit — see TaskCard.retryAfter, TaskResult.retryAfter,
   *  runClaude/parseSessionLimitReset) instead of moving it to `failed`.
   *  Clears `routedTo` so `sweep()` treats it as freshly eligible once
   *  `retryAfter` has passed — the same code path a brand-new task takes
   *  — and sets `retryAfter` so `sweep()` doesn't retry it early (see
   *  Orchestrator.sweep's eligibility check). Everything else
   *  (reviewLineageId, parentTaskId, labels, body) is untouched, so a
   *  write-tier retry reuses its existing worktree exactly the way a
   *  pushback re-attempt does. `resumeSessionId` (TaskCard.resumeSessionId)
   *  is the session the limit cut off, for the retry to resume. */
  scheduleRetry(id: string, retryAfter: string, resumeSessionId?: string): Promise<TaskCard>;
  /** Resets a crash-orphaned `"running"` task back to `"inbox"` and
   *  clears `routedTo`, so the router reconsiders it fresh rather than
   *  reusing a possibly-stale decision — the one-time startup cleanup
   *  `reconcileOrphanedTasks` performs (see
   *  docs/SDD-crash-recovery.md §3.1). Deliberately a sibling of
   *  `scheduleRetry` rather than a reuse of it: this case has no
   *  `retryAfter` to set (the task should be immediately eligible
   *  again, not delayed). Throws on an unknown id, matching every other
   *  Board method. */
  resetToInbox(id: string): Promise<TaskCard>;
  /** Archives `id` and every descendant reachable by walking
   *  `parentTaskId` downward from it (the mirror image of
   *  `findLineageRoot`'s upward walk in board.html) — stamps
   *  `archivedAt` on the whole subtree in one pass and emits exactly one
   *  `task.archived` event carrying every card touched. `status` is
   *  never touched (see TaskCard.archivedAt). A task with no descendants
   *  archives as a 1-element result. Throws on an unknown id, matching
   *  every other Board method. See docs/SDD-task-archiving.md §3.5. */
  archive(id: string): Promise<TaskCard[]>;
  /** Clears `archivedAt` on exactly `id` — never cascades, even when the
   *  whole subtree it belongs to was archived together in one call (see
   *  TaskCard.archivedAt, docs/SDD-task-archiving.md §3.6). Throws on an
   *  unknown id. */
  unarchive(id: string): Promise<TaskCard>;
  /** Every TaskCard sharing a `reviewLineageId`, oldest first — the full
   *  history of a review-pushback chain across however many separate
   *  rows it spans. See TaskCard.reviewLineageId. */
  getLineage(reviewLineageId: string): Promise<TaskCard[]>;
  recordDecision(decision: RoutingDecision): Promise<void>;
  /** Most recent routing decision for a task, if any — what `wissel why`
   *  reads. */
  getDecision(taskId: string): Promise<RoutingDecision | undefined>;
  recordResult(result: TaskResult): Promise<void>;
  /** Most recent execution result for a task, if any — what the board
   *  UI's task detail panel shows once a run has finished. */
  getResult(taskId: string): Promise<TaskResult | undefined>;
  /** Stamps `mergedSha` and `mergedAt` on the task's latest result, in
   *  one write: the merge path's record that its worktree landed (see
   *  TaskResult.mergedSha). Throws when the task has no result. */
  recordMerge(taskId: string, sha: string): Promise<void>;
  /** Every task's latest result, small fields only (no summary), keyed
   *  by task id: one query for the feed (src/services/feed.ts) instead
   *  of a getResult per card. */
  listResultMeta(): Promise<Map<string, ResultMeta>>;
  /** Manual override. Every one of these is a labelled router eval case —
   *  OR, when `actor`/`reason` are given, a human forcing an `escalated`
   *  task's outcome (see `POST /tasks/:id/escalation/approve`, the only
   *  caller that passes them). `routerPick`/`humanPick` are repurposed
   *  for that case as "state before"/"state after" (e.g. "escalated" /
   *  "review") rather than agent ids — the audit trail this produces
   *  (who forced it, when, why) is the point; the field names are just
   *  reused instead of duplicating the whole event shape for one more
   *  kind of override. */
  recordOverride(taskId: string, routerPick: string, humanPick: string, actor?: string, reason?: string): Promise<void>;
  /** Removes a task and its recorded decisions/results/overrides. */
  delete(id: string): Promise<void>;
}

/** The parts of a task's latest TaskResult the feed reads. */
export interface ResultMeta {
  agentId: string;
  ok: boolean;
  /** TaskResult.worktree.branch: the branch a Merge lands. */
  worktreeBranch?: string;
  actualCost?: number;
  harnessId?: string;
  finishedAt?: string;
}

/** What `PATCH /tasks/:id` may change on a card that hasn't started. */
export const EDITABLE_CARD_FIELDS = ["title", "body", "labels", "repo", "model", "harnessOverride", "mergeTarget", "extraAllowedTools", "extraAllowedDirs", "key", "waitsFor", "files", "workstreamId", "review"] as const;
export type CardEdit = Partial<Pick<TaskCard, (typeof EDITABLE_CARD_FIELDS)[number]>>;

export type BoardEvent =
  | { type: "task.created"; task: TaskCard }
  | { type: "task.updated"; task: TaskCard }
  | { type: "task.moved"; task: TaskCard }
  | { type: "task.dependencies"; task: TaskCard }
  | { type: "task.harness"; task: TaskCard }
  | { type: "task.harness-override"; task: TaskCard }
  | { type: "task.superseded"; task: TaskCard }
  | { type: "task.allowed-tools"; task: TaskCard }
  | { type: "task.not-before"; task: TaskCard }
  | { type: "task.pr"; task: TaskCard }
  | { type: "task.decided"; decision: RoutingDecision }
  | { type: "task.result"; result: TaskResult }
  | { type: "task.override"; taskId: string; routerPick: string; humanPick: string; actor?: string; reason?: string; at: string }
  | { type: "task.deleted"; taskId: string }
  /** One event per cascade (see Board.archive), not one per card — a
   *  cascade archiving N rows is one logical action, and board.html's
   *  refetchTasks just re-pulls the full task list on any event anyway,
   *  so there's nothing an N-event version would buy a listener. */
  | { type: "task.archived"; tasks: TaskCard[] }
  | { type: "task.unarchived"; task: TaskCard };

interface TaskRow {
  id: string;
  title: string;
  body: string;
  labels: string;
  repo: string;
  status: TaskCard["status"];
  routedTo: string | null;
  dependsOn: string;
  parentTaskId: string | null;
  harness: string | null;
  pushbackCount: number | null;
  reviewLineageId: string | null;
  supersededBy: string | null;
  escalationContext: string | null;
  retryAfter: string | null;
  notBefore: string | null;
  scheduleId: string | null;
  mergeTarget: string | null;
  resumeSessionId: string | null;
  suggestedGrants: string | null;
  doneAt: string | null;
  archivedAt: string | null;
  model: string | null;
  harnessOverride: string | null;
  pipelineId: string | null;
  pipelineRunId: string | null;
  pipelineStepId: string | null;
  mcpAccessOverride: string | null;
  pendingMcpApproval: string | null;
  extraAllowedDirs: string | null;
  extraAllowedTools: string | null;
  createdByPrincipalId: string | null;
  authorizedByPrincipalId: string | null;
  cardKey: string | null;
  round: number | null;
  pr: string | null;
  waitsFor: string | null;
  files: string | null;
  workstreamId: string | null;
  review: string | null;
}

function rowToCard(row: TaskRow): TaskCard {
  return {
    id: row.id,
    title: row.title,
    body: row.body,
    labels: JSON.parse(row.labels) as string[],
    // The `repo` column predates TaskCard.repo becoming optional and is
    // still `TEXT NOT NULL` — SQLite can't drop a NOT NULL constraint on
    // an existing column without a full table rebuild, unlike the
    // additive `ALTER TABLE ... ADD COLUMN` pattern every later column
    // here uses. So a repo-less task is stored as `""`, round-tripped
    // back to `undefined` here, rather than widening the schema.
    repo: row.repo === "" ? undefined : row.repo,
    status: row.status,
    routedTo: row.routedTo ?? undefined,
    dependsOn: JSON.parse(row.dependsOn) as string[],
    parentTaskId: row.parentTaskId ?? undefined,
    harness: row.harness ?? undefined,
    pushbackCount: row.pushbackCount ?? undefined,
    reviewLineageId: row.reviewLineageId ?? undefined,
    supersededBy: row.supersededBy ?? undefined,
    escalationContext: row.escalationContext ?? undefined,
    retryAfter: row.retryAfter ?? undefined,
    notBefore: row.notBefore ?? undefined,
    scheduleId: row.scheduleId ?? undefined,
    mergeTarget: row.mergeTarget ?? undefined,
    createdByPrincipalId: row.createdByPrincipalId ?? undefined,
    authorizedByPrincipalId: row.authorizedByPrincipalId ?? undefined,
    key: row.cardKey ?? undefined,
    round: row.round ?? undefined,
    pr: row.pr ? (JSON.parse(row.pr) as TaskPullRequest) : undefined,
    waitsFor: row.waitsFor ? (JSON.parse(row.waitsFor) as StartCondition[]) : undefined,
    files: row.files ? (JSON.parse(row.files) as string[]) : undefined,
    workstreamId: row.workstreamId ?? undefined,
    review: row.review ? (JSON.parse(row.review) as CardReview) : undefined,
    resumeSessionId: row.resumeSessionId ?? undefined,
    suggestedGrants: row.suggestedGrants ? (JSON.parse(row.suggestedGrants) as string[]) : undefined,
    doneAt: row.doneAt ?? undefined,
    archivedAt: row.archivedAt ?? undefined,
    model: row.model ?? undefined,
    harnessOverride: row.harnessOverride ?? undefined,
    pipelineId: row.pipelineId ?? undefined,
    pipelineRunId: row.pipelineRunId ?? undefined,
    pipelineStepId: row.pipelineStepId ?? undefined,
    mcpAccessOverride: row.mcpAccessOverride ? (JSON.parse(row.mcpAccessOverride) as { server: string; tools: string[] }[]) : undefined,
    pendingMcpApproval: row.pendingMcpApproval ? (JSON.parse(row.pendingMcpApproval) as McpApprovalRequest) : undefined,
    extraAllowedDirs: row.extraAllowedDirs ? (JSON.parse(row.extraAllowedDirs) as string[]) : undefined,
    extraAllowedTools: row.extraAllowedTools ? (JSON.parse(row.extraAllowedTools) as string[]) : undefined,
  };
}

/**
 * SQLite-backed board. One file (or `:memory:` for tests), matching the
 * pattern agetor already uses for its own task store — no new dependency,
 * `bun:sqlite` ships with the runtime.
 */
export class SqliteBoard implements Board {
  /** Public (not merely private) so src/services/pipelines.ts's
   *  SqlitePipelineStore can share this exact connection instead of
   *  opening a second one — the only way two classes can both talk to
   *  the same on-disk file (or, for tests, the same ":memory:" database:
   *  two separate `new Database(":memory:")` calls are two independent,
   *  unrelated in-memory databases, not the same one). See
   *  docs/SDD-pipelines.md §4. */
  readonly db: Database;
  readonly events = new EventEmitter();

  constructor(dbPath = ":memory:") {
    if (dbPath !== ":memory:") mkdirSync(dirname(dbPath), { recursive: true });
    this.db = new Database(dbPath, { create: true });
    this.db.run("PRAGMA journal_mode = WAL;");
    this.db.run(`
      CREATE TABLE IF NOT EXISTS tasks (
        id TEXT PRIMARY KEY,
        title TEXT NOT NULL,
        body TEXT NOT NULL,
        labels TEXT NOT NULL,
        repo TEXT NOT NULL,
        status TEXT NOT NULL,
        routedTo TEXT,
        dependsOn TEXT NOT NULL DEFAULT '[]',
        parentTaskId TEXT,
        harness TEXT,
        pushbackCount INTEGER,
        reviewLineageId TEXT,
        supersededBy TEXT,
        escalationContext TEXT,
        retryAfter TEXT,
        resumeSessionId TEXT,
        suggestedGrants TEXT,
        doneAt TEXT,
        archivedAt TEXT,
        model TEXT,
        harnessOverride TEXT,
        pipelineId TEXT,
        pipelineRunId TEXT,
        pipelineStepId TEXT,
        mcpAccessOverride TEXT,
        pendingMcpApproval TEXT,
        extraAllowedDirs TEXT,
        extraAllowedTools TEXT,
        notBefore TEXT,
        scheduleId TEXT,
        mergeTarget TEXT,
        createdByPrincipalId TEXT,
        authorizedByPrincipalId TEXT,
        cardKey TEXT,
        round INTEGER,
        pr TEXT,
        waitsFor TEXT,
        files TEXT,
        workstreamId TEXT
      );
    `);
    // Heals a pre-existing on-disk DB from before these columns existed —
    // CREATE TABLE IF NOT EXISTS above only covers a fresh DB. Ignoring
    // the error is the SQLite-idiomatic "add column if missing," since
    // there's no ADD COLUMN IF NOT EXISTS guard old enough SQLite builds
    // can rely on. Every column added to `tasks` after the original
    // schema needs one of these, or an existing on-disk DB breaks the
    // moment that column is written to (parentTaskId shipped without
    // one — found live, against a real pre-existing DB, when this task
    // couldn't create a task at all).
    for (const ddl of [
      "ALTER TABLE tasks ADD COLUMN harness TEXT;",
      "ALTER TABLE tasks ADD COLUMN parentTaskId TEXT;",
      "ALTER TABLE tasks ADD COLUMN pushbackCount INTEGER;",
      "ALTER TABLE tasks ADD COLUMN reviewLineageId TEXT;",
      "ALTER TABLE tasks ADD COLUMN supersededBy TEXT;",
      "ALTER TABLE tasks ADD COLUMN escalationContext TEXT;",
      "ALTER TABLE tasks ADD COLUMN retryAfter TEXT;",
      // docs/proposal-agent-run-efficiency.md items 2 and 3.
      "ALTER TABLE tasks ADD COLUMN resumeSessionId TEXT;",
      "ALTER TABLE tasks ADD COLUMN suggestedGrants TEXT;",
      "ALTER TABLE tasks ADD COLUMN doneAt TEXT;",
      "ALTER TABLE tasks ADD COLUMN archivedAt TEXT;",
      "ALTER TABLE tasks ADD COLUMN model TEXT;",
      "ALTER TABLE tasks ADD COLUMN harnessOverride TEXT;",
      "ALTER TABLE tasks ADD COLUMN pipelineId TEXT;",
      "ALTER TABLE tasks ADD COLUMN pipelineRunId TEXT;",
      "ALTER TABLE tasks ADD COLUMN pipelineStepId TEXT;",
      "ALTER TABLE tasks ADD COLUMN mcpAccessOverride TEXT;",
      "ALTER TABLE tasks ADD COLUMN pendingMcpApproval TEXT;",
      "ALTER TABLE tasks ADD COLUMN extraAllowedDirs TEXT;",
      "ALTER TABLE tasks ADD COLUMN extraAllowedTools TEXT;",
      // docs/SDD-schedules.md §4.
      "ALTER TABLE tasks ADD COLUMN notBefore TEXT;",
      // docs/SDD-schedules.md §3.2.
      "ALTER TABLE tasks ADD COLUMN scheduleId TEXT;",
      // docs/SDD-merge-target.md: the branch this card lands on.
      "ALTER TABLE tasks ADD COLUMN mergeTarget TEXT;",
      // docs/SDD-identity-and-permissions.md §3.6: who made the card and
      // who stands behind its run.
      "ALTER TABLE tasks ADD COLUMN createdByPrincipalId TEXT;",
      "ALTER TABLE tasks ADD COLUMN authorizedByPrincipalId TEXT;",
      // docs/SDD-coordinator.md §3.3: the card's short name, its round
      // within the lineage and the PR it was delivered as.
      "ALTER TABLE tasks ADD COLUMN cardKey TEXT;",
      "ALTER TABLE tasks ADD COLUMN round INTEGER;",
      "ALTER TABLE tasks ADD COLUMN pr TEXT;",
      // docs/SDD-coordinator.md §4.8: start conditions and named files.
      "ALTER TABLE tasks ADD COLUMN waitsFor TEXT;",
      "ALTER TABLE tasks ADD COLUMN files TEXT;",
      // docs/SDD-coordinator.md §3.1: the card's workstream.
      "ALTER TABLE tasks ADD COLUMN workstreamId TEXT;",
      // docs/SDD-coordinator.md §4.6: review tier and review-card details.
      "ALTER TABLE tasks ADD COLUMN review TEXT;",
    ]) {
      try {
        this.db.run(ddl);
      } catch {
        // already has the column
      }
    }
    // Safe on a fresh DB and a healed pre-existing one alike — unlike the
    // ADD COLUMN guards above, CREATE INDEX IF NOT EXISTS doesn't need a
    // try/catch dance. Every escalation walks a whole lineage
    // (getLineage below); without this a growing board scans every row.
    this.db.run("CREATE INDEX IF NOT EXISTS idx_tasks_reviewLineageId ON tasks(reviewLineageId);");
    // Every join-satisfaction check and run-settlement scan
    // (src/core/pipeline-runner.ts) filters `tasks` by pipelineRunId —
    // same reasoning as the reviewLineageId index above.
    this.db.run("CREATE INDEX IF NOT EXISTS idx_tasks_pipelineRunId ON tasks(pipelineRunId);");
    // Pipeline definitions — schema owned here (the single file that
    // owns this DB's connection/migrations), CRUD owned by
    // src/services/pipelines.ts's SqlitePipelineStore, which shares this
    // exact `db` instance (see its own constructor doc comment). `graph`
    // is opaque JSON (PipelineGraph) — nothing outside the canvas editor
    // and pipeline-runner.ts reads its shape. See docs/SDD-pipelines.md §3.7.
    this.db.run(`
      CREATE TABLE IF NOT EXISTS pipelines (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        description TEXT NOT NULL,
        graph TEXT NOT NULL,
        createdAt TEXT NOT NULL,
        updatedAt TEXT NOT NULL
      );
    `);
    // Registered projects/repos — schema owned here (same reasoning as
    // `pipelines` above), CRUD owned by src/services/projects.ts's
    // SqliteProjectStore, which shares this exact `db` instance. Brand
    // new table, so CREATE TABLE IF NOT EXISTS alone is correct — no
    // ALTER TABLE healing needed today. The day a column gets added to
    // an *already-existing* projects table, it needs the same
    // heal-on-open ALTER TABLE ... ADD COLUMN try/catch treatment every
    // other table here gets (see the `tasks` table above).
    this.db.run(`
      CREATE TABLE IF NOT EXISTS projects (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        path TEXT NOT NULL UNIQUE,
        source TEXT NOT NULL,
        sourceUrl TEXT,
        createdAt TEXT NOT NULL
      );
    `);
    this.db.run(`
      CREATE TABLE IF NOT EXISTS routing_decisions (
        taskId TEXT NOT NULL,
        matchedTags TEXT NOT NULL,
        candidates TEXT NOT NULL,
        selected TEXT,
        confident INTEGER NOT NULL DEFAULT 1,
        reason TEXT NOT NULL,
        strategy TEXT NOT NULL,
        decidedAt TEXT NOT NULL
      );
    `);
    try {
      this.db.run("ALTER TABLE routing_decisions ADD COLUMN confident INTEGER NOT NULL DEFAULT 1;");
    } catch {
      // already has the column
    }
    // Heals a real, confirmed-live schema drift: a routing_decisions
    // table created before RoutingDecision.selected became nullable (to
    // record a no-match decision — TaskCard.status "no-match") still
    // has `selected TEXT NOT NULL` on disk. Every no-match decision on
    // such a database has always thrown on INSERT — silently, since
    // recordDecision's only caller (orchestrator.ts's process()) wraps
    // it in a try/catch that logs and swallows, leaving the task stuck
    // unrouted in `inbox` forever, reprocessed and re-failing on every
    // sweep. Confirmed live the moment the sweep loop first actually
    // dispatched for real against this machine's own on-disk
    // board.sqlite. SQLite has no ALTER COLUMN DROP NOT NULL, so this
    // rebuilds the table when the drift is detected — safe and cheap:
    // this table is pure append-only audit history, never updated in
    // place, and small (one row per routing decision ever made).
    const routingDecisionsInfo = this.db.query("PRAGMA table_info(routing_decisions)").all() as { name: string; notnull: number }[];
    if (routingDecisionsInfo.some((c) => c.name === "selected" && c.notnull === 1)) {
      this.db.run("ALTER TABLE routing_decisions RENAME TO routing_decisions_pre_nullable_selected;");
      this.db.run(`
        CREATE TABLE routing_decisions (
          taskId TEXT NOT NULL,
          matchedTags TEXT NOT NULL,
          candidates TEXT NOT NULL,
          selected TEXT,
          confident INTEGER NOT NULL DEFAULT 1,
          reason TEXT NOT NULL,
          strategy TEXT NOT NULL,
          decidedAt TEXT NOT NULL
        );
      `);
      this.db.run(
        "INSERT INTO routing_decisions (taskId, matchedTags, candidates, selected, confident, reason, strategy, decidedAt) " +
          "SELECT taskId, matchedTags, candidates, selected, confident, reason, strategy, decidedAt FROM routing_decisions_pre_nullable_selected;",
      );
      this.db.run("DROP TABLE routing_decisions_pre_nullable_selected;");
    }
    this.db.run(`
      CREATE TABLE IF NOT EXISTS task_results (
        taskId TEXT NOT NULL,
        agentId TEXT NOT NULL,
        ok INTEGER NOT NULL,
        summary TEXT NOT NULL,
        artifacts TEXT,
        worktree TEXT,
        actualCost REAL,
        harnessId TEXT,
        subagents TEXT,
        verdict TEXT,
        reviewFeedback TEXT,
        mcpCalls TEXT,
        permissionDenials TEXT,
        reviewGrants TEXT,
        remoteSessionUrl TEXT,
        finishedAt TEXT
      );
    `);
    // actualCost/harnessId shipped on TaskResult well before this table
    // learned to store them — found while adding the worktree column:
    // GET /tasks/:id/result had been silently dropping both ever since,
    // even though telemetry's own log captured them correctly the whole
    // time (finishResult records them into both places). Healed the same
    // way every other column added after the original schema is healed.
    for (const ddl of [
      "ALTER TABLE task_results ADD COLUMN worktree TEXT;",
      "ALTER TABLE task_results ADD COLUMN actualCost REAL;",
      "ALTER TABLE task_results ADD COLUMN harnessId TEXT;",
      "ALTER TABLE task_results ADD COLUMN subagents TEXT;",
      "ALTER TABLE task_results ADD COLUMN verdict TEXT;",
      "ALTER TABLE task_results ADD COLUMN reviewFeedback TEXT;",
      // mcpCalls shipped on TaskResult (subtask 2) well before this
      // table learned to store it — same gap as actualCost/harnessId
      // above: GET /tasks/:id/mcp-calls (subtask 4) needs it to survive
      // the recordResult -> getResult round trip, not just live in the
      // in-memory TaskResult finishResult already has.
      "ALTER TABLE task_results ADD COLUMN mcpCalls TEXT;",
      // TaskResult.permissionDenials (src/core/permission-denials.ts):
      // the review loop reads the previous attempt's back to tell a
      // permission block from a code problem.
      "ALTER TABLE task_results ADD COLUMN permissionDenials TEXT;",
      // When the result was recorded, so the feed (src/services/feed.ts,
      // docs/SDD-wissel-app.md §3.2) can date it. Older rows stay NULL.
      "ALTER TABLE task_results ADD COLUMN finishedAt TEXT;",
      // TaskResult.reviewGrants: crash recovery re-drives a recorded
      // verdict (resumeAfterReviewVerdict) and needs them too.
      "ALTER TABLE task_results ADD COLUMN reviewGrants TEXT;",
      // TaskResult.decision: a decision card's parsed answer, so its
      // result says what it decided (2026-11-28: it was dropped).
      "ALTER TABLE task_results ADD COLUMN decision TEXT;",
      // TaskResult.remoteSessionUrl: the run's claude.ai Remote Control
      // session, so a finished card still links to its conversation.
      "ALTER TABLE task_results ADD COLUMN remoteSessionUrl TEXT;",
      // TaskResult.mergedSha/mergedAt (Board.recordMerge): the landed
      // commit, so crash recovery stops guessing from the commit log.
      "ALTER TABLE task_results ADD COLUMN mergedSha TEXT;",
      "ALTER TABLE task_results ADD COLUMN mergedAt TEXT;",
    ]) {
      try {
        this.db.run(ddl);
      } catch {
        // already has the column
      }
    }
    this.db.run(`
      CREATE TABLE IF NOT EXISTS overrides (
        taskId TEXT NOT NULL,
        routerPick TEXT NOT NULL,
        humanPick TEXT NOT NULL,
        recordedAt TEXT NOT NULL
      );
    `);
    // actor/reason shipped after the original overrides table — same
    // heal-on-open pattern as every other post-launch column above, so
    // an existing on-disk DB doesn't break the moment
    // POST /tasks/:id/escalation/approve tries to write one.
    for (const ddl of ["ALTER TABLE overrides ADD COLUMN actor TEXT;", "ALTER TABLE overrides ADD COLUMN reason TEXT;"]) {
      try {
        this.db.run(ddl);
      } catch {
        // already has the column
      }
    }
  }

  async list(filter?: Partial<Pick<TaskCard, "status" | "repo">>): Promise<TaskCard[]> {
    const clauses: string[] = [];
    const params: string[] = [];
    if (filter?.status) {
      clauses.push("status = ?");
      params.push(filter.status);
    }
    if (filter?.repo) {
      clauses.push("repo = ?");
      params.push(filter.repo);
    }
    const where = clauses.length ? `WHERE ${clauses.join(" AND ")}` : "";
    const rows = this.db.query(`SELECT * FROM tasks ${where} ORDER BY rowid`).all(...params) as TaskRow[];
    return rows.map(rowToCard);
  }

  async get(id: string): Promise<TaskCard | undefined> {
    const row = this.db.query("SELECT * FROM tasks WHERE id = ?").get(id) as TaskRow | null;
    return row ? rowToCard(row) : undefined;
  }

  /** Records who made a card and who stands behind it, once: a field
   *  already set is never overwritten, so attribution cannot be moved
   *  after the fact (docs/SDD-identity-and-permissions.md §4.4). */
  /** A deliberate re-authorization (a leaver's card kept by someone
   *  else): the card runs on `principalId`'s authority from now on. Who
   *  made it stays as it was; the authorization record says who moved it. */
  reauthorize(id: string, principalId: string): void {
    this.db.run("UPDATE tasks SET authorizedByPrincipalId = ? WHERE id = ?", [principalId, id]);
  }

  attribute(id: string, principalId: string): void {
    this.db.run(
      "UPDATE tasks SET createdByPrincipalId = COALESCE(createdByPrincipalId, ?), authorizedByPrincipalId = COALESCE(authorizedByPrincipalId, ?) WHERE id = ?",
      [principalId, principalId, id],
    );
  }

  async create(card: Omit<TaskCard, "id" | "status">): Promise<TaskCard> {
    const full: TaskCard = { ...card, id: randomUUID(), status: "inbox", dependsOn: card.dependsOn ?? [] };
    // A card spawned from another (a review, a pushback round, a
    // subtask) runs on the authority of whoever stood behind its parent
    // (docs/SDD-identity-and-permissions.md §4.4). It has no creator of
    // its own: no person made it.
    // A pipeline step card runs for whoever started the run.
    const parentId = full.parentTaskId ?? full.pipelineRunId;
    if (!full.authorizedByPrincipalId && parentId) {
      const parent = this.db.query("SELECT authorizedByPrincipalId FROM tasks WHERE id = ?").get(parentId) as { authorizedByPrincipalId: string | null } | null;
      if (parent?.authorizedByPrincipalId) full.authorizedByPrincipalId = parent.authorizedByPrincipalId;
    }
    this.db.run(
      "INSERT INTO tasks (id, title, body, labels, repo, status, routedTo, dependsOn, parentTaskId, harness, pushbackCount, reviewLineageId, supersededBy, escalationContext, model, harnessOverride, pipelineId, pipelineRunId, pipelineStepId, mcpAccessOverride, extraAllowedDirs, extraAllowedTools, notBefore, scheduleId, mergeTarget, createdByPrincipalId, authorizedByPrincipalId, cardKey, round, pr, waitsFor, files, workstreamId, review) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
      [
        full.id,
        full.title,
        full.body,
        JSON.stringify(full.labels),
        full.repo ?? "",
        full.status,
        full.routedTo ?? null,
        JSON.stringify(full.dependsOn),
        full.parentTaskId ?? null,
        full.harness ?? null,
        full.pushbackCount ?? null,
        full.reviewLineageId ?? null,
        full.supersededBy ?? null,
        full.escalationContext ?? null,
        full.model ?? null,
        full.harnessOverride ?? null,
        full.pipelineId ?? null,
        full.pipelineRunId ?? null,
        full.pipelineStepId ?? null,
        full.mcpAccessOverride ? JSON.stringify(full.mcpAccessOverride) : null,
        full.extraAllowedDirs ? JSON.stringify(full.extraAllowedDirs) : null,
        full.extraAllowedTools ? JSON.stringify(full.extraAllowedTools) : null,
        full.notBefore ?? null,
        full.scheduleId ?? null,
        full.mergeTarget ?? null,
        full.createdByPrincipalId ?? null,
        full.authorizedByPrincipalId ?? null,
        full.key ?? null,
        full.round ?? null,
        full.pr ? JSON.stringify(full.pr) : null,
        full.waitsFor?.length ? JSON.stringify(full.waitsFor) : null,
        full.files?.length ? JSON.stringify(full.files) : null,
        full.workstreamId ?? null,
        full.review && Object.keys(full.review).length ? JSON.stringify(full.review) : null,
      ],
    );
    this.events.emit("event", { type: "task.created", task: full } satisfies BoardEvent);
    return full;
  }

  async move(id: string, status: TaskCard["status"]): Promise<TaskCard> {
    const existing = await this.get(id);
    if (!existing) throw new Error(`task not found: ${id}`);
    // Stamps doneAt on every transition to "done" — including
    // re-entering it a second time, which just refreshes it (last time
    // in wins, no special-casing for a hypothetical re-open). This is
    // the one reliable "became done" marker findArchivableRoots measures
    // the 24h auto-archive threshold against — see TaskCard.doneAt,
    // docs/SDD-task-archiving.md §3.2.
    const doneAt = status === "done" ? new Date().toISOString() : existing.doneAt;
    this.db.run("UPDATE tasks SET status = ?, doneAt = ? WHERE id = ?", [status, doneAt ?? null, id]);
    const updated: TaskCard = { ...existing, status, doneAt };
    this.events.emit("event", { type: "task.moved", task: updated } satisfies BoardEvent);
    return updated;
  }

  async setDependencies(id: string, dependsOn: string[]): Promise<TaskCard> {
    const existing = await this.get(id);
    if (!existing) throw new Error(`task not found: ${id}`);
    this.db.run("UPDATE tasks SET dependsOn = ? WHERE id = ?", [JSON.stringify(dependsOn), id]);
    const updated: TaskCard = { ...existing, dependsOn };
    this.events.emit("event", { type: "task.dependencies", task: updated } satisfies BoardEvent);
    return updated;
  }

  async setHarness(id: string, harnessId: string): Promise<TaskCard> {
    const existing = await this.get(id);
    if (!existing) throw new Error(`task not found: ${id}`);
    this.db.run("UPDATE tasks SET harness = ? WHERE id = ?", [harnessId, id]);
    const updated: TaskCard = { ...existing, harness: harnessId };
    this.events.emit("event", { type: "task.harness", task: updated } satisfies BoardEvent);
    return updated;
  }

  async setHarnessOverride(id: string, harnessId: string | undefined): Promise<TaskCard> {
    const existing = await this.get(id);
    if (!existing) throw new Error(`task not found: ${id}`);
    this.db.run("UPDATE tasks SET harnessOverride = ? WHERE id = ?", [harnessId ?? null, id]);
    const updated: TaskCard = { ...existing, harnessOverride: harnessId };
    this.events.emit("event", { type: "task.harness-override", task: updated } satisfies BoardEvent);
    return updated;
  }

  async updateFields(id: string, fields: CardEdit): Promise<TaskCard> {
    const existing = await this.get(id);
    if (!existing) throw new Error(`task not found: ${id}`);
    const sets: string[] = [];
    const params: (string | null)[] = [];
    const set = (column: string, value: string | null) => {
      sets.push(`${column} = ?`);
      params.push(value);
    };
    if ("title" in fields) set("title", fields.title ?? existing.title);
    if ("body" in fields) set("body", fields.body ?? existing.body);
    if ("labels" in fields) set("labels", JSON.stringify(fields.labels ?? []));
    // `repo` is NOT NULL in the schema: a cleared repo is stored as "".
    if ("repo" in fields) set("repo", fields.repo ?? "");
    if ("model" in fields) set("model", fields.model ?? null);
    if ("harnessOverride" in fields) set("harnessOverride", fields.harnessOverride ?? null);
    if ("mergeTarget" in fields) set("mergeTarget", fields.mergeTarget ?? null);
    if ("key" in fields) set("cardKey", fields.key ?? null);
    if ("waitsFor" in fields) set("waitsFor", fields.waitsFor?.length ? JSON.stringify(fields.waitsFor) : null);
    if ("files" in fields) set("files", fields.files?.length ? JSON.stringify(fields.files) : null);
    if ("workstreamId" in fields) set("workstreamId", fields.workstreamId ?? null);
    if ("review" in fields) set("review", fields.review && Object.keys(fields.review).length ? JSON.stringify(fields.review) : null);
    if ("extraAllowedTools" in fields) set("extraAllowedTools", fields.extraAllowedTools?.length ? JSON.stringify(fields.extraAllowedTools) : null);
    if ("extraAllowedDirs" in fields) set("extraAllowedDirs", fields.extraAllowedDirs?.length ? JSON.stringify(fields.extraAllowedDirs) : null);
    if (sets.length === 0) return existing;
    this.db.run(`UPDATE tasks SET ${sets.join(", ")} WHERE id = ?`, [...params, id]);
    const updated = (await this.get(id))!;
    this.events.emit("event", { type: "task.updated", task: updated } satisfies BoardEvent);
    return updated;
  }

  async setSupersededBy(id: string, supersededByTaskId: string): Promise<TaskCard> {
    const existing = await this.get(id);
    if (!existing) throw new Error(`task not found: ${id}`);
    this.db.run("UPDATE tasks SET supersededBy = ? WHERE id = ?", [supersededByTaskId, id]);
    const updated: TaskCard = { ...existing, supersededBy: supersededByTaskId };
    this.events.emit("event", { type: "task.superseded", task: updated } satisfies BoardEvent);
    return updated;
  }

  async setExtraAllowedTools(id: string, tools: string[]): Promise<TaskCard> {
    const existing = await this.get(id);
    if (!existing) throw new Error(`task not found: ${id}`);
    this.db.run("UPDATE tasks SET extraAllowedTools = ? WHERE id = ?", [tools.length > 0 ? JSON.stringify(tools) : null, id]);
    const updated: TaskCard = { ...existing, extraAllowedTools: tools.length > 0 ? tools : undefined };
    this.events.emit("event", { type: "task.allowed-tools", task: updated } satisfies BoardEvent);
    return updated;
  }

  async setNotBefore(id: string, notBefore: string | undefined): Promise<TaskCard> {
    const existing = await this.get(id);
    if (!existing) throw new Error(`task not found: ${id}`);
    this.db.run("UPDATE tasks SET notBefore = ? WHERE id = ?", [notBefore ?? null, id]);
    const updated: TaskCard = { ...existing, notBefore };
    this.events.emit("event", { type: "task.not-before", task: updated } satisfies BoardEvent);
    return updated;
  }

  async setPullRequest(id: string, pr: TaskPullRequest | undefined): Promise<TaskCard> {
    const existing = await this.get(id);
    if (!existing) throw new Error(`task not found: ${id}`);
    this.db.run("UPDATE tasks SET pr = ? WHERE id = ?", [pr ? JSON.stringify(pr) : null, id]);
    const updated: TaskCard = { ...existing, pr };
    this.events.emit("event", { type: "task.pr", task: updated } satisfies BoardEvent);
    return updated;
  }

  async escalate(id: string, escalationContext: string, suggestedGrants?: string[]): Promise<TaskCard> {
    const existing = await this.get(id);
    if (!existing) throw new Error(`task not found: ${id}`);
    // An escalated card always says why: a caller that built no reason
    // gets a placeholder and a warning, never a silent empty panel.
    if (!escalationContext.trim()) {
      console.warn(`[board] escalate(${id}) called with no reason; storing a placeholder`);
      escalationContext = ESCALATED_WITHOUT_REASON;
    }
    const grants = suggestedGrants?.length ? suggestedGrants : undefined;
    this.db.run("UPDATE tasks SET status = ?, escalationContext = ?, suggestedGrants = ? WHERE id = ?", ["escalated", escalationContext, grants ? JSON.stringify(grants) : null, id]);
    const updated: TaskCard = { ...existing, status: "escalated", escalationContext, suggestedGrants: grants };
    this.events.emit("event", { type: "task.moved", task: updated } satisfies BoardEvent);
    return updated;
  }

  async requestMcpApproval(id: string, request: McpApprovalRequest): Promise<TaskCard> {
    const existing = await this.get(id);
    if (!existing) throw new Error(`task not found: ${id}`);
    this.db.run("UPDATE tasks SET status = ?, pendingMcpApproval = ? WHERE id = ?", ["review", JSON.stringify(request), id]);
    const updated: TaskCard = { ...existing, status: "review", pendingMcpApproval: request };
    this.events.emit("event", { type: "task.moved", task: updated } satisfies BoardEvent);
    return updated;
  }

  async scheduleRetry(id: string, retryAfter: string, resumeSessionId?: string): Promise<TaskCard> {
    const existing = await this.get(id);
    if (!existing) throw new Error(`task not found: ${id}`);
    this.db.run("UPDATE tasks SET status = ?, routedTo = NULL, retryAfter = ?, resumeSessionId = ? WHERE id = ?", ["inbox", retryAfter, resumeSessionId ?? null, id]);
    const updated: TaskCard = { ...existing, status: "inbox", routedTo: undefined, retryAfter, resumeSessionId };
    this.events.emit("event", { type: "task.moved", task: updated } satisfies BoardEvent);
    return updated;
  }

  async resetToInbox(id: string): Promise<TaskCard> {
    const existing = await this.get(id);
    if (!existing) throw new Error(`task not found: ${id}`);
    this.db.run("UPDATE tasks SET status = ?, routedTo = NULL WHERE id = ?", ["inbox", id]);
    const updated: TaskCard = { ...existing, status: "inbox", routedTo: undefined };
    this.events.emit("event", { type: "task.moved", task: updated } satisfies BoardEvent);
    return updated;
  }

  async archive(id: string): Promise<TaskCard[]> {
    const root = await this.get(id);
    if (!root) throw new Error(`task not found: ${id}`);

    // Downward parent->children traversal — the mirror image of
    // findLineageRoot's upward walk in board.html. Built from list()'s
    // full result rather than a recursive query since `tasks` has no
    // native tree support and boards are small enough this is cheap.
    const all = await this.list();
    const childrenByParent = new Map<string, TaskCard[]>();
    for (const t of all) {
      if (!t.parentTaskId) continue;
      const siblings = childrenByParent.get(t.parentTaskId) ?? [];
      siblings.push(t);
      childrenByParent.set(t.parentTaskId, siblings);
    }

    const subtree: TaskCard[] = [];
    const stack = [root];
    const seen = new Set<string>();
    while (stack.length) {
      const current = stack.pop()!;
      if (seen.has(current.id)) continue;
      seen.add(current.id);
      subtree.push(current);
      stack.push(...(childrenByParent.get(current.id) ?? []));
    }

    const archivedAt = new Date().toISOString();
    const touched: TaskCard[] = [];
    for (const task of subtree) {
      this.db.run("UPDATE tasks SET archivedAt = ? WHERE id = ?", [archivedAt, task.id]);
      touched.push({ ...task, archivedAt });
    }

    this.events.emit("event", { type: "task.archived", tasks: touched } satisfies BoardEvent);
    return touched;
  }

  async unarchive(id: string): Promise<TaskCard> {
    const existing = await this.get(id);
    if (!existing) throw new Error(`task not found: ${id}`);
    this.db.run("UPDATE tasks SET archivedAt = NULL WHERE id = ?", [id]);
    const updated: TaskCard = { ...existing, archivedAt: undefined };
    this.events.emit("event", { type: "task.unarchived", task: updated } satisfies BoardEvent);
    return updated;
  }

  async getLineage(reviewLineageId: string): Promise<TaskCard[]> {
    const rows = this.db.query("SELECT * FROM tasks WHERE reviewLineageId = ? ORDER BY rowid").all(reviewLineageId) as TaskRow[];
    return rows.map(rowToCard);
  }

  async recordDecision(decision: RoutingDecision): Promise<void> {
    this.db.run(
      "INSERT INTO routing_decisions (taskId, matchedTags, candidates, selected, confident, reason, strategy, decidedAt) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
      [
        decision.taskId,
        JSON.stringify(decision.matchedTags),
        JSON.stringify(decision.candidates),
        decision.selected,
        decision.confident ? 1 : 0,
        decision.reason,
        decision.strategy,
        decision.decidedAt,
      ],
    );
    // retryAfter cleared unconditionally here, not just for a task that
    // actually had one set — a task that scheduleRetry rescheduled and
    // is now routing again for real no longer has a pending retry, and
    // clearing an already-null column is a harmless no-op for every
    // other task.
    this.db.run("UPDATE tasks SET routedTo = ?, retryAfter = NULL WHERE id = ?", [decision.selected, decision.taskId]);
    this.events.emit("event", { type: "task.decided", decision } satisfies BoardEvent);
  }

  async getDecision(taskId: string): Promise<RoutingDecision | undefined> {
    const row = this.db
      .query("SELECT * FROM routing_decisions WHERE taskId = ? ORDER BY rowid DESC LIMIT 1")
      .get(taskId) as
      | { taskId: string; matchedTags: string; candidates: string; selected: string | null; confident: number; reason: string; strategy: RoutingDecision["strategy"]; decidedAt: string }
      | null;
    if (!row) return undefined;
    return {
      taskId: row.taskId,
      matchedTags: JSON.parse(row.matchedTags) as string[],
      candidates: JSON.parse(row.candidates) as RoutingDecision["candidates"],
      selected: row.selected,
      confident: row.confident === 1,
      reason: row.reason,
      strategy: row.strategy,
      decidedAt: row.decidedAt,
    };
  }

  async recordResult(input: TaskResult): Promise<void> {
    const result: TaskResult = { ...input, finishedAt: input.finishedAt ?? new Date().toISOString() };
    this.db.run(
      "INSERT INTO task_results (taskId, agentId, ok, summary, artifacts, worktree, actualCost, harnessId, subagents, verdict, reviewFeedback, mcpCalls, permissionDenials, reviewGrants, remoteSessionUrl, finishedAt, decision) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
      [
        result.taskId,
        result.agentId,
        result.ok ? 1 : 0,
        result.summary,
        result.artifacts ? JSON.stringify(result.artifacts) : null,
        result.worktree ? JSON.stringify(result.worktree) : null,
        result.actualCost ?? null,
        result.harnessId ?? null,
        result.subagents ? JSON.stringify(result.subagents) : null,
        result.verdict ?? null,
        result.reviewFeedback ?? null,
        result.mcpCalls ? JSON.stringify(result.mcpCalls) : null,
        result.permissionDenials?.length ? JSON.stringify(result.permissionDenials) : null,
        result.reviewGrants?.length ? JSON.stringify(result.reviewGrants) : null,
        result.remoteSessionUrl ?? null,
        result.finishedAt!,
        result.decision ? JSON.stringify(result.decision) : null,
      ],
    );
    // A finished run has used up whatever session it was resuming; a
    // 429 sets a fresh one right after this (finishResult ->
    // scheduleRetry), so this never loses one that is still needed.
    this.db.run("UPDATE tasks SET resumeSessionId = NULL WHERE id = ? AND resumeSessionId IS NOT NULL", [result.taskId]);
    this.events.emit("event", { type: "task.result", result } satisfies BoardEvent);
  }

  async getResult(taskId: string): Promise<TaskResult | undefined> {
    const row = this.db.query("SELECT * FROM task_results WHERE taskId = ? ORDER BY rowid DESC LIMIT 1").get(taskId) as {
      taskId: string;
      agentId: string;
      ok: number;
      summary: string;
      artifacts: string | null;
      worktree: string | null;
      actualCost: number | null;
      harnessId: string | null;
      subagents: string | null;
      verdict: TaskResult["verdict"] | null;
      reviewFeedback: string | null;
      mcpCalls: string | null;
      permissionDenials: string | null;
      reviewGrants: string | null;
      remoteSessionUrl: string | null;
      finishedAt: string | null;
      mergedSha: string | null;
      mergedAt: string | null;
      decision: string | null;
    } | null;
    if (!row) return undefined;
    return {
      taskId: row.taskId,
      agentId: row.agentId,
      ok: row.ok === 1,
      summary: row.summary,
      artifacts: row.artifacts ? (JSON.parse(row.artifacts) as string[]) : undefined,
      worktree: row.worktree ? (JSON.parse(row.worktree) as TaskResult["worktree"]) : undefined,
      actualCost: row.actualCost ?? undefined,
      harnessId: row.harnessId ?? undefined,
      subagents: row.subagents ? (JSON.parse(row.subagents) as TaskResult["subagents"]) : undefined,
      verdict: row.verdict ?? undefined,
      reviewFeedback: row.reviewFeedback ?? undefined,
      mcpCalls: row.mcpCalls ? (JSON.parse(row.mcpCalls) as TaskResult["mcpCalls"]) : undefined,
      permissionDenials: row.permissionDenials ? (JSON.parse(row.permissionDenials) as string[]) : undefined,
      ...(row.reviewGrants ? { reviewGrants: JSON.parse(row.reviewGrants) as string[] } : {}),
      ...(row.remoteSessionUrl ? { remoteSessionUrl: row.remoteSessionUrl } : {}),
      ...(row.mergedSha ? { mergedSha: row.mergedSha, mergedAt: row.mergedAt ?? undefined } : {}),
      ...(row.decision ? { decision: JSON.parse(row.decision) as TaskResult["decision"] } : {}),
      finishedAt: row.finishedAt ?? undefined,
    };
  }

  async recordMerge(taskId: string, sha: string): Promise<void> {
    const mergedAt = new Date().toISOString();
    // The latest result row, the one getResult reads.
    const changed = this.db.run(
      "UPDATE task_results SET mergedSha = ?, mergedAt = ? WHERE rowid = (SELECT rowid FROM task_results WHERE taskId = ? ORDER BY rowid DESC LIMIT 1)",
      [sha, mergedAt, taskId],
    );
    if (changed.changes === 0) throw new Error(`no result to record a merge on: ${taskId}`);
    const result = await this.getResult(taskId);
    if (result) this.events.emit("event", { type: "task.result", result } satisfies BoardEvent);
  }

  async listResultMeta(): Promise<Map<string, ResultMeta>> {
    // rowid order, so a later result for the same task overwrites an
    // earlier one: the map holds each task's latest, like getResult.
    const rows = this.db
      .query("SELECT taskId, agentId, ok, worktree, actualCost, harnessId, finishedAt FROM task_results ORDER BY rowid")
      .all() as { taskId: string; agentId: string; ok: number; worktree: string | null; actualCost: number | null; harnessId: string | null; finishedAt: string | null }[];
    const out = new Map<string, ResultMeta>();
    for (const r of rows) {
      out.set(r.taskId, {
        agentId: r.agentId,
        ok: r.ok === 1,
        worktreeBranch: r.worktree ? ((JSON.parse(r.worktree) as { branch?: string }).branch ?? undefined) : undefined,
        actualCost: r.actualCost ?? undefined,
        harnessId: r.harnessId ?? undefined,
        finishedAt: r.finishedAt ?? undefined,
      });
    }
    return out;
  }

  async recordOverride(taskId: string, routerPick: string, humanPick: string, actor?: string, reason?: string): Promise<void> {
    const recordedAt = new Date().toISOString();
    this.db.run(
      "INSERT INTO overrides (taskId, routerPick, humanPick, actor, reason, recordedAt) VALUES (?, ?, ?, ?, ?, ?)",
      [taskId, routerPick, humanPick, actor ?? null, reason ?? null, recordedAt],
    );
    this.events.emit("event", { type: "task.override", taskId, routerPick, humanPick, actor, reason, at: recordedAt } satisfies BoardEvent);
  }

  async delete(id: string): Promise<void> {
    const existing = await this.get(id);
    if (!existing) throw new Error(`task not found: ${id}`);
    this.db.run("DELETE FROM tasks WHERE id = ?", [id]);
    this.db.run("DELETE FROM routing_decisions WHERE taskId = ?", [id]);
    this.db.run("DELETE FROM task_results WHERE taskId = ?", [id]);
    this.db.run("DELETE FROM overrides WHERE taskId = ?", [id]);
    this.events.emit("event", { type: "task.deleted", taskId: id } satisfies BoardEvent);
  }
}
