// The coordinator window's data (docs/SDD-coordinator.md §4.14): one
// workstream's state, read from the routes the coordinator cards added,
// and the writes it makes, each through the server's own confirm step
// where the server asks for one (roles, duties, Shadow).

export type ProjectRole = "shadow" | "follow" | "decide" | "decide-over";

export interface WorkstreamProject {
  projectId: string;
  role: ProjectRole;
  decider?: string;
  decideAlone: string[];
  mustAsk: string[];
  never: string[];
}

export interface Workstream {
  id: string;
  name: string;
  ticket?: string;
  projects: WorkstreamProject[];
  channel?: { adapter: string; target: string };
  chat?: { adapter: string; channel: string };
  quietHours?: { start: string; end: string; timezone: string };
  digests?: { cron: string; timezone: string }[];
  /** docs/SDD-coordinator-session.md §3: how judgment runs. Unset is cards. */
  coordinator?: { mode: CoordinatorMode; dailySpendUsd?: number; host?: SessionHost; wanted?: boolean };
  /** docs/SDD-project-coordinator.md §3: set on a project's own coordinator. */
  projectHome?: string;
}

export interface Decision {
  id: string;
  text: string;
  alternative: string;
  lean?: string;
  by: string;
  status: "taken" | "flipped";
  at: string;
}

export interface OwnerTaskInfo {
  id: string;
  title: string;
  why: string;
  steps: string[];
  status: "open" | "done" | "dismissed";
  check?: string[];
  lastCheck?: { ok: boolean; output: string };
  createdAt?: string;
  closedAt?: string;
}

export interface InboxEventInfo {
  id: string;
  source: string;
  kind: string;
  payload: unknown;
  receivedAt: string;
  outcome?: string;
  untrusted: boolean;
}

export interface DutyInfo {
  duty: string;
  owner: "external" | "wissel";
}

export interface ChannelRow {
  id: string;
  message: { kind: string; text: string };
  status: "pending" | "posted" | "failed";
  queuedAt: string;
}

export interface GateRecordInfo {
  id: string;
  action: { kind: string; message?: string; decisionKind?: string };
  verdict: string;
  rule: string;
  mode: "live" | "shadow";
  at: string;
}

/** A card that hasn't started: it starts at `startsAt` unless held. */
export interface PlannedInfo {
  id: string;
  key?: string;
  title: string;
  startsAt?: string;
  held: boolean;
}

export interface WindowData {
  ws: Workstream;
  plans: PlannedInfo[];
  decisions: Decision[];
  ownerTasks: OwnerTaskInfo[];
  inbox: InboxEventInfo[];
  duties: DutyInfo[];
  channel: ChannelRow[];
  gateLog: GateRecordInfo[];
  shadow: boolean;
}

async function get<T>(path: string): Promise<T> {
  const res = await fetch(path, { headers: { accept: "application/json" } });
  if (!res.ok) throw new Error(`${path}: HTTP ${res.status}`);
  return (await res.json()) as T;
}

export const fetchWorkstreams = () => get<Workstream[]>("/workstreams");

/** Everything the window shows for one workstream. */
export async function fetchWindow(id: string): Promise<WindowData> {
  const w = encodeURIComponent(id);
  const [ws, plans, decisions, ownerTasks, inbox, duties, channel, gateLog, shadow] = await Promise.all([
    get<Workstream>(`/workstreams/${w}`),
    get<PlannedInfo[]>(`/workstreams/${w}/plans`).catch(() => []),
    get<Decision[]>(`/workstreams/${w}/decisions`),
    get<OwnerTaskInfo[]>("/owner-tasks?status=open"),
    get<InboxEventInfo[]>(`/workstreams/${w}/inbox?limit=100`),
    get<DutyInfo[]>(`/workstreams/${w}/duties`),
    get<ChannelRow[]>(`/workstreams/${w}/channel`),
    get<GateRecordInfo[]>(`/workstreams/${w}/gate-log?limit=100`),
    get<{ on: boolean }>("/admin/shadow").then((s) => s.on, () => false),
  ]);
  return { ws, plans, decisions, ownerTasks, inbox, duties, channel, gateLog, shadow };
}

