// Workstreams and roles (docs/SDD-coordinator.md §3.1, §4.13; phase 3
// card 12).
//
// A workstream is one piece of team work (a feature, an epic) across one
// or more projects. Each project in it has a role saying how far Wissel
// may act by itself:
// - shadow: runs everything record-only;
// - follow: works to someone else's decisions;
// - decide: decides what its lists allow;
// - decide-over: also answers other coordinators.
// It also has the decisions it may take alone (decideAlone), those it must
// always ask about (mustAsk), and actions it must never take (never).
//
// Roles are policy. Only the owner changes one, and only with a confirm
// step: the first call says what would change, the second (confirm: true)
// changes it. Channel entries, PR comments and other coordinators never
// can, because the gate (card 14) reads roles from here and nowhere else.
// Every write bumps the policy revision (policy-revision.ts).
import type { Database } from "bun:sqlite";
import { randomUUID } from "node:crypto";
import { validateCron } from "../core/schedule-time.ts";

export const PROJECT_ROLES = ["shadow", "follow", "decide", "decide-over"] as const;
export type ProjectRole = (typeof PROJECT_ROLES)[number];
/** Decision cards (§4.4). */
export const DECISION_KINDS = ["plan-batch", "decide-default", "triage-red", "resolve-conflict", "read-owner-comments"] as const;
export type DecisionKind = (typeof DECISION_KINDS)[number];
/** What the executor can do (§4.3). */
export const ACTION_KINDS = [
  "card.start",
  "card.stop",
  "channel.post",
  "branch.push",
  "pr.open",
  "pr.arm",
  "pr.merge-forward",
  "ticket.transition",
  "ticket.comment",
  "chat.post",
  "owner.task",
  "host.pause",
  "host.resume",
  "host.restart-when-idle",
] as const;
export type ActionKind = (typeof ACTION_KINDS)[number];

export interface WorkstreamProject {
  projectId: string;
  role: ProjectRole;
  /** Display name of the person or agent who decides for a follow role. */
  decider?: string;
  decideAlone: DecisionKind[];
  mustAsk: (DecisionKind | ActionKind)[];
  never: ActionKind[];
}

export interface Workstream {
  id: string;
  name: string;
  ticket?: string;
  spec?: { repo: string; path: string };
  projects: WorkstreamProject[];
  channel?: { adapter: string; target: string };
  chat?: { adapter: string; channel: string };
  /** The owner's review doc (§4.4 read-owner-comments): read once a day
   *  for new comments, which a read-owner-comments decision answers. */
  reviewDoc?: { adapter: string; target: string };
  quietHours?: { start: string; end: string; timezone: string };
  digests?: { cron: string; timezone: string }[];
  /** How judgment runs (docs/SDD-coordinator-session.md §3, §4.6): in a
   *  coordinator session, or as decision cards. Unset is cards. */
  coordinator?: WorkstreamCoordinator;
  /** Set on a project's own coordinator (docs/SDD-project-coordinator.md
   *  §3): it has exactly that one project, is named after it, is made on
   *  the first open, at most one per project, and is never shown in the
   *  Workstreams list. Only ensureProjectHome sets it. */
  projectHome?: string;
  createdAt: string;
}

export const COORDINATOR_MODES = ["session", "cards"] as const;
export type CoordinatorMode = (typeof COORDINATOR_MODES)[number];
/** Where the session runs (docs/SDD-coordinator-tmux.md §3, §4.1): the
 *  headless stream-json process, or the interactive claude in tmux. */
export const COORDINATOR_HOSTS = ["stream", "tmux"] as const;
export type CoordinatorHostKind = (typeof COORDINATOR_HOSTS)[number];
export interface WorkstreamCoordinator {
  mode: CoordinatorMode;
  /** The session's daily spend cap in USD (default 5, reset at UTC midnight). */
  dailySpendUsd?: number;
  /** Unset is "stream". */
  host?: CoordinatorHostKind;
  /** A project coordinator's switch (docs/SDD-project-coordinator.md §3):
   *  set by POST /projects/:id/coordinator/open, cleared by .../stop. It
   *  is what keeps the session up. Not settable through PATCH. */
  wanted?: boolean;
}
/** The cap when the workstream sets none (§4.6). */
export const DEFAULT_DAILY_SPEND_USD = 5;
/** The highest cap a workstream may set. */
export const MAX_DAILY_SPEND_USD = 1000;

