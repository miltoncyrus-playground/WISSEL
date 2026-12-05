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
  coordinator?: { mode: CoordinatorMode; dailySpendUsd?: number; host?: SessionHost };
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
