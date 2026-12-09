// A project's coordinator pane (docs/SDD-project-coordinator.md §4.3,
// §4.5): a title line (the project's name, the status dot and its word,
// ⋯), the chat, and one box, "Tell the board what to do". A problem (a
// refused start, a crash waiting for its backoff) is one line under the
// title with "Try again"; it never fills the pane. Until claude trusts the
// coordinator's folder, the one-time setup card (§4.6) takes its place.
//
// Everything else is today's coordinator window, moved behind ⋯: Terminal
// (xterm and the attach line), Decisions, Log (channel and gate), Settings
// (role, lists and decider; the daily cap; Shadow; duties; Advanced: mode
// and host), Stop and Restart, and spend today. On a phone the pane is
// full width and ⋯ opens as a sheet from the bottom.
//
// The pane reads and writes through the workstream's own /workstreams/:id
// routes; only open and stop go through /projects/:id/coordinator.
//
// Actions join the chat (§4.4): a planned card with Start and Hold, an
// owner task with Done and Dismiss (a question with its own choices), and
// a card that needs the owner with Open, plus Close or Run where the board
// offers them. Each sits at the time it happened; once done it shows its
// outcome instead of buttons. The buttons call the existing routes.
import { useCallback, useEffect, useState, type ReactNode } from "react";
import {
  chatActionKey,
  chatActionOutcome,
  chatActions,
  chatItems,
  fetchChatActionData,
  paneChat,
  readSeen,
  withSeen,
  writeSeen,
  type CardInfo,
  type ChatAction,
  type ChatActionVerb,
  type OwnerTaskInfo,
  DEFAULT_DAILY_SPEND_USD,
  fetchSession,
  fetchWindow,
  openProjectCoordinator,
  paneProblem,
  paneStatus,
  post,
  sendSessionMessage,
  sessionControl,
  sessionUp,
  sessionUsage,
  trustSetupOf,
  setCoordinatorHost,
  setCoordinatorMode,
  setDailyCap,
  setPolicyLists,
  splitList,
  stopProjectCoordinator,
  usesTmux,
  type CoordinatorMode,
  type OpenedCoordinator,
  type PolicyLists,
  type SessionData,
  type SessionHost,
  type SessionRow,
  type TrustSetup,
  type WindowData,
  type WriteResult,
} from "../coordinator";
import { routeHash } from "../routes";
import { useProjects } from "../useProjects";
import { ChatLine, ConfirmDialog, DecisionsList, DutySettings, JudgmentBar, LogPanel, RoleSettings, ShadowSetting, TerminalTab, useCoordinatorSession } from "./CoordinatorScreen";

/** What ⋯ shows: its list, or one of the parts behind it. */
export type PaneSection = "terminal" | "decisions" | "log" | "settings";
export type PaneMenu = "menu" | PaneSection;

const SECTION_LABEL: Record<PaneSection, string> = { terminal: "Claude coordinator session", decisions: "Decisions", log: "Log", settings: "Settings" };

export interface PaneActions {
  onMenu: (menu: PaneMenu | undefined) => void;
  onSend: (text: string) => void;
  onTryAgain: () => void;
  onStop: () => void;
  onRestart: () => void;
  onFlip: (decisionId: string) => void;
  onRole: (projectId: string, role: string) => void;
  onLists: (projectId: string, lists: PolicyLists) => void;
  onCap: (usd: number) => void;
  onDuty: (duty: string, owner: "external" | "wissel") => void;
  onShadow: (on: boolean) => void;
  onMode: (mode: CoordinatorMode) => void;
  onHost: (host: SessionHost) => void;
  /** A chat item's button (§4.4); `choice` for a question's choice. */
  onAction: (action: ChatAction, verb: ChatActionVerb, choice?: string) => void;
}