/** The workstream's coordinator mode: "cards" unless set to "session". */
export const coordinatorModeOf = (ws: Pick<Workstream, "coordinator">): CoordinatorMode => (ws.coordinator?.mode === "session" ? "session" : "cards");
/** The workstream's session host: "stream" unless set to "tmux". */
export const coordinatorHostOf = (ws: Pick<Workstream, "coordinator">): CoordinatorHostKind => (ws.coordinator?.host === "tmux" ? "tmux" : "stream");

/** The workstream's timezone, for its daily clock (the session's 04:00
 *  fresh start): its quiet hours', else its first digest's, else UTC. */
export const workstreamTimezone = (ws: Pick<Workstream, "quietHours" | "digests">): string => ws.quietHours?.timezone ?? ws.digests?.[0]?.timezone ?? "UTC";

export type WorkstreamInput = Omit<Workstream, "id" | "createdAt">;

const HHMM = /^([01]\d|2[0-3]):[0-5]\d$/;
const ADAPTER = /^[a-z][a-z0-9-]{0,39}$/;

function timezoneError(tz: unknown): string | undefined {
  if (typeof tz !== "string" || !tz) return "a timezone such as Europe/Madrid";
  try {
    new Intl.DateTimeFormat("en", { timeZone: tz });
    return undefined;
  } catch {
    return `"${tz}" is not a timezone`;
  }
}

function listOf<T extends string>(v: unknown, allowed: readonly string[], name: string): { ok: true; list: T[] } | { ok: false; error: string } {
  if (v === undefined) return { ok: true, list: [] };
  if (!Array.isArray(v) || !v.every((x) => typeof x === "string" && allowed.includes(x))) return { ok: false, error: `${name} must list any of: ${allowed.join(", ")}` };
  return { ok: true, list: [...new Set(v as T[])] };
}

/** One project entry, or why it is refused. */
export function workstreamProjectCheck(v: unknown, projectExists: (id: string) => boolean): { ok: true; project: WorkstreamProject } | { ok: false; error: string } {
  if (v === null || typeof v !== "object" || Array.isArray(v)) return { ok: false, error: "each project must be { projectId, role, decider?, decideAlone?, mustAsk?, never? }" };
  const p = v as Record<string, unknown>;
  const extra = Object.keys(p).find((k) => !["projectId", "role", "decider", "decideAlone", "mustAsk", "never"].includes(k));
  if (extra) return { ok: false, error: `unknown project field "${extra}"` };
  if (typeof p.projectId !== "string" || !projectExists(p.projectId)) return { ok: false, error: `no such project: ${JSON.stringify(p.projectId)}` };
  if (typeof p.role !== "string" || !(PROJECT_ROLES as readonly string[]).includes(p.role)) return { ok: false, error: `role must be one of: ${PROJECT_ROLES.join(", ")}` };
  if (p.decider !== undefined && (typeof p.decider !== "string" || !p.decider.trim() || p.decider.length > 100)) return { ok: false, error: "decider must be a name of at most 100 characters" };
  const alone = listOf<DecisionKind>(p.decideAlone, DECISION_KINDS, "decideAlone");
  if (!alone.ok) return alone;
  const ask = listOf<DecisionKind | ActionKind>(p.mustAsk, [...DECISION_KINDS, ...ACTION_KINDS], "mustAsk");
  if (!ask.ok) return ask;
  const never = listOf<ActionKind>(p.never, ACTION_KINDS, "never");
  if (!never.ok) return never;
  const clash = alone.list.find((k) => ask.list.includes(k));
  if (clash) return { ok: false, error: `${clash} can't be both decided alone and always asked` };
  return {
    ok: true,
    project: { projectId: p.projectId, role: p.role as ProjectRole, ...(p.decider ? { decider: (p.decider as string).trim() } : {}), decideAlone: alone.list, mustAsk: ask.list, never: never.list },
  };
}