/** A write's answer: done, a confirm step the server asks for (its own
 *  words, shown before anything changes), or why it was refused. */
export type WriteResult = { kind: "done"; body: unknown } | { kind: "confirm"; message: string } | { kind: "error"; message: string };

export async function post(path: string, body?: unknown, method: "POST" | "PATCH" = "POST"): Promise<WriteResult> {
  const res = await fetch(path, { method, headers: { "content-type": "application/json" }, ...(body !== undefined ? { body: JSON.stringify(body) } : {}) });
  let data: Record<string, unknown> = {};
  try {
    data = (await res.json()) as Record<string, unknown>;
  } catch {
    // no body
  }
  if (res.status === 409 && data.confirmRequired) return { kind: "confirm", message: String(data.message ?? "Confirm this change") };
  if (!res.ok) return { kind: "error", message: String(data.error ?? `HTTP ${res.status}`) };
  return { kind: "done", body: data };
}

// ---------------------------------------------------------------------------
// The coordinator session (docs/SDD-coordinator-session.md §3, §4.4, §4.5).

export type SessionState = "stopped" | "starting" | "live" | "idle" | "failed";
export type CoordinatorMode = "session" | "cards";
/** Where the session runs (docs/SDD-coordinator-tmux.md §3): headless on
 *  pipes, or an interactive claude in tmux. Unset is "stream". */
export type SessionHost = "stream" | "tmux";

/** Which judgment runs now, and why cards when they do (§4.6). */
export type Judgment = { runsOn: "session" } | { runsOn: "cards"; reason: string };

export interface SessionRow {
  workstreamId: string;
  sessionId?: string;
  state: SessionState;
  remoteSessionUrl?: string;
  startedAt?: string;
  lastTurnAt?: string;
  spendTodayUsd: number;
  contextTokens?: number;
  lastError?: string;
  spendDay?: string;
  capDay?: string;
  briefedAt?: string;
  /** docs/SDD-coordinator-tmux.md §3: the host it last ran on, and for
   *  tmux the session's name. */
  host?: SessionHost;
  tmuxSession?: string;
  busy?: boolean;
}

export type TranscriptKind = "event" | "owner" | "assistant" | "tool-call" | "tool-result" | "gate" | "system" | "result" | "terminal";

export interface TranscriptEntry {
  seq: number;
  workstreamId: string;
  at: string;
  kind: TranscriptKind;
  text: string;
  data?: unknown;
}

export interface SessionData {
  row: SessionRow;
  entries: TranscriptEntry[];
  judgment?: Judgment;
  /** For the tmux host, the line that attaches a terminal to it
   *  (docs/SDD-coordinator-tmux.md §4.5): `tmux -L wissel attach -t ...`. */
  attach?: string;
}

/** The daily cap when the workstream sets none (§4.6). */
export const DEFAULT_DAILY_SPEND_USD = 5;
/** The model's context window the header measures context use against. */
export const CONTEXT_WINDOW_TOKENS = 200_000;

/** The row and the last 200 entries, or undefined on a board with no
 *  session host (the route is 404 there). */
export async function fetchSession(id: string): Promise<SessionData | undefined> {
  const res = await fetch(`/workstreams/${encodeURIComponent(id)}/session`, { headers: { accept: "application/json" } });
  if (res.status === 404) return undefined;
  if (!res.ok) throw new Error(`session: HTTP ${res.status}`);
  return (await res.json()) as SessionData;
}

/** POST .../session/start, /stop or /restart: the row as it is after. */
export const sessionControl = (id: string, what: "start" | "stop" | "restart") => post(`/workstreams/${encodeURIComponent(id)}/session/${what}`);