/** One chat action: what it is, then its buttons, or its outcome once done. */
export function ActionLine({ action: a, onAction }: { action: ChatAction; onAction: PaneActions["onAction"] }) {
  const time = a.at ? <time dateTime={a.at}>{a.at.slice(11, 16)}</time> : null;
  const button = (verb: ChatActionVerb, label: string, choice?: string) => (
    <button key={label} type="button" onClick={() => onAction(a, verb, choice)}>
      {label}
    </button>
  );
  const outcome = a.outcome ? <span className="pc-outcome">{a.outcome}</span> : null;
  let text: ReactNode;
  let buttons: ReactNode[] = [];
  switch (a.kind) {
    case "planned":
      text = (
        <>
          <span className="pc-action-text">Planned {a.key ? `${a.key}: ` : ""}{a.title}</span>
          {!a.outcome && a.startsAt ? <span className="pc-action-when"> · starts at {a.startsAt.slice(11, 16)}</span> : null}
        </>
      );
      // A held card can still be started; Start overrides the hold.
      buttons = !a.outcome ? [button("start", "Start"), button("hold", "Hold")] : a.outcome === "Held" ? [button("start", "Start")] : [];
      break;
    case "owner-task":
      text = (
        <>
          <strong className="pc-action-text">{a.title}</strong>
          {a.firstLine ? <span className="pc-action-line">{a.firstLine}</span> : null}
        </>
      );
      buttons = a.outcome ? [] : a.choices ? a.choices.map((c) => button("choose", c, c)) : [button("done", "Done"), button("dismiss", "Dismiss")];
      break;
    case "needs-owner":
      text = (
        <>
          <span className="pc-action-text">{a.key ? `${a.key}: ` : ""}{a.title} needs you</span>
          {a.line ? <span className="pc-action-line">{a.line}</span> : null}
        </>
      );
      buttons = a.outcome
        ? []
        : [
            <a key="open" className="pc-action-open" href={routeHash({ screen: "board", taskId: a.id })}>
              Open
            </a>,
            ...(a.close ? [button("close", "Close")] : []),
            ...(a.run ? [button("run", "Run")] : []),
          ];
      break;
  }
  return (
    <li className={`pc-action pc-action-${a.kind}${a.outcome ? " pc-action-done" : ""}`} data-user-content="">
      {time} {text}
      {outcome}
      {buttons.length > 0 ? (
        <span className="pc-action-buttons" role="group" aria-label="Actions">
          {buttons}
        </span>
      ) : null}
    </li>
  );
}