/** What a projects change alters in what Wissel may do, in words: one
 *  line per project and field. Empty when only other fields change. */
export function workstreamPolicyChanges(before: WorkstreamProject[], after: WorkstreamProject[]): string[] {
  const out: string[] = [];
  const fields = ["role", "decider", "decideAlone", "mustAsk", "never"] as const;
  const show = (v: unknown) => (Array.isArray(v) ? `[${v.join(", ")}]` : v === undefined ? "none" : String(v));
  for (const p of after) {
    const old = before.find((b) => b.projectId === p.projectId);
    if (!old) {
      out.push(`project ${p.projectId.slice(0, 8)} added as ${p.role}`);
      continue;
    }
    for (const f of fields) if (JSON.stringify(old[f] ?? null) !== JSON.stringify(p[f] ?? null)) out.push(`${p.projectId.slice(0, 8)} ${f} ${show(old[f])} -> ${show(p[f])}`);
  }
  for (const b of before) if (!after.some((p) => p.projectId === b.projectId)) out.push(`project ${b.projectId.slice(0, 8)} removed`);
  return out;
}

/** A new workstream's body, or (with `partial`) a PATCH, checked. */
export function workstreamCheck(v: unknown, projectExists: (id: string) => boolean, partial = false): { ok: true; input: Partial<WorkstreamInput> } | { ok: false; error: string } {
  if (v === null || typeof v !== "object" || Array.isArray(v)) return { ok: false, error: "body must be a workstream object" };
  const w = v as Record<string, unknown>;
  const fields = ["name", "ticket", "spec", "projects", "channel", "chat", "reviewDoc", "quietHours", "digests", "coordinator"];
  const extra = Object.keys(w).find((k) => !fields.includes(k));
  if (extra) return { ok: false, error: `unknown workstream field "${extra}"; expected ${fields.join(", ")}` };
  const out: Partial<WorkstreamInput> = {};
  if ("name" in w || !partial) {
    if (typeof w.name !== "string" || !w.name.trim() || w.name.length > 100) return { ok: false, error: "name must be 1 to 100 characters" };
    out.name = w.name.trim();
  }
  if (w.ticket !== undefined) {
    if (typeof w.ticket !== "string" || !/^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/.test(w.ticket)) return { ok: false, error: "ticket must be a tracker key such as ABC-123" };
    out.ticket = w.ticket;
  }
  if (w.spec !== undefined) {
    const s = w.spec as Record<string, unknown> | null;
    if (!s || typeof s.repo !== "string" || !s.repo.startsWith("/") || typeof s.path !== "string" || !s.path || s.path.startsWith("/") || s.path.split("/").includes("..")) {
      return { ok: false, error: "spec must be { repo: a checkout path, path: a repo-relative file }" };
    }
    out.spec = { repo: s.repo, path: s.path };
  }
  if ("projects" in w || !partial) {
    if (!Array.isArray(w.projects) || w.projects.length > 20) return { ok: false, error: "projects must be a list of at most 20 projects" };
    const projects: WorkstreamProject[] = [];
    for (const p of w.projects) {
      const c = workstreamProjectCheck(p, projectExists);
      if (!c.ok) return c;
      if (projects.some((q) => q.projectId === c.project.projectId)) return { ok: false, error: `project ${c.project.projectId} is listed twice` };
      projects.push(c.project);
    }
    out.projects = projects;
  }
  for (const [key, inner] of [
    ["channel", "target"],
    ["chat", "channel"],
    ["reviewDoc", "target"],
  ] as const) {
    if (w[key] === undefined) continue;
    const c = w[key] as Record<string, unknown> | null;
    if (!c || typeof c.adapter !== "string" || !ADAPTER.test(c.adapter) || typeof c[inner] !== "string" || !(c[inner] as string).trim() || (c[inner] as string).length > 500) {
      return { ok: false, error: `${key} must be { adapter: a lower-case name, ${inner}: text }` };
    }
    (out as Record<string, unknown>)[key] = { adapter: c.adapter, [inner]: (c[inner] as string).trim() };
  }
  if (w.quietHours !== undefined) {
    const q = w.quietHours as Record<string, unknown> | null;
    if (!q || typeof q.start !== "string" || !HHMM.test(q.start) || typeof q.end !== "string" || !HHMM.test(q.end)) return { ok: false, error: 'quietHours must be { start: "22:00", end: "07:00", timezone }' };
    const tz = timezoneError(q.timezone);
    if (tz) return { ok: false, error: `quietHours.timezone must be ${tz}` };
    out.quietHours = { start: q.start, end: q.end, timezone: q.timezone as string };
  }
  if (w.digests !== undefined) {
    if (!Array.isArray(w.digests) || w.digests.length > 5) return { ok: false, error: "digests must be a list of at most 5 { cron, timezone }" };
    const digests: { cron: string; timezone: string }[] = [];
    for (const d of w.digests as Array<Record<string, unknown>>) {
      const c = validateCron(d?.cron);
      if (!c.ok) return { ok: false, error: `digests: ${c.error}` };
      const tz = timezoneError(d.timezone);
      if (tz) return { ok: false, error: `digests.timezone must be ${tz}` };
      digests.push({ cron: (d.cron as string).trim(), timezone: d.timezone as string });
    }
    out.digests = digests;
  }
  if (w.coordinator !== undefined) {
    const c = w.coordinator as Record<string, unknown> | null;
    const shape = `coordinator must be { mode: "session" or "cards"${partial ? " (optional in a PATCH)" : ""}, dailySpendUsd?: a number above 0, at most ${MAX_DAILY_SPEND_USD}, host?: "stream" or "tmux" }`;
    if (!c || typeof c !== "object" || Array.isArray(c) || Object.keys(c).some((k) => k !== "mode" && k !== "dailySpendUsd" && k !== "host")) return { ok: false, error: shape };
    // A PATCH may change the host or the cap alone; the store keeps the rest.
    if ((c.mode !== undefined || !partial) && (typeof c.mode !== "string" || !(COORDINATOR_MODES as readonly string[]).includes(c.mode))) return { ok: false, error: shape };
    if (partial && c.mode === undefined && c.dailySpendUsd === undefined && c.host === undefined) return { ok: false, error: shape };
    if (c.dailySpendUsd !== undefined && (typeof c.dailySpendUsd !== "number" || !Number.isFinite(c.dailySpendUsd) || c.dailySpendUsd <= 0 || c.dailySpendUsd > MAX_DAILY_SPEND_USD)) return { ok: false, error: shape };
    if (c.host !== undefined && (typeof c.host !== "string" || !(COORDINATOR_HOSTS as readonly string[]).includes(c.host))) return { ok: false, error: shape };
    // Without a mode (a PATCH only), the type's mode is filled in by update().
    out.coordinator = { ...(c.mode !== undefined ? { mode: c.mode as CoordinatorMode } : {}), ...(c.dailySpendUsd !== undefined ? { dailySpendUsd: c.dailySpendUsd as number } : {}), ...(c.host !== undefined ? { host: c.host as CoordinatorHostKind } : {}) } as WorkstreamCoordinator;
  }
  return { ok: true, input: out };
}