/** PATCH /workstreams/:id {coordinator: {mode}}: a policy revision
 *  (policy.edit). The server keeps a cap already set. */
export const setCoordinatorMode = (id: string, mode: CoordinatorMode) => post(`/workstreams/${encodeURIComponent(id)}`, { coordinator: { mode } }, "PATCH");

/** PATCH /workstreams/:id {coordinator: {host}} (docs/SDD-coordinator-tmux.md
 *  §5): policy.edit, a policy revision. The server keeps the mode, and a
 *  running session moves to the new host. */
export const setCoordinatorHost = (id: string, host: SessionHost) => post(`/workstreams/${encodeURIComponent(id)}`, { coordinator: { host } }, "PATCH");

/** The workstream's host: "stream" unless set to "tmux". */
export const sessionHostOf = (ws: Workstream): SessionHost => (ws.coordinator?.host === "tmux" ? "tmux" : "stream");

/** Whether the window shows the Terminal tab (docs/SDD-coordinator-tmux.md
 *  §4.7): the workstream's session is set to the tmux host, or a tmux
 *  session of it is still running after a switch back. Never without a
 *  session host, never in mode cards. */
export function usesTmux(ws: Workstream, session: SessionData | undefined): boolean {
  if (!usesSession(ws, session)) return false;
  if (sessionHostOf(ws) === "tmux") return true;
  const row = session!.row;
  return row.host === "tmux" && row.state !== "stopped" && row.state !== "failed";
}

/** The line saying which judgment runs (§4.6). */
export function judgmentLine(j: Judgment): string {
  return j.runsOn === "session" ? "Judgment runs in the coordinator session." : `Judgment runs as decision cards: ${j.reason}.`;
}

/** POST .../session/messages: a turn marked as the owner's. */
export const sendSessionMessage = (id: string, text: string) => post(`/workstreams/${encodeURIComponent(id)}/session/messages`, { text });

/** The SSE URL that follows the transcript from after `seq`. */
export const sessionStreamUrl = (id: string, after: number) => `/workstreams/${encodeURIComponent(id)}/session/stream?after=${after}`;

/** The newest seq in a list of entries, 0 for none. */
export const lastSeq = (entries: TranscriptEntry[]) => entries.reduce((m, e) => Math.max(m, e.seq), 0);

/** Adds new entries in seq order, dropping any already held. */
export function mergeEntries(have: TranscriptEntry[], more: TranscriptEntry[]): TranscriptEntry[] {
  const seen = new Set(have.map((e) => e.seq));
  const add = more.filter((e) => !seen.has(e.seq) && (seen.add(e.seq), true));
  if (add.length === 0) return have;
  return [...have, ...add].sort((a, b) => a.seq - b.seq);
}

/** The EventSource the follower opens; tests pass their own. */
export type EventSourceLike = { onmessage: ((ev: { data: string }) => void) | null; onerror: ((ev: unknown) => void) | null; addEventListener(type: string, fn: (ev: { data: string }) => void): void; close(): void };

/**
 * Follows a session's transcript from after `seq`: each new entry, and
 * each state change of the row. If the stream drops, it reopens from the
 * last seq it saw, so nothing is missed or shown twice. Returns a stop.
 */
export function followSession(
  id: string,
  after: number,
  on: { entry: (e: TranscriptEntry) => void; state: (row: SessionRow) => void },
  open: (url: string) => EventSourceLike = (url) => new EventSource(url) as unknown as EventSourceLike,
  retryMs = 2000,
): () => void {
  let last = after;
  let stopped = false;
  let source: EventSourceLike | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const connect = () => {
    if (stopped) return;
    const s = open(sessionStreamUrl(id, last));
    source = s;
    s.onmessage = (ev) => {
      let e: TranscriptEntry;
      try {
        e = JSON.parse(ev.data) as TranscriptEntry;
      } catch {
        return;
      }
      if (typeof e.seq !== "number" || e.seq <= last) return;
      last = e.seq;
      on.entry(e);
    };
    s.addEventListener("state", (ev) => {
      try {
        on.state(JSON.parse(ev.data) as SessionRow);
      } catch {
        // a garbled state line is skipped
      }
    });
    s.onerror = () => {
      s.close();
      if (source !== s || stopped) return;
      timer = setTimeout(connect, retryMs);
    };
  };
  connect();
  return () => {
    stopped = true;
    if (timer) clearTimeout(timer);
    source?.close();
  };
}