/** The pane's chat: the transcript and the chat actions, in time order. */
function PaneChat({ session, actions, onAction }: { session: SessionData; actions: ChatAction[]; onAction: PaneActions["onAction"] }) {
  const rows = paneChat(chatItems(session.entries), actions);
  return (
    <ol className="ws-chat" aria-label="Conversation">
      {rows.length === 0 ? <li className="empty">Nothing yet. The session's replies stream in here.</li> : null}
      {rows.map((r) => (r.kind === "chat" ? <ChatLine key={`c${r.item.seq}`} item={r.item} /> : <ActionLine key={chatActionKey(r.action)} action={r.action} onAction={onAction} />))}
    </ol>
  );
}

/** The UTC day, as the session row's capDay has it. */
export const utcToday = (now = new Date()) => now.toISOString().slice(0, 10);

const NO_ROW = (workstreamId: string): SessionRow => ({ workstreamId, state: "stopped", spendTodayUsd: 0 });

/** One project's decider and lists, with Save (the server confirms first). */
function ListSettings({ data, onLists }: { data: WindowData; onLists: PaneActions["onLists"] }) {
  const p = data.ws.projects[0];
  const [decider, setDecider] = useState(p?.decider ?? "");
  const [alone, setAlone] = useState((p?.decideAlone ?? []).join(", "));
  const [ask, setAsk] = useState((p?.mustAsk ?? []).join(", "));
  const [never, setNever] = useState((p?.never ?? []).join(", "));
  if (!p) return null;
  return (
    <form
      className="pc-lists"
      aria-label="Lists and decider"
      onSubmit={(ev) => {
        ev.preventDefault();
        onLists(p.projectId, { ...(decider.trim() ? { decider: decider.trim() } : {}), decideAlone: splitList(alone), mustAsk: splitList(ask), never: splitList(never) });
      }}
    >
      <h2>Lists and decider</h2>
      <label>
        Decider <input value={decider} onChange={(e) => setDecider(e.target.value)} />
      </label>
      <label>
        Decides alone <input value={alone} onChange={(e) => setAlone(e.target.value)} />
      </label>
      <label>
        Must ask <input value={ask} onChange={(e) => setAsk(e.target.value)} />
      </label>
      <label>
        Never <input value={never} onChange={(e) => setNever(e.target.value)} />
      </label>
      <button type="submit">Save</button>
    </form>
  );
}

/** The daily spend cap, in dollars. */
function CapSetting({ data, onCap }: { data: WindowData; onCap: PaneActions["onCap"] }) {
  const cap = data.ws.coordinator?.dailySpendUsd ?? DEFAULT_DAILY_SPEND_USD;
  const [text, setText] = useState(String(cap));
  return (
    <form
      className="pc-cap"
      aria-label="Daily spend cap"
      onSubmit={(ev) => {
        ev.preventDefault();
        const usd = Number(text);
        if (Number.isFinite(usd) && usd > 0) onCap(usd);
      }}
    >
      <h2>Daily spend cap</h2>
      <label>
        $ <input type="number" min="0.01" step="0.01" inputMode="decimal" value={text} onChange={(e) => setText(e.target.value)} aria-label="Daily cap in dollars" />
      </label>{" "}
      <button type="submit">Set</button>
    </form>
  );
}

/** Settings (§4.5): role, lists and decider; the cap; Shadow; duties; and
 *  under Advanced, mode and host. */
function PaneSettings({ data, session, projectName, actions }: { data: WindowData; session?: SessionData; projectName: string; actions: PaneActions }) {
  return (
    <div className="pc-settings">
      <RoleSettings ws={data.ws} projectName={() => projectName} onRole={actions.onRole} />
      <ListSettings key={JSON.stringify(data.ws.projects[0] ?? {})} data={data} onLists={actions.onLists} />
      <CapSetting key={String(data.ws.coordinator?.dailySpendUsd)} data={data} onCap={actions.onCap} />
      <ShadowSetting data={data} onShadow={actions.onShadow} />
      <DutySettings data={data} onDuty={actions.onDuty} />
      <details className="pc-advanced">
        <summary>Advanced</summary>
        <JudgmentBar ws={data.ws} judgment={session?.judgment} onMode={actions.onMode} onHost={actions.onHost} />
      </details>
    </div>
  );
}

/** The one-time setup card (§4.6): Claude Code has no supported way to
 *  trust a folder without its prompt, and Wissel never edits Claude Code's
 *  own config files, so the owner runs claude there once. Check again
 *  opens the coordinator again, which checks the trust again. */
export function TrustSetupCard({ setup, onCheckAgain }: { setup: TrustSetup; onCheckAgain: () => void }) {
  const [copied, setCopied] = useState(false);
  return (
    <div className="pc-trust" role="status" aria-label="One-time setup">
      <p>
        <strong>One-time setup:</strong> let Claude Code trust Wissel's coordinator folder. Run <code>{setup.command}</code> in a terminal on this host, then press Check again.
      </p>
      <p className="pc-trust-hint">Claude Code asks whether to trust {setup.folder}: choose Yes, then type /exit.</p>
      <div className="pc-trust-actions">
        <button
          type="button"
          aria-label="Copy the command"
          onClick={() => {
            void navigator.clipboard?.writeText(setup.command).then(
              () => setCopied(true),
              () => setCopied(false),
            );
          }}
        >
          {copied ? "Copied" : "Copy"}
        </button>
        <button type="button" onClick={onCheckAgain}>
          Check again
        </button>
      </div>
    </div>
  );
}

/**
 * The pane, for one project coordinator's data. Pure: what it does goes
 * through `actions`, and which part of ⋯ is open is `menu` (undefined is
 * closed).
 */
export function ProjectCoordinatorPane({
  projectName,
  data,
  session,
  menu,
  actions,
  startError,
  trustSetup,
  notice,
  today = utcToday(),
  chat = [],
}: {
  projectName: string;
  data: WindowData;
  session?: SessionData;
  menu?: PaneMenu;
  actions: PaneActions;
  startError?: string;
  /** Set while claude doesn't trust the coordinator's folder: the setup
   *  card shows instead of the problem line. */
  trustSetup?: TrustSetup;
  notice?: string;
  today?: string;
  /** The chat actions (§4.4), joined to the transcript by time. */
  chat?: ChatAction[];
}) {
  const { ws } = data;
  const [draft, setDraft] = useState("");
  const row = session?.row;
  const status = paneStatus(row, today);
  const problem = paneProblem(ws, row, startError, today);
  const tmux = session && usesTmux(ws, session) ? session : undefined;
  const sections: PaneSection[] = (["terminal", "decisions", "log", "settings"] as const).filter((s) => s !== "terminal" || tmux);
  const capUsd = ws.coordinator?.dailySpendUsd ?? DEFAULT_DAILY_SPEND_USD;
  const shown: PaneMenu | undefined = menu === "terminal" && !tmux ? "menu" : menu;
  return (
    <section className="pc-pane" aria-label={`Coordinator for ${projectName}`}>
      <header className="pc-title">
        <h1>
          Coordinator · <span className="pc-project">{projectName}</span>
        </h1>
        <span className={`pc-status pc-dot-${status.dot}`} aria-label={`Status: ${status.word}`}>
          <span className="pc-dot" aria-hidden="true" /> {status.word}
        </span>
        <button type="button" className="pc-more" aria-label="More" aria-haspopup="dialog" aria-expanded={shown !== undefined} onClick={() => actions.onMenu(shown === undefined ? "menu" : undefined)}>
          ⋯
        </button>
      </header>
      {trustSetup ? (
        <TrustSetupCard setup={trustSetup} onCheckAgain={actions.onTryAgain} />
      ) : problem ? (
        <p className="pc-problem" role="status">
          <span className="pc-problem-text">{problem}</span>{" "}
          <button type="button" onClick={actions.onTryAgain}>
            Try again
          </button>
        </p>
      ) : null}
      <div className="pc-chat">
        <PaneChat session={session ?? { row: NO_ROW(ws.id), entries: [] }} actions={chat} onAction={actions.onAction} />
      </div>
      <form
        className="pc-input"
        onSubmit={(ev) => {
          ev.preventDefault();
          const text = draft.trim();
          if (text) actions.onSend(text);
          setDraft("");
        }}
      >
        <input aria-label="Tell the board what to do" placeholder="Tell the board what to do…" value={draft} onChange={(e) => setDraft(e.target.value)} />
        <button type="submit">Send</button>
      </form>
      {notice ? <p className="pc-notice">{notice}</p> : null}
      {shown !== undefined ? (
        <div className="pc-sheet" role="dialog" aria-label={shown === "menu" ? "More" : SECTION_LABEL[shown]}>
          <div className="pc-sheet-head">
            {shown !== "menu" ? (
              <button type="button" onClick={() => actions.onMenu("menu")}>
                ← Back
              </button>
            ) : null}
            <strong>{shown === "menu" ? "More" : SECTION_LABEL[shown]}</strong>
            <button type="button" className="pc-sheet-close" aria-label="Close" onClick={() => actions.onMenu(undefined)}>
              ✕
            </button>
          </div>
          {shown === "menu" ? (
            <>
              <ul className="pc-menu" role="menu" aria-label="More">
                {sections.map((s) => (
                  <li key={s} role="none">
                    <button type="button" role="menuitem" onClick={() => actions.onMenu(s)}>
                      {SECTION_LABEL[s]}
                    </button>
                  </li>
                ))}
              </ul>
              <div className="pc-controls" role="group" aria-label="Session">
                <button type="button" onClick={actions.onStop} disabled={!row || row.state === "stopped"}>
                  Stop
                </button>
                <button type="button" onClick={actions.onRestart}>
                  Restart
                </button>
              </div>
              <p className="pc-spend">Spend today: {sessionUsage(row ?? NO_ROW(ws.id), capUsd)}</p>
            </>
          ) : null}
          {shown === "terminal" && tmux ? <TerminalTab key={ws.id} workstreamId={ws.id} row={tmux.row} attach={tmux.attach} /> : null}
          {shown === "decisions" ? <DecisionsList decisions={data.decisions} onFlip={actions.onFlip} /> : null}
          {shown === "log" ? <LogPanel data={data} /> : null}
          {shown === "settings" ? <PaneSettings data={data} session={session} projectName={projectName} actions={actions} /> : null}
        </div>
      ) : null}
    </section>
  );
}

/**
 * The screen for one project's coordinator: opens it (made on the first
 * open, started when it isn't up), then shows its pane. Try again opens it
 * again; Stop clears `wanted`; Restart opens it, and restarts a session
 * already up.
 */
export function ProjectCoordinatorScreen({ projectId }: { projectId: string }) {
  const projects = useProjects();
  const [workstreamId, setWorkstreamId] = useState<string | undefined>();
  const [startError, setStartError] = useState<string | undefined>();
  const [trustSetup, setTrustSetup] = useState<TrustSetup | undefined>();
  const [data, setData] = useState<WindowData | undefined>();
  const [menu, setMenu] = useState<PaneMenu | undefined>();
  const [error, setError] = useState<string | undefined>();
  const [notice, setNotice] = useState<string | undefined>();
  const [confirm, setConfirm] = useState<{ message: string; send: () => Promise<WriteResult> } | undefined>();
  const { session, setSession, refreshJudgment } = useCoordinatorSession(workstreamId);

  const takeRow = useCallback((row: SessionRow | undefined) => {
    if (row) setSession((cur) => (cur ? { ...cur, row } : cur));
  }, [setSession]);

  const open = useCallback(async () => {
    setError(undefined);
    const r = await openProjectCoordinator(projectId);
    if (r.kind !== "done") {
      setError(r.message);
      return;
    }
    const b = r.body as OpenedCoordinator;
    setWorkstreamId(b.workstreamId);
    setStartError(b.startError);
    setTrustSetup(trustSetupOf(b.keepAlive));
    takeRow(b.row);
    refreshJudgment(b.workstreamId);
  }, [projectId, takeRow, refreshJudgment]);
  useEffect(() => {
    void open();
  }, [open]);

  const [extra, setExtra] = useState<{ ownerTasks: OwnerTaskInfo[]; cards: CardInfo[] }>({ ownerTasks: [], cards: [] });
  const [outcomes, setOutcomes] = useState<Record<string, string>>({});
  const [kept, setKept] = useState<ChatAction[]>([]);
  const load = useCallback(() => {
    if (!workstreamId) return;
    fetchWindow(workstreamId).then(setData, (e: unknown) => setError(String(e)));
    fetchChatActionData().then(setExtra, () => undefined);
  }, [workstreamId]);
  useEffect(load, [load]);
  // What the coordinator does shows in the transcript first (a planned
  // card, a question), so a new entry reads the chat actions again.
  const entryCount = session?.entries.length ?? 0;
  useEffect(() => {
    if (workstreamId && entryCount > 0) fetchChatActionData().then(setExtra, () => undefined);
  }, [workstreamId, entryCount]);

  // Cards carry no time of their own: each sits where this browser first
  // saw it (§4.4).
  const [seenState, setSeenState] = useState<{ workstreamId?: string; seen: Record<string, string> }>({ seen: {} });
  useEffect(() => {
    if (workstreamId) setSeenState({ workstreamId, seen: readSeen(workstreamId) });
  }, [workstreamId]);
  const seenLoaded = workstreamId !== undefined && seenState.workstreamId === workstreamId;
  const seen = seenState.seen;
  const now = new Date().toISOString();
  const since = session?.entries[0]?.at;
  const chat = data ? chatActions({ ws: data.ws, plans: data.plans, ownerTasks: extra.ownerTasks, cards: extra.cards, ...(since ? { since } : {}), outcomes, kept, seen, now }) : [];
  const chatKeys = chat.map(chatActionKey).join(" ");
  // chatKeys stands for chat: only a new item changes what is seen. It
  // waits for the stored times, so a reload doesn't move old items.
  useEffect(() => {
    if (!workstreamId || !seenLoaded) return;
    const next = withSeen(seen, chat, new Date().toISOString());
    if (next) {
      setSeenState({ workstreamId, seen: next });
      writeSeen(workstreamId, next);
    }
  }, [workstreamId, seenLoaded, chatKeys, seen]);

  const write = async (first: () => Promise<WriteResult>, confirmed?: () => Promise<WriteResult>) => {
    setError(undefined);
    const r = await first();
    if (r.kind === "confirm" && confirmed) setConfirm({ message: r.message, send: confirmed });
    else if (r.kind === "error") setError(r.message);
    load();
  };

  if (error && !data) return <p role="alert">{error}</p>;
  if (!workstreamId || !data) return <p>Loading…</p>;
  const w = encodeURIComponent(workstreamId);
  const projectName = projects.find((p) => p.id === projectId)?.name ?? data.ws.name;
  const ws = data.ws;

  // When the session is up the message is a turn; otherwise it waits in
  // the inbox and goes to the session once it is (§4.3).
  const send = async (text: string) => {
    setError(undefined);
    setNotice(undefined);
    if (sessionUp(session?.row)) {
      const r = await sendSessionMessage(workstreamId, text);
      if (r.kind !== "error") return true;
    }
    const q = await post("/inbox", { text, workstreamId });
    if (q.kind === "error") {
      setError(q.message);
      return false;
    }
    setNotice("Queued: it goes to the coordinator once the session is up.");
    return true;
  };

  /** The existing route each chat button calls (§4.4). */
  const actionRoute = (a: ChatAction, verb: ChatActionVerb): string | undefined => {
    const id = encodeURIComponent(a.id);
    if (verb === "start") return `/tasks/${id}/run`;
    if (verb === "hold") return `/tasks/${id}/hold`;
    if (verb === "done" || verb === "choose") return `/owner-tasks/${id}/done`;
    if (verb === "dismiss") return `/owner-tasks/${id}/dismiss`;
    if (a.kind === "needs-owner") return verb === "close" ? a.close : a.run;
    return undefined;
  };

  const actions: PaneActions = {
    onMenu: setMenu,
    onSend: (text) => void send(text),
    // A question's choice goes to the coordinator as your answer, then
    // closes the question.
    onAction: (a, verb, choice) =>
      void (async () => {
        setError(undefined);
        const path = actionRoute(a, verb);
        if (!path) return;
        if (verb === "choose" && !(await send(`Answer to "${a.title}": ${choice ?? ""}`))) return;
        const r = await post(path);
        if (r.kind === "error") {
          setError(r.message);
        } else {
          const outcome = chatActionOutcome(verb, choice);
          setOutcomes((o) => ({ ...o, [chatActionKey(a)]: outcome }));
          setKept((k) => [...k.filter((x) => chatActionKey(x) !== chatActionKey(a)), { ...a, outcome }]);
        }
        load();
      })(),
    onTryAgain: () => void open(),
    onStop: () =>
      void (async () => {
        const r = await stopProjectCoordinator(projectId);
        if (r.kind === "done") takeRow((r.body as { row?: SessionRow }).row);
        else setError(r.message);
        setStartError(undefined);
        setTrustSetup(undefined);
        load();
      })(),
    onRestart: () =>
      void (async () => {
        const wasUp = sessionUp(session?.row);
        await open();
        if (!wasUp) return;
        const r = await sessionControl(workstreamId, "restart");
        if (r.kind === "done") takeRow((r.body as { row?: SessionRow }).row);
        else setError(r.message);
      })(),
    onFlip: (id) => void write(() => post(`/decisions/${encodeURIComponent(id)}/flip`)),
    onRole: (pid, role) => void write(() => post(`/workstreams/${w}/projects/${encodeURIComponent(pid)}/role`, { role }), () => post(`/workstreams/${w}/projects/${encodeURIComponent(pid)}/role`, { role, confirm: true })),
    onLists: (pid, lists) => void write(() => setPolicyLists(ws, pid, lists), () => setPolicyLists(ws, pid, lists, true)),
    onCap: (usd) => void write(() => setDailyCap(workstreamId, usd)),
    onDuty: (duty, owner) => void write(() => post(`/workstreams/${w}/duties/${duty}`, { owner }), () => post(`/workstreams/${w}/duties/${duty}`, { owner, confirm: true })),
    onShadow: (on) => void write(() => post("/admin/shadow", { on }), () => post("/admin/shadow", { on, confirm: true })),
    onMode: (mode) => void write(() => setCoordinatorMode(workstreamId, mode)).then(() => refreshJudgment(workstreamId)),
    // A running session moves host, so the row and the attach line come
    // back from the server.
    onHost: (host) =>
      void write(() => setCoordinatorHost(workstreamId, host)).then(() =>
        fetchSession(workstreamId).then(
          (s) => {
            if (s) setSession((cur) => (cur ? { ...cur, row: s.row, judgment: s.judgment, attach: s.attach } : cur));
          },
          () => undefined,
        ),
      ),
  };

  return (
    <>
      <ProjectCoordinatorPane projectName={projectName} data={data} session={session} menu={menu} actions={actions} startError={startError} trustSetup={trustSetup} notice={notice} chat={chat} />
      {error ? (
        <p role="alert" className="ws-error">
          {error}
        </p>
      ) : null}
      {confirm ? (
        <ConfirmDialog
          message={confirm.message}
          onConfirm={() => {
            const send = confirm.send;
            setConfirm(undefined);
            void write(send);
          }}
          onCancel={() => setConfirm(undefined)}
        />
      ) : null}
    </>
  );
}