interface Row {
  id: string;
  body: string;
  createdAt: string;
}

export class WorkstreamStore {
  constructor(
    private readonly db: Database,
    private readonly clock: () => Date = () => new Date(),
  ) {
    db.run("CREATE TABLE IF NOT EXISTS workstreams (id TEXT PRIMARY KEY, body TEXT NOT NULL, createdAt TEXT NOT NULL);");
  }

  list(): Workstream[] {
    return (this.db.query("SELECT * FROM workstreams ORDER BY createdAt, rowid").all() as Row[]).map(toWorkstream);
  }

  get(id: string): Workstream | undefined {
    const r = this.db.query("SELECT * FROM workstreams WHERE id = ?").get(id) as Row | null;
    return r ? toWorkstream(r) : undefined;
  }

  /** The workstreams the Workstreams list shows: all but the projects'
   *  own coordinators. */
  listShown(): Workstream[] {
    return this.list().filter((w) => !w.projectHome);
  }

  /** The workstream a project belongs to (a project is in at most one).
   *  A project's own coordinator is not counted: see projectHomeOf. */
  forProject(projectId: string): Workstream | undefined {
    return this.listShown().find((w) => w.projects.some((p) => p.projectId === projectId));
  }

  /** The project's own coordinator workstream, if it has been made. */
  projectHomeOf(projectId: string): Workstream | undefined {
    return this.list().find((w) => w.projectHome === projectId);
  }