/** Whether the Conversation tab is the session's chat: the workstream's
 *  mode is `session` on a board with a session host (§4.5). In mode
 *  `cards` the tab is today's. */
export function usesSession(ws: Workstream, session: SessionData | undefined): boolean {
  return session !== undefined && ws.coordinator?.mode === "session";
}

/** A gate verdict as the chip shows it (§4.5). */
export type GateChip = "allowed" | "asked" | "queued" | "denied";
const CHIPS = new Set<string>(["allowed", "asked", "queued", "denied"]);

/** One row of the chat. Tool calls fold their result and gate verdict in;
 *  results and gate entries don't stand alone unless their call is gone. */
export type ChatItem =
  | { kind: "assistant"; seq: number; at: string; text: string }
  | { kind: "owner"; seq: number; at: string; text: string }
  | { kind: "event"; seq: number; at: string; text: string }
  | { kind: "system"; seq: number; at: string; text: string }
  | { kind: "tool"; seq: number; at: string; name: string; text: string; input?: unknown; result?: string; isError?: boolean; verdict?: GateChip; rule?: string };

const dataOf = (e: TranscriptEntry) => (e.data && typeof e.data === "object" ? (e.data as Record<string, unknown>) : {});

/** A tool's short name: `mcp__wissel__note` is `note`. */
export const toolName = (name: string) => (name.startsWith("mcp__wissel__") ? name.slice("mcp__wissel__".length) : name);

export function chatItems(entries: TranscriptEntry[]): ChatItem[] {
  const out: ChatItem[] = [];
  const tools = new Map<string, Extract<ChatItem, { kind: "tool" }>>();
  for (const e of entries) {
    const d = dataOf(e);
    const toolUseId = typeof d.toolUseId === "string" && d.toolUseId ? d.toolUseId : undefined;
    switch (e.kind) {
      case "assistant":
      case "owner":
      case "event":
        out.push({ kind: e.kind, seq: e.seq, at: e.at, text: e.text });
        break;
      case "system":
      case "terminal":
        // Someone attaching or detaching shows as a system line.
        out.push({ kind: "system", seq: e.seq, at: e.at, text: e.text });
        break;
      case "tool-call": {
        const name = toolName(typeof d.name === "string" ? d.name : e.text);
        const item: Extract<ChatItem, { kind: "tool" }> = { kind: "tool", seq: e.seq, at: e.at, name, text: e.text, ...(d.input !== undefined ? { input: d.input } : {}) };
        if (toolUseId) tools.set(toolUseId, item);
        out.push(item);
        break;
      }
      case "tool-result": {
        const call = toolUseId ? tools.get(toolUseId) : undefined;
        if (call) {
          call.result = e.text;
          if (d.isError === true) call.isError = true;
        }
        break;
      }
      case "gate": {
        const call = toolUseId ? tools.get(toolUseId) : undefined;
        if (call && CHIPS.has(e.text)) {
          call.verdict = e.text as GateChip;
          if (typeof d.rule === "string") call.rule = d.rule;
        }
        break;
      }
      case "result":
        // A turn's end feeds the header's spend; only a failed turn shows.
        if (d.isError === true) out.push({ kind: "system", seq: e.seq, at: e.at, text: e.text });
        break;
    }
  }
  return out;
}