  /**
   * The project's own coordinator workstream, made on the first call
   * (docs/SDD-project-coordinator.md §3): exactly that one project, named
   * after it, session mode on the tmux host. Its policy carries over from
   * the project's one workstream with only that project, when there is
   * exactly one; otherwise role decide with nothing decided alone.
   * `carriedFrom` is that workstream's id, when made from one (§4.7: its
   * session is stopped; the workstream itself is kept and still listed).
   */
  ensureProjectHome(project: { id: string; name: string }): { workstream: Workstream; created: boolean; carriedFrom?: string } {
    const had = this.projectHomeOf(project.id);
    if (had) return { workstream: had, created: false };
    const single = this.listShown().filter((w) => w.projects.length === 1 && w.projects[0]!.projectId === project.id);
    const from = single.length === 1 ? single[0]!.projects[0]! : undefined;
    const entry: WorkstreamProject = from
      ? { projectId: project.id, role: from.role, ...(from.decider ? { decider: from.decider } : {}), decideAlone: [...from.decideAlone], mustAsk: [...from.mustAsk], never: [...from.never] }
      : { projectId: project.id, role: "decide", decideAlone: [], mustAsk: [], never: [] };
    const ws: Workstream = {
      id: randomUUID(),
      name: (project.name.trim() || project.id).slice(0, 100),
      projects: [entry],
      coordinator: { mode: "session", host: "tmux", wanted: false },
      projectHome: project.id,
      createdAt: this.clock().toISOString(),
    };
    this.db.run("INSERT INTO workstreams (id, body, createdAt) VALUES (?, ?, ?)", [ws.id, JSON.stringify(bodyOf(ws)), ws.createdAt]);
    return { workstream: ws, created: true, ...(from ? { carriedFrom: single[0]!.id } : {}) };
  }

  /** Sets or clears a workstream's coordinator.wanted, keeping the rest. */
  setWanted(id: string, wanted: boolean): Workstream | undefined {
    const ws = this.get(id);
    if (!ws) return undefined;
    const next: Workstream = { ...ws, coordinator: { mode: ws.coordinator?.mode ?? "session", ...ws.coordinator, wanted } };
    this.db.run("UPDATE workstreams SET body = ? WHERE id = ?", [JSON.stringify(bodyOf(next)), id]);
    return next;
  }

  /** A project already in another workstream, or undefined. A project's
   *  own coordinator doesn't count (forProject leaves it out). */
  private conflict(projects: WorkstreamProject[], exceptId?: string): string | undefined {
    for (const p of projects) {
      const other = this.forProject(p.projectId);
      if (other && other.id !== exceptId) return `project ${p.projectId} is already in workstream "${other.name}"`;
    }
    return undefined;
  }

  create(input: WorkstreamInput): { ok: true; workstream: Workstream } | { ok: false; error: string } {
    const clash = this.conflict(input.projects);
    if (clash) return { ok: false, error: clash };
    const ws: Workstream = { ...input, id: randomUUID(), createdAt: this.clock().toISOString() };
    this.db.run("INSERT INTO workstreams (id, body, createdAt) VALUES (?, ?, ?)", [ws.id, JSON.stringify(bodyOf(ws)), ws.createdAt]);
    return { ok: true, workstream: ws };
  }

  /** Edits anything but an existing project's role: that goes through
   *  setRole. Projects may be added (with their role) or removed, except
   *  on a project's own coordinator. coordinator.wanted is kept. */
  update(id: string, patch: Partial<WorkstreamInput>): { ok: true; workstream: Workstream } | { ok: false; status: 404 | 400 | 409; error: string } {
    const ws = this.get(id);
    if (!ws) return { ok: false, status: 404, error: "no such workstream" };
    if (patch.projects) {
      // A project's own coordinator keeps exactly its one project.
      if (ws.projectHome && (patch.projects.length !== 1 || patch.projects[0]!.projectId !== ws.projectHome)) return { ok: false, status: 400, error: `this is project ${ws.projectHome}'s own coordinator: its projects stay exactly that one project` };
      for (const p of patch.projects) {
        const before = ws.projects.find((q) => q.projectId === p.projectId);
        if (before && before.role !== p.role) return { ok: false, status: 409, error: `the role of project ${p.projectId} changes only through POST /workstreams/${id}/projects/${p.projectId}/role, with a confirm step` };
      }
      const clash = this.conflict(patch.projects, id);
      if (clash) return { ok: false, status: 409, error: clash };
    }
    const next: Workstream = { ...ws, ...patch };
    // {coordinator: {mode}} keeps a cap and a host already set, and
    // {coordinator: {host}} the mode (cards when none was set).
    if (patch.coordinator) next.coordinator = { ...ws.coordinator, ...patch.coordinator, mode: patch.coordinator.mode ?? ws.coordinator?.mode ?? "cards" };
    this.db.run("UPDATE workstreams SET body = ? WHERE id = ?", [JSON.stringify(bodyOf(next)), id]);
    return { ok: true, workstream: next };
  }

  delete(id: string): boolean {
    return this.db.run("DELETE FROM workstreams WHERE id = ?", [id]).changes > 0;
  }

  /** The owner changes a project's role. Without `confirm` nothing
   *  changes: the answer says what would. */
  setRole(id: string, projectId: string, role: unknown, confirm: unknown): { ok: true; changed: boolean; from: ProjectRole; to: ProjectRole; workstream: Workstream } | { ok: false; status: 400 | 404; error: string } {
    const ws = this.get(id);
    if (!ws) return { ok: false, status: 404, error: "no such workstream" };
    const entry = ws.projects.find((p) => p.projectId === projectId);
    if (!entry) return { ok: false, status: 404, error: `project ${projectId} is not in this workstream` };
    if (typeof role !== "string" || !(PROJECT_ROLES as readonly string[]).includes(role)) return { ok: false, status: 400, error: `role must be one of: ${PROJECT_ROLES.join(", ")}` };
    const to = role as ProjectRole;
    if (confirm !== true || entry.role === to) return { ok: true, changed: false, from: entry.role, to, workstream: ws };
    const next: Workstream = { ...ws, projects: ws.projects.map((p) => (p.projectId === projectId ? { ...p, role: to } : p)) };
    this.db.run("UPDATE workstreams SET body = ? WHERE id = ?", [JSON.stringify(bodyOf(next)), id]);
    return { ok: true, changed: true, from: entry.role, to, workstream: next };
  }
}

function bodyOf(ws: Workstream): WorkstreamInput {
  const { id: _id, createdAt: _c, ...rest } = ws;
  return rest;
}

function toWorkstream(r: Row): Workstream {
  return { id: r.id, createdAt: r.createdAt, ...(JSON.parse(r.body) as WorkstreamInput) };
}