/** The header's spend and context line. */
export function sessionUsage(row: SessionRow, capUsd: number): string {
  const spend = `$${row.spendTodayUsd.toFixed(2)} of $${capUsd.toFixed(2)} today`;
  if (row.contextTokens === undefined) return spend;
  const pct = Math.round((row.contextTokens / CONTEXT_WINDOW_TOKENS) * 100);
  return `${spend} · context ${Math.round(row.contextTokens / 1000)}k of ${CONTEXT_WINDOW_TOKENS / 1000}k (${pct}%)`;
}

// ---------------------------------------------------------------------------
// A project's own coordinator (docs/SDD-project-coordinator.md §4.3, §5).

/** POST /projects/:id/coordinator/open's answer: the project's workstream,
 *  its session row, and why the start was refused when it was. */
export interface OpenedCoordinator {
  workstreamId: string;
  row?: SessionRow;
  startError?: string;
  keepAlive?: KeepAliveInfo;
}

/** The one-time setup (§4.6): the folder claude must trust, and the exact
 *  command that opens claude there so the owner can accept its prompt. */
export interface TrustSetup {
  folder: string;
  command: string;
}

/** Keep-alive as the open route reports it (§4.2): why it leaves the
 *  session down, if it does. */
export interface KeepAliveInfo {
  wanted: boolean;
  failures: number;
  skipped?: { reason: string; text: string; trust?: TrustSetup };
  retryAt?: string;
  lastError?: string;
}

/** The setup card's command when claude doesn't trust the coordinator's
 *  folder yet, else none. Claude Code has no supported way to trust a
 *  folder without its prompt, so this is a one-time hand step. */
export const trustSetupOf = (k: KeepAliveInfo | undefined): TrustSetup | undefined => (k?.skipped?.reason === "untrusted" ? k.skipped.trust : undefined);

/** Makes the project's coordinator if needed, sets `wanted` and starts its
 *  session when it isn't up. */
export const openProjectCoordinator = (projectId: string) => post(`/projects/${encodeURIComponent(projectId)}/coordinator/open`);

/** Clears `wanted` and stops the session. */
export const stopProjectCoordinator = (projectId: string) => post(`/projects/${encodeURIComponent(projectId)}/coordinator/stop`);

/** PATCH /workstreams/:id {coordinator: {dailySpendUsd}}: the daily cap. */
export const setDailyCap = (id: string, dailySpendUsd: number) => post(`/workstreams/${encodeURIComponent(id)}`, { coordinator: { dailySpendUsd } }, "PATCH");

/** What a project may do without its role: the decider and the lists. */
export interface PolicyLists {
  decider?: string;
  decideAlone: string[];
  mustAsk: string[];
  never: string[];
}

/** PATCH /workstreams/:id {projects} with one project's lists and decider
 *  changed, the rest as they are. The server asks to confirm first; send
 *  again with `confirm` to apply. */
export function setPolicyLists(ws: Workstream, projectId: string, lists: PolicyLists, confirm = false): Promise<WriteResult> {
  const projects = ws.projects.map((p) => {
    if (p.projectId !== projectId) return p;
    return { projectId: p.projectId, role: p.role, decideAlone: lists.decideAlone, mustAsk: lists.mustAsk, never: lists.never, ...(lists.decider ? { decider: lists.decider } : {}) };
  });
  return post(`/workstreams/${encodeURIComponent(ws.id)}`, { projects, ...(confirm ? { confirm: true } : {}) }, "PATCH");
}

/** A comma- or line-separated list, trimmed, without blanks. */
export const splitList = (text: string) =>
  text
    .split(/[,\n]/)
    .map((s) => s.trim())
    .filter(Boolean);

/** Whether the session takes a message now; otherwise it waits in the inbox. */
export const sessionUp = (row: SessionRow | undefined) => row?.state === "live" || row?.state === "idle";

/** The title line's dot: ● live, ◐ starting or paused at the cap, ○ stopped. */
export type PaneDot = "live" | "starting" | "paused" | "stopped";

/** The title line's status (§4.3): the dot and its word. `today` is the
 *  UTC day (YYYY-MM-DD); a session stopped by the cap today is paused. */
export function paneStatus(row: SessionRow | undefined, today: string): { dot: PaneDot; word: string } {
  if (row && row.state === "stopped" && row.capDay === today) return { dot: "paused", word: "paused until tomorrow: spend cap" };
  if (row?.state === "live" || row?.state === "idle") return { dot: "live", word: "live" };
  if (row?.state === "starting") return { dot: "starting", word: "starting" };
  return { dot: "stopped", word: "stopped" };
}

/** GET /projects/:id/coordinator: the project's workstream and its session
 *  row, both absent before the first open. */
export interface ProjectCoordinatorInfo {
  workstreamId?: string;
  row?: SessionRow;
}

export const fetchProjectCoordinator = (projectId: string) => get<ProjectCoordinatorInfo>(`/projects/${encodeURIComponent(projectId)}/coordinator`);

/** The Coordinator button's dot glyph (§4.1): ● live, ○ off, ◐ starting or
 *  paused at the cap. */
export const DOT_GLYPH: Record<PaneDot, string> = { live: "●", starting: "◐", paused: "◐", stopped: "○" };

/** The Coordinator button's dot and its word, from GET
 *  /projects/:id/coordinator. No coordinator yet, or no answer, is off. */
export function coordinatorButtonDot(info: ProjectCoordinatorInfo | undefined, today: string): { dot: PaneDot; glyph: string; word: string } {
  const { dot } = paneStatus(info?.row, today);
  const word = dot === "stopped" ? "off" : dot === "paused" ? "paused at the spend cap" : dot;
  return { dot, glyph: DOT_GLYPH[dot], word };
}

/** The one problem line under the title (§4.3), or none: a refused start,
 *  a failed session, or one that stopped with an error while wanted (a
 *  crash, waiting for its backoff). The cap is in the status word, and a
 *  session stopped from ⋯ Stop has no problem. */
export function paneProblem(ws: Workstream | undefined, row: SessionRow | undefined, startError: string | undefined, today: string): string | undefined {
  if (startError) return startError;
  if (!row || paneStatus(row, today).dot === "paused") return undefined;
  if (row.state === "failed") return row.lastError ?? "The session failed.";
  if (row.state === "stopped" && row.lastError && ws?.coordinator?.wanted) return row.lastError;
  return undefined;
}

// ---------------------------------------------------------------------------
// Actions in the chat (docs/SDD-project-coordinator.md §4.4): planned
// cards, owner tasks and gate questions, and cards that need the owner,
// each a chat item at the time it happened, with its buttons until it is
// done and its outcome after.

/** A board card as GET /tasks gives it, with only what the chat reads. */
export interface CardInfo {
  id: string;
  key?: string;
  title: string;
  status: string;
  workstreamId?: string;
  archivedAt?: string;
  needsYou?: { kind: string; line: string; why?: string; action: { label: string; href: string; method: "GET" | "POST" } };
}

export type ChatAction =
  | { kind: "planned"; id: string; at: string; key?: string; title: string; startsAt?: string; outcome?: string }
  | { kind: "owner-task"; id: string; at: string; title: string; firstLine: string; choices?: string[]; outcome?: string }
  | { kind: "needs-owner"; id: string; at: string; key?: string; title: string; line: string; close?: string; run?: string; outcome?: string };

/** What a button on a chat item asks for. */
export type ChatActionVerb = "start" | "hold" | "done" | "dismiss" | "choose" | "close" | "run";

/** One item's key, for outcomes the owner gave in this view. */
export const chatActionKey = (a: Pick<ChatAction, "kind" | "id">) => `${a.kind}:${a.id}`;

/** What an item says once the owner pressed one of its buttons. */
export function chatActionOutcome(verb: ChatActionVerb, choice?: string): string {
  switch (verb) {
    case "start":
      return "Started by you";
    case "hold":
      return "Held";
    case "done":
      return "Done";
    case "dismiss":
      return "Dismissed";
    case "choose":
      return `You chose: ${choice ?? ""}`;
    case "close":
      return "Closed by you";
    case "run":
      return "Run by you";
  }
}

/** The why of a question the coordinator asked (ask_owner in
 *  src/mcp/wissel-coordinator.ts), and its options as steps. */
const QUESTION = /^The coordinator of (.*) asks: /;
const OPTION = /^Option \d+: (.*)$/s;

const firstLineOf = (text: string) => text.split("\n").map((l) => l.trim()).find(Boolean) ?? "";

/**
 * The workstream's chat actions. Planned cards come from its plans; owner
 * tasks are the open ones, and those closed since `since` (the oldest
 * chat entry), but a question only when this workstream asked it; a card
 * needs the owner when it is the workstream's and the board gives it a
 * needs-you line (owner tasks' own cards aside). `outcomes` are what the
 * owner pressed in this view, by chatActionKey; `kept` are items done here
 * that the server no longer lists (a started plan), so they stay in the
 * chat with their outcome.
 *
 * Board cards carry no time of their own, so a planned card or a card that
 * needs the owner sits at `seen[key]`, when the pane first saw it, else
 * `now`. An owner task sits at its createdAt.
 */
export function chatActions(input: {
  ws: Workstream;
  plans: PlannedInfo[];
  ownerTasks: OwnerTaskInfo[];
  cards: CardInfo[];
  since?: string;
  outcomes?: Record<string, string>;
  kept?: ChatAction[];
  seen?: Record<string, string>;
  now?: string;
}): ChatAction[] {
  const { ws, since } = input;
  const outcomes = input.outcomes ?? {};
  const seenAt = (kind: ChatAction["kind"], id: string) => input.seen?.[chatActionKey({ kind, id })] ?? input.now ?? "";
  const out: ChatAction[] = [];
  for (const p of input.plans) {
    const a: ChatAction = { kind: "planned", id: p.id, at: seenAt("planned", p.id),...(p.key ? { key: p.key } : {}), title: p.title, ...(p.startsAt ? { startsAt: p.startsAt } : {}) };
    const outcome = outcomes[chatActionKey(a)] ?? (p.held ? "Held" : undefined);
    out.push(outcome ? { ...a, outcome } : a);
  }
  for (const t of input.ownerTasks) {
    if (t.status !== "open" && !(since && t.closedAt && t.closedAt >= since)) continue;
    const asked = QUESTION.exec(t.why);
    if (asked && asked[1] !== ws.name) continue;
    const options = t.steps.map((s) => OPTION.exec(s)?.[1]);
    const choices = asked && options.length > 0 && options.every((o): o is string => o !== undefined) ? options : undefined;
    const lean = asked ? t.why.split("\n").find((l) => l.startsWith("It leans to: ")) : undefined;
    const a: ChatAction = { kind: "owner-task", id: t.id, at: t.createdAt ?? seenAt("owner-task", t.id), title: t.title, firstLine: lean ?? firstLineOf(t.why), ...(choices ? { choices } : {}) };
    const outcome = outcomes[chatActionKey(a)] ?? (t.status === "done" ? "Done" : t.status === "dismissed" ? "Dismissed" : undefined);
    out.push(outcome ? { ...a, outcome } : a);
  }
  for (const c of input.cards) {
    const ny = c.needsYou;
    if (c.workstreamId !== ws.id || c.archivedAt || !ny || ny.kind === "owner-task") continue;
    const post = ny.action.method === "POST" ? ny.action.href : undefined;
    const a: ChatAction = {
      kind: "needs-owner",
      id: c.id,
      at: seenAt("needs-owner", c.id),
      ...(c.key ? { key: c.key } : {}),
      title: c.title,
      line: ny.line,
      ...(post?.endsWith("/close") ? { close: post } : {}),
      ...(post?.endsWith("/run") ? { run: post } : {}),
    };
    const outcome = outcomes[chatActionKey(a)];
    out.push(outcome ? { ...a, outcome } : a);
  }
  const listed = new Set(out.map(chatActionKey));
  for (const k of input.kept ?? []) if (!listed.has(chatActionKey(k))) out.push(k);
  return out;
}

/** At most this many first-seen times are kept per workstream. */
export const SEEN_LIMIT = 500;
type SeenStore = Pick<Storage, "getItem" | "setItem">;
const seenKey = (workstreamId: string) => `wissel.coordinator.seen.${workstreamId}`;
const browserStore = (): SeenStore | undefined => (typeof localStorage === "undefined" ? undefined : localStorage);

/** When this browser first saw each chat action, by chatActionKey. */
export function readSeen(workstreamId: string, store: SeenStore | undefined = browserStore()): Record<string, string> {
  try {
    const v = JSON.parse(store?.getItem(seenKey(workstreamId)) ?? "{}") as unknown;
    return v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, string>) : {};
  } catch {
    return {};
  }
}

/** `seen` with `now` for every action it lacks, the newest SEEN_LIMIT
 *  kept; undefined when nothing was new. */
export function withSeen(seen: Record<string, string>, actions: ChatAction[], now: string): Record<string, string> | undefined {
  const fresh = actions.map(chatActionKey).filter((k) => !(k in seen));
  if (fresh.length === 0) return undefined;
  const all = Object.entries({ ...seen, ...Object.fromEntries(fresh.map((k) => [k, now])) });
  return Object.fromEntries(all.sort((a, b) => (a[1] < b[1] ? 1 : a[1] > b[1] ? -1 : 0)).slice(0, SEEN_LIMIT));
}

export function writeSeen(workstreamId: string, seen: Record<string, string>, store: SeenStore | undefined = browserStore()): void {
  try {
    store?.setItem(seenKey(workstreamId), JSON.stringify(seen));
  } catch {
    // full or blocked: the times just aren't kept
  }
}

/** One row of the pane's chat: a transcript item or a chat action. */
export type PaneChatRow = { kind: "chat"; item: ChatItem } | { kind: "action"; action: ChatAction };

/** The transcript's items and the chat actions, in time order; on the
 *  same time the transcript's come first. */
export function paneChat(items: ChatItem[], actions: ChatAction[]): PaneChatRow[] {
  const rows: PaneChatRow[] = [...items.map((item) => ({ kind: "chat" as const, item })), ...actions.map((action) => ({ kind: "action" as const, action }))];
  const at = (r: PaneChatRow) => (r.kind === "chat" ? r.item.at : r.action.at);
  return rows.sort((a, b) => (at(a) < at(b) ? -1 : at(a) > at(b) ? 1 : 0));
}

/** What the chat actions read besides the window's plans: every owner
 *  task (closed ones show their outcome) and the board's live cards. */
export async function fetchChatActionData(): Promise<{ ownerTasks: OwnerTaskInfo[]; cards: CardInfo[] }> {
  const [ownerTasks, cards] = await Promise.all([get<OwnerTaskInfo[]>("/owner-tasks").catch(() => []), get<CardInfo[]>("/tasks?live=1").catch(() => [])]);
  return { ownerTasks, cards };
}

/** A line for one inbox event, in plain words. */
export function eventLine(e: InboxEventInfo): string {
  const p = (e.payload ?? {}) as Record<string, unknown>;
  if (e.kind === "owner.message") return `You: ${String(p.text ?? "")}`;
  if (e.kind === "channel.entry") return `${String(p.author ?? "Someone")} on the channel: ${String(p.text ?? "")}`;
  if (e.kind.startsWith("card.")) return `${String(p.key ?? p.title ?? "A card")} is ${e.kind.slice(5)}`;
  if (e.kind.startsWith("pr.")) return `PR #${String(p.number ?? "?")}: ${e.kind.slice(3).replace("checks-", "checks ")}`;
  if (e.kind === "host.short") return "The host is short of room; new cards wait";
  return e.kind;
}
