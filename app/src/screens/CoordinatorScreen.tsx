// The coordinator window (docs/SDD-coordinator.md §4.14), one per
// workstream: a header with each project's role, the state of its cards,
// the channel and quiet hours, then four tabs:
// - Conversation: what reached the inbox, your messages, and owner tasks
//   with their steps as tick-boxes and a Done that runs the task's check.
// - Decisions: each Decision with Flip.
// - Log: the channel outbox and the gate's decisions.
// - Settings: roles, duties and Shadow. Each change shows the server's own
//   confirm text first, and only "Confirm" sends it.
//
// When the workstream's coordinator mode is `session`
// (docs/SDD-coordinator-session.md §4.5), the Conversation tab is its
// chat: the session's header (state, spend, context, Remote Control, Stop
// and Restart), the transcript as it streams, then the message box, the
// planned cards and the owner tasks. In mode `cards` it is as above. On a
// board with a session host, the tab first says which judgment runs (the
// session, or decision cards and why: §4.6) and switches the mode and the
// host the session runs on (docs/SDD-coordinator-tmux.md).
//
// A session on the tmux host (docs/SDD-coordinator-tmux.md §4.5, §4.7)
// adds the Terminal tab: xterm.js over the board's websocket, with the
// state dot, a read-only badge for a board.read member, Reconnect and the
// attach line. The session's header shows the attach line too.
import { useCallback, useEffect, useRef, useState, type Ref } from "react";
import {
  chatItems,
  DEFAULT_DAILY_SPEND_USD,
  eventLine,
  fetchSession,
  fetchWindow,
  fetchWorkstreams,
  followSession,
  judgmentLine,
  lastSeq,
  mergeEntries,
  post,
  sendSessionMessage,
  sessionControl,
  sessionHostOf,
  sessionUsage,
  setCoordinatorHost,
  setCoordinatorMode,
  usesSession,
  usesTmux,
  type ChatItem,
  type CoordinatorMode,
  type Judgment,
  type SessionData,
  type SessionHost,
  type SessionRow,
  type WindowData,
  type Workstream,
  type WriteResult,
} from "../coordinator";
import { Markdown } from "../markdown";
import { routeHash } from "../routes";
import { browserTerminalDeps, connectTerminal, terminalUrl, type TerminalConnection, type TerminalDeps, type TerminalView } from "../terminal";
import { useProjects } from "../useProjects";

export type WindowTab = "conversation" | "terminal" | "decisions" | "log" | "settings";
const TABS: { id: WindowTab; label: string }[] = [
  { id: "conversation", label: "Conversation" },
  { id: "terminal", label: "Terminal" },
  { id: "decisions", label: "Decisions" },
  { id: "log", label: "Log" },
  { id: "settings", label: "Settings" },
];
const ROLES = ["shadow", "follow", "decide", "decide-over"] as const;

export function WorkstreamList({ workstreams }: { workstreams: Workstream[] }) {
  return (
    <section className="coordinator" aria-label="Workstreams">
      <h1>Coordinator</h1>
      {workstreams.length === 0 ? (
        <p className="empty">No workstreams yet. Create one with POST /workstreams; each gets its own window here.</p>
      ) : (
        <ul className="ws-list">
          {workstreams.map((w) => (
            <li key={w.id}>
              <a href={routeHash({ screen: "coordinator", workstreamId: w.id })}>{w.name}</a>
              {w.ticket ? <span className="ws-ticket"> · {w.ticket}</span> : null}
              <span className="ws-meta"> · {w.projects.length} project{w.projects.length === 1 ? "" : "s"}</span>
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}

export interface WindowActions {
  onTab: (t: WindowTab) => void;
  onFlip: (decisionId: string) => void;
  onDone: (ownerTaskId: string) => void;
  onSend: (text: string) => void;
  onRole: (projectId: string, role: string) => void;
  onDuty: (duty: string, owner: "external" | "wissel") => void;
  onShadow: (on: boolean) => void;
  /** Quick actions (§4.14): the digest now, restart when idle, cancel it. */
  onStatus: () => void;
  /** Plans that start unless held (§4.14). */
  onHold: (cardId: string) => void;
  onRelease: (cardId: string) => void;
  onRestart: (cancel: boolean) => void;
  /** The coordinator session's Stop and Restart (session SDD §4.5). */
  onSessionStop?: () => void;
  onSessionRestart?: () => void;
  /** The workstream's coordinator mode (session SDD §4.4, §4.6). */
  onMode?: (mode: CoordinatorMode) => void;
  /** The host the session runs on (docs/SDD-coordinator-tmux.md §5). */
  onHost?: (host: SessionHost) => void;
}

const HOST_LABEL: Record<SessionHost, string> = { stream: "in the background (stream)", tmux: "in a terminal (tmux)" };

/** Which judgment runs now (the session or decision cards, and why
 *  cards), the mode switch, and the host the session runs on. Shown on a
 *  board with a session host. */
export function JudgmentBar({ ws, judgment, onMode, onHost }: { ws: Workstream; judgment?: Judgment; onMode?: (mode: CoordinatorMode) => void; onHost?: (host: SessionHost) => void }) {
  const mode: CoordinatorMode = ws.coordinator?.mode === "session" ? "session" : "cards";
  const j: Judgment = judgment ?? (mode === "session" ? { runsOn: "session" } : { runsOn: "cards", reason: "the workstream is set to decision cards" });
  return (
    <div className={`ws-judgment ws-judgment-${j.runsOn}`} role="group" aria-label="Judgment">
      <span className="ws-judgment-line">{judgmentLine(j)}</span>{" "}
      <button type="button" onClick={() => onMode?.(mode === "session" ? "cards" : "session")}>
        {mode === "session" ? "Use decision cards" : "Use the coordinator session"}
      </button>{" "}
      <label className="ws-host">
        The session runs{" "}
        <select aria-label="Session host" value={sessionHostOf(ws)} onChange={(e) => onHost?.(e.target.value as SessionHost)}>
          {(["stream", "tmux"] as const).map((h) => (
            <option key={h} value={h}>
              {HOST_LABEL[h]}
            </option>
          ))}
        </select>
      </label>
    </div>
  );
}

/** The command that attaches a terminal to the tmux session, with a copy
 *  button (docs/SDD-coordinator-tmux.md §4.5). */
export function AttachLine({ attach }: { attach?: string }) {
  const [copied, setCopied] = useState(false);
  if (!attach) return null;
  return (
    <span className="ws-attach" role="group" aria-label="Attach from a terminal">
      <code className="ws-attach-line">{attach}</code>{" "}
      <button
        type="button"
        aria-label="Copy the attach command"
        onClick={() => {
          void navigator.clipboard?.writeText(attach).then(
            () => setCopied(true),
            () => setCopied(false),
          );
        }}
      >
        {copied ? "Copied" : "Copy"}
      </button>
    </span>
  );
}

const STATE_LABEL: Record<SessionRow["state"], string> = { live: "Live", idle: "Idle", starting: "Starting", stopped: "Stopped", failed: "Failed" };

/** The session's state dot. */
function StateDot({ row }: { row: SessionRow }) {
  return (
    <span className={`ws-session-state ws-dot-${row.state}`} aria-label={`Session ${STATE_LABEL[row.state].toLowerCase()}`}>
      <span className="ws-dot" aria-hidden="true" /> {STATE_LABEL[row.state]}
    </span>
  );
}

/** The chat's header: the state dot, spend against the cap and context
 *  use, the Remote Control link, Stop and Restart, and for a tmux session
 *  the attach line. */
export function SessionHeader({ row, capUsd, onStop, onRestart, attach }: { row: SessionRow; capUsd: number; onStop?: () => void; onRestart?: () => void; attach?: string }) {
  return (
    <div className="ws-session-head" role="group" aria-label="Coordinator session">
      <StateDot row={row} />
      <span className="ws-session-usage">{sessionUsage(row, capUsd)}</span>
      {row.remoteSessionUrl && /^https:\/\//i.test(row.remoteSessionUrl) ? (
        <a className="ws-session-remote" href={row.remoteSessionUrl} target="_blank" rel="noreferrer noopener">
          open in Claude
        </a>
      ) : null}
      <span className="ws-session-controls">
        <button type="button" onClick={onStop} disabled={row.state === "stopped"}>
          Stop
        </button>
        <button type="button" onClick={onRestart}>
          Restart
        </button>
      </span>
      <AttachLine attach={attach} />
      {row.lastError && (row.state === "failed" || row.state === "stopped") ? <p className="ws-session-error">{row.lastError}</p> : null}
    </div>
  );
}

const CONNECTION_LABEL: Record<TerminalView["status"], string> = { connecting: "Connecting…", open: "Connected", closed: "Disconnected", refused: "Not connected" };

/** The Terminal tab's look, for one connection state: the header (the
 *  state dot, the read-only badge, the connection, Reconnect, the attach
 *  line), why it was refused or closed, and the screen xterm.js draws in. */
export function TerminalPanel({ row, view, attach, onReconnect, screenRef }: { row: SessionRow; view: TerminalView; attach?: string; onReconnect?: () => void; screenRef?: Ref<HTMLDivElement> }) {
  return (
    <div className="ws-term" role="group" aria-label="Terminal">
      <div className="ws-term-head">
        <StateDot row={row} />
        {view.readOnly ? (
          <span className="ws-chip ws-term-readonly" title="You can watch, not type: typing needs policy.edit on this workstream">
            Read-only
          </span>
        ) : null}
        <span className={`ws-term-status ws-term-${view.status}`}>{CONNECTION_LABEL[view.status]}</span>
        <button type="button" onClick={onReconnect}>
          Reconnect
        </button>
        <AttachLine attach={attach} />
      </div>
      {view.message && view.status !== "open" ? <p className="ws-term-message">{view.message}</p> : null}
      <div className="ws-term-screen" ref={screenRef} hidden={view.status === "refused"} />
    </div>
  );
}

/** The Terminal tab: xterm.js with the fit addon, connected to the
 *  session's tmux over the board's websocket (src/terminal.ts). Reconnect
 *  opens a fresh terminal and connection. */
export function TerminalTab({ workstreamId, row, attach, deps }: { workstreamId: string; row: SessionRow; attach?: string; deps?: TerminalDeps }) {
  const [view, setView] = useState<TerminalView>({ status: "connecting", readOnly: false });
  const [attempt, setAttempt] = useState(0);
  const screen = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const host = screen.current;
    if (!host) return;
    let gone = false;
    let conn: TerminalConnection | undefined;
    let dispose: (() => void) | undefined;
    void import("../xterm").then(({ Terminal, FitAddon }) => {
      if (gone) return;
      const term = new Terminal({ cursorBlink: true, fontFamily: '"Geist Mono", ui-monospace, monospace', fontSize: 13, scrollback: 2000 });
      const fit = new FitAddon();
      term.loadAddon(fit);
      term.open(host);
      const refit = () => {
        try {
          fit.fit();
        } catch {
          // hidden or not laid out yet
        }
      };
      refit();
      conn = connectTerminal(terminalUrl(window.location, workstreamId), { write: (d) => term.write(d) }, (v) => {
        setView(v);
        term.options.disableStdin = v.status !== "open" || v.readOnly;
        if (v.status === "open") {
          refit();
          conn?.resize(term.cols, term.rows);
          term.focus();
        }
      }, deps ?? browserTerminalDeps(workstreamId));
      const keys = term.onData((d) => conn?.keys(d));
      const sized = term.onResize(({ cols, rows }) => conn?.resize(cols, rows));
      const observer = typeof ResizeObserver === "undefined" ? undefined : new ResizeObserver(refit);
      observer?.observe(host);
      dispose = () => {
        observer?.disconnect();
        keys.dispose();
        sized.dispose();
        term.dispose();
      };
    }, (err: unknown) => setView({ status: "refused", readOnly: false, message: `the terminal could not load: ${String(err)}` }));
    return () => {
      gone = true;
      conn?.close();
      dispose?.();
    };
  }, [workstreamId, attempt, deps]);
  return (
    <TerminalPanel
      row={row}
      view={view}
      attach={attach}
      screenRef={screen}
      onReconnect={() => {
        setView({ status: "connecting", readOnly: false });
        setAttempt((n) => n + 1);
      }}
    />
  );
}

/** One chat row. */
export function ChatLine({ item }: { item: ChatItem }) {
  const time = <time dateTime={item.at}>{item.at.slice(11, 16)}</time>;
  switch (item.kind) {
    case "assistant":
      return (
        <li className="ws-chat-assistant" data-user-content="">
          {time}
          <div className="ws-chat-md">
            <Markdown text={item.text} />
          </div>
        </li>
      );
    case "owner":
      return (
        <li className="ws-chat-owner" data-user-content="">
          {time} <span className="ws-chat-text">{item.text}</span>
        </li>
      );
    case "event":
      return (
        <li className="ws-chat-event" data-user-content="">
          {time} <span className="ws-chat-text">{item.text}</span>
        </li>
      );
    case "system":
      return (
        <li className="ws-chat-system">
          {time} <span className="ws-chat-text">{item.text}</span>
        </li>
      );
    case "tool":
      return (
        <li className="ws-chat-tool">
          <details>
            <summary>
              {time} <span className="ws-tool-name">{item.name}</span>
              {item.name === "note" && item.text !== item.name ? <span className="ws-tool-note">: {item.text}</span> : null}
              {item.verdict ? (
                <>
                  {" "}
                  <span className={`ws-chip ws-chip-${item.verdict}`} aria-label={`Gate: ${item.verdict}`}>
                    {item.verdict}
                  </span>
                </>
              ) : null}
              {item.isError ? <span className="ws-chip ws-chip-error"> error</span> : null}
            </summary>
            {item.input !== undefined ? <pre className="ws-tool-input">{JSON.stringify(item.input, null, 2)}</pre> : null}
            {item.result !== undefined ? <pre className="ws-tool-result">{item.result}</pre> : null}
            {item.rule ? <p className="ws-tool-rule">Rule: {item.rule}</p> : null}
          </details>
        </li>
      );
  }
}

/** The session's transcript as a chat, oldest first. */
export function SessionChat({ session }: { session: SessionData }) {
  const items = chatItems(session.entries);
  return (
    <ol className="ws-chat" aria-label="Conversation">
      {items.length === 0 ? <li className="empty">Nothing yet. The session's replies stream in here.</li> : null}
      {items.map((it) => (
        <ChatLine key={it.seq} item={it} />
      ))}
    </ol>
  );
}

/** The planned cards with Hold, then the owner tasks with their steps. */
function PlansAndTasks({ data, actions }: { data: WindowData; actions: WindowActions }) {
  return (
    <>
      {data.plans.length > 0 ? (
        <ul className="ws-plans" aria-label="Planned cards">
          {data.plans.map((p) => (
            <li key={p.id} className="ws-plan">
              <span className="ws-plan-title">
                {p.key ? `${p.key}: ` : ""}
                {p.title}
              </span>{" "}
              <span className="ws-plan-when">{p.held ? "held" : p.startsAt ? `starts at ${p.startsAt.slice(11, 16)}` : "starting"}</span>{" "}
              {p.held ? (
                <button type="button" onClick={() => actions.onRelease(p.id)} aria-label={`Release: ${p.title}`}>
                  Release
                </button>
              ) : (
                <button type="button" onClick={() => actions.onHold(p.id)} aria-label={`Hold: ${p.title}`}>
                  Hold
                </button>
              )}
            </li>
          ))}
        </ul>
      ) : null}
      <ul className="ws-owner-tasks" aria-label="Owner tasks">
        {data.ownerTasks.map((t) => (
          <li key={t.id} className="ws-owner-task">
            <strong>{t.title}</strong>
            <p>{t.why}</p>
            <ul>
              {t.steps.map((s, i) => (
                <li key={i}>
                  <label>
                    <input type="checkbox" /> {s}
                  </label>
                </li>
              ))}
            </ul>
            <button type="button" onClick={() => actions.onDone(t.id)}>
              Done{t.check ? " (runs its check)" : ""}
            </button>
          </li>
        ))}
      </ul>
    </>
  );
}

/** Status now, Restart when idle, Cancel restart, and what Status said. */
function QuickActions({ actions, status }: { actions: WindowActions; status?: string }) {
  return (
    <>
      <div className="ws-quick" role="group" aria-label="Quick actions">
        <button type="button" onClick={actions.onStatus}>
          Status now
        </button>
        <button type="button" onClick={() => actions.onRestart(false)}>
          Restart when idle
        </button>
        <button type="button" onClick={() => actions.onRestart(true)}>
          Cancel restart
        </button>
      </div>
      {status ? (
        <pre className="ws-status" aria-label="Status">
          {status}
        </pre>
      ) : null}
    </>
  );
}

/** The window, for one workstream's data. Pure: everything it does goes
 *  through `actions`. */
export function WorkstreamWindow({ data, tab, projectName, actions, status, session }: { data: WindowData; tab: WindowTab; projectName: (id: string) => string; actions: WindowActions; status?: string; session?: SessionData }) {
  const { ws } = data;
  const [draft, setDraft] = useState("");
  const chat = session && usesSession(ws, session) ? session : undefined;
  // The Terminal tab only for a tmux session; asked for otherwise, the
  // window shows the Conversation tab.
  const tmux = chat && usesTmux(ws, chat) ? chat : undefined;
  const tabs = TABS.filter((t) => t.id !== "terminal" || tmux);
  const shown: WindowTab = tab === "terminal" && !tmux ? "conversation" : tab;
  const messageBox = (
    <form
      className="ws-input"
      onSubmit={(ev) => {
        ev.preventDefault();
        if (draft.trim()) actions.onSend(draft.trim());
        setDraft("");
      }}
    >
      <label htmlFor="ws-message">Message the coordinator</label>
      <input id="ws-message" value={draft} onChange={(e) => setDraft(e.target.value)} />
      <button type="submit">Send</button>
    </form>
  );
  return (
    <section className="coordinator" aria-label={`Coordinator for ${ws.name}`}>
      <header className="ws-head">
        <h1>
          {ws.name}
          {ws.ticket ? <span className="ws-ticket"> · {ws.ticket}</span> : null}
          {data.shadow ? <span className="ws-shadow"> · Shadow: recording only</span> : null}
        </h1>
        <ul className="ws-roles" aria-label="Roles">
          {ws.projects.map((p) => (
            <li key={p.projectId}>
              {projectName(p.projectId)}: <strong>{p.role}</strong>
              {p.decider ? ` (decider: ${p.decider})` : ""}
            </li>
          ))}
        </ul>
        <p className="ws-state">
          {ws.channel ? `Channel: ${ws.channel.adapter}` : "No channel"}
          {ws.chat ? ` · Chat: ${ws.chat.channel}` : ""}
          {ws.quietHours ? ` · Quiet ${ws.quietHours.start} to ${ws.quietHours.end} (${ws.quietHours.timezone})` : ""}
        </p>
      </header>
      <div role="tablist" aria-label="Window" className="ws-tabs">
        {tabs.map((t) => (
          <button key={t.id} type="button" role="tab" aria-selected={shown === t.id} onClick={() => actions.onTab(t.id)}>
            {t.label}
          </button>
        ))}
      </div>
      <div role="tabpanel" aria-label={TABS.find((t) => t.id === shown)!.label}>
        {shown === "conversation" && session ? <JudgmentBar ws={ws} judgment={session.judgment} onMode={actions.onMode} onHost={actions.onHost} /> : null}
        {shown === "terminal" && tmux ? <TerminalTab key={ws.id} workstreamId={ws.id} row={tmux.row} attach={tmux.attach} /> : null}
        {shown === "conversation" && chat && (
          <>
            <SessionHeader row={chat.row} capUsd={ws.coordinator?.dailySpendUsd ?? DEFAULT_DAILY_SPEND_USD} onStop={actions.onSessionStop} onRestart={actions.onSessionRestart} attach={tmux?.attach} />
            <SessionChat session={chat} />
            {messageBox}
            <PlansAndTasks data={data} actions={actions} />
            <QuickActions actions={actions} status={status} />
          </>
        )}
        {shown === "conversation" && !chat && (
          <>
            <PlansAndTasks data={data} actions={actions} />
            <ol className="ws-events" aria-label="Conversation">
              {data.inbox.map((e) => (
                <li key={e.id} className={e.untrusted ? "untrusted" : undefined} data-user-content="">
                  <time dateTime={e.receivedAt}>{e.receivedAt.slice(11, 16)}</time> {eventLine(e)}
                </li>
              ))}
            </ol>
            <QuickActions actions={actions} status={status} />
            {messageBox}
          </>
        )}
        {shown === "decisions" && <DecisionsList decisions={data.decisions} onFlip={actions.onFlip} />}
        {shown === "log" && <LogPanel data={data} />}
        {shown === "settings" && (
          <>
            <RoleSettings ws={ws} projectName={projectName} onRole={actions.onRole} />
            <DutySettings data={data} onDuty={actions.onDuty} />
            <ShadowSetting data={data} onShadow={actions.onShadow} />
          </>
        )}
      </div>
    </section>
  );
}

/** Each Decision with Flip. */
export function DecisionsList({ decisions, onFlip }: { decisions: WindowData["decisions"]; onFlip: (decisionId: string) => void }) {
  return (
    <ul className="ws-decisions" aria-label="Decisions">
      {decisions.length === 0 ? <li className="empty">No decisions yet.</li> : null}
      {decisions.map((d) => (
        <li key={d.id} className="ws-decision">
          <span className="ws-decision-text">{d.text}</span>
          <span className="ws-decision-meta">
            {" "}
            ({d.status === "flipped" ? "flipped" : `by ${d.by}`}; alternative: {d.alternative})
          </span>
          <button type="button" onClick={() => onFlip(d.id)} aria-label={`Flip: ${d.text}`}>
            Flip
          </button>
        </li>
      ))}
    </ul>
  );
}

/** The channel outbox and the gate's decisions. */
export function LogPanel({ data }: { data: WindowData }) {
  return (
    <>
      <h2>Channel</h2>
      <ul className="ws-channel" aria-label="Channel">
        {data.channel.length === 0 ? <li className="empty">Nothing posted.</li> : null}
        {data.channel.map((r) => (
          <li key={r.id}>
            {r.message.kind}: {r.message.text} · {r.status}
          </li>
        ))}
      </ul>
      <h2>Gate</h2>
      <ul className="ws-gate" aria-label="Gate log">
        {data.gateLog.map((r) => (
          <li key={r.id}>
            {r.action.kind}
            {r.action.message ? ` (${r.action.message})` : ""}: {r.verdict}
            {r.mode === "shadow" ? " (shadow)" : ""} · {r.rule}
          </li>
        ))}
      </ul>
    </>
  );
}

/** Each project's role, as a select. */
export function RoleSettings({ ws, projectName, onRole }: { ws: Workstream; projectName: (id: string) => string; onRole: (projectId: string, role: string) => void }) {
  return (
    <>
      <h2>Roles</h2>
      <ul className="ws-role-settings">
        {ws.projects.map((p) => (
          <li key={p.projectId}>
            <label>
              {projectName(p.projectId)}{" "}
              <select aria-label={`Role of ${projectName(p.projectId)}`} value={p.role} onChange={(e) => onRole(p.projectId, e.target.value)}>
                {ROLES.map((r) => (
                  <option key={r} value={r}>
                    {r}
                  </option>
                ))}
              </select>
            </label>
          </li>
        ))}
      </ul>
    </>
  );
}

/** Who holds each duty, with the hand-over button. */
export function DutySettings({ data, onDuty }: { data: WindowData; onDuty: (duty: string, owner: "external" | "wissel") => void }) {
  return (
    <>
      <h2>Duties</h2>
      <ul className="ws-duties">
        {data.duties.map((d) => (
          <li key={d.duty}>
            {d.duty}: {d.owner === "wissel" ? "Wissel" : "external coordinator"}{" "}
            <button type="button" onClick={() => onDuty(d.duty, d.owner === "wissel" ? "external" : "wissel")}>
              Hand to {d.owner === "wissel" ? "the external coordinator" : "Wissel"}
            </button>
          </li>
        ))}
      </ul>
    </>
  );
}

/** Shadow on or off. */
export function ShadowSetting({ data, onShadow }: { data: WindowData; onShadow: (on: boolean) => void }) {
  return (
    <>
      <h2>Shadow</h2>
      <button type="button" onClick={() => onShadow(!data.shadow)}>
        {data.shadow ? "Turn Shadow off" : "Turn Shadow on"}
      </button>
    </>
  );
}

/** The server's confirm step for a change: its own words, then Confirm
 *  sends the confirmed write. */
export function ConfirmDialog({ message, onConfirm, onCancel }: { message: string; onConfirm: () => void; onCancel: () => void }) {
  return (
    <div role="dialog" aria-modal="true" aria-label="Confirm the change" className="ws-confirm">
      <p>{message}</p>
      <button type="button" onClick={onConfirm}>
        Confirm
      </button>
      <button type="button" onClick={onCancel}>
        Cancel
      </button>
    </div>
  );
}

/**
 * A workstream's coordinator session (docs/SDD-coordinator-session.md
 * §4.4): the row and the last entries, then the stream from the last seq,
 * so the chat follows as entries land. A board without a session host has
 * no session. `refreshJudgment` asks the server again for the row and
 * which judgment runs.
 */
export function useCoordinatorSession(workstreamId: string | undefined) {
  const [session, setSession] = useState<SessionData | undefined>();

  const refreshJudgment = useCallback((id: string) => {
    fetchSession(id).then(
      (s) => {
        if (s) setSession((cur) => (cur ? { ...cur, row: s.row, judgment: s.judgment } : cur));
      },
      () => undefined,
    );
  }, []);

  useEffect(() => {
    setSession(undefined);
    if (!workstreamId) return;
    let stop: (() => void) | undefined;
    let gone = false;
    fetchSession(workstreamId).then(
      (s) => {
        if (gone || !s) return;
        setSession(s);
        if (typeof EventSource === "undefined") return;
        stop = followSession(workstreamId, lastSeq(s.entries), {
          entry: (e) => setSession((cur) => (cur ? { ...cur, entries: mergeEntries(cur.entries, [e]) } : cur)),
          // A state change can move judgment between the session and
          // cards (§4.6): the server says which, so ask it again.
          state: (row) => {
            setSession((cur) => (cur ? { ...cur, row } : cur));
            if (!gone) refreshJudgment(workstreamId);
          },
        });
      },
      () => undefined,
    );
    return () => {
      gone = true;
      stop?.();
    };
  }, [workstreamId, refreshJudgment]);

  return { session, setSession, refreshJudgment };
}

/** The screen: the list, or one workstream's window with its confirm
 *  dialog. */
export function CoordinatorScreen({ workstreamId }: { workstreamId?: string }) {
  const projects = useProjects();
  const [list, setList] = useState<Workstream[] | undefined>();
  const [data, setData] = useState<WindowData | undefined>();
  const [tab, setTab] = useState<WindowTab>("conversation");
  const [error, setError] = useState<string | undefined>();
  const [confirm, setConfirm] = useState<{ message: string; send: () => Promise<WriteResult> } | undefined>();
  const [status, setStatus] = useState<string | undefined>();
  const { session, setSession, refreshJudgment } = useCoordinatorSession(workstreamId);

  const load = useCallback(() => {
    if (!workstreamId) {
      fetchWorkstreams().then(setList, (e: unknown) => setError(String(e)));
      return;
    }
    fetchWindow(workstreamId).then(setData, (e: unknown) => setError(String(e)));
  }, [workstreamId]);
  useEffect(load, [load]);

  const control = async (what: "stop" | "restart") => {
    if (!workstreamId) return;
    setError(undefined);
    const r = await sessionControl(workstreamId, what);
    const row = r.kind === "done" ? (r.body as { row?: SessionRow }).row : undefined;
    if (row) setSession((cur) => (cur ? { ...cur, row } : cur));
    if (r.kind === "error") setError(r.message);
    refreshJudgment(workstreamId);
  };

  const setMode = async (mode: CoordinatorMode) => {
    if (!workstreamId) return;
    await write(() => setCoordinatorMode(workstreamId, mode));
    refreshJudgment(workstreamId);
  };

  /** The host (docs/SDD-coordinator-tmux.md §5). A running session moves,
   *  so the row and the attach line come back from the server. */
  const setHost = async (host: SessionHost) => {
    if (!workstreamId) return;
    await write(() => setCoordinatorHost(workstreamId, host));
    fetchSession(workstreamId).then(
      (s) => {
        if (s) setSession((cur) => (cur ? { ...cur, row: s.row, judgment: s.judgment, attach: s.attach } : cur));
      },
      () => undefined,
    );
  };

  const write = async (first: () => Promise<WriteResult>, confirmed?: () => Promise<WriteResult>) => {
    setError(undefined);
    const r = await first();
    if (r.kind === "confirm" && confirmed) setConfirm({ message: r.message, send: confirmed });
    else if (r.kind === "error") setError(r.message);
    load();
  };

  if (error && !data && !list) return <p role="alert">{error}</p>;
  if (!workstreamId) return list ? <WorkstreamList workstreams={list} /> : <p>Loading…</p>;
  if (!data) return <p>Loading…</p>;
  const w = encodeURIComponent(data.ws.id);
  const projectName = (id: string) => projects.find((p) => p.id === id)?.name ?? id.slice(0, 8);
  return (
    <>
      <WorkstreamWindow
        data={data}
        tab={tab}
        projectName={projectName}
        status={status}
        session={session}
        actions={{
          onSessionStop: () => void control("stop"),
          onSessionRestart: () => void control("restart"),
          onMode: (mode) => void setMode(mode),
          onHost: (host) => void setHost(host),
          onStatus: () =>
            void fetch(`/workstreams/${w}/digest`)
              .then((r) => r.json() as Promise<{ text?: string }>)
              .then((d) => setStatus(d.text ?? ""), (e: unknown) => setError(String(e))),
          onRestart: (cancel) =>
            void fetch("/admin/restart-when-idle", { method: cancel ? "DELETE" : "POST" })
              .then(async (r) => {
                const body = (await r.json().catch(() => ({}))) as { error?: string; pending?: boolean; running?: number };
                if (!r.ok) setError(body.error ?? `HTTP ${r.status}`);
                else setStatus(body.pending ? `A restart is pending; ${body.running ?? 0} card(s) still running.` : "No restart is pending.");
              }),
          onTab: setTab,
          onFlip: (id) => void write(() => post(`/decisions/${encodeURIComponent(id)}/flip`)),
          onHold: (id) => void write(() => post(`/tasks/${encodeURIComponent(id)}/hold`)),
          onRelease: (id) => void write(() => post(`/tasks/${encodeURIComponent(id)}/release`)),
          onDone: (id) => void write(() => post(`/owner-tasks/${encodeURIComponent(id)}/done`)),
          // In the chat, a message is a turn for the session (§4.3); it
          // comes back as an `owner` entry on the stream.
          onSend: (text) => void write(() => (usesSession(data.ws, session) ? sendSessionMessage(data.ws.id, text) : post("/inbox", { text, workstreamId: data.ws.id }))),
          onRole: (projectId, role) => void write(() => post(`/workstreams/${w}/projects/${encodeURIComponent(projectId)}/role`, { role }), () => post(`/workstreams/${w}/projects/${encodeURIComponent(projectId)}/role`, { role, confirm: true })),
          onDuty: (duty, owner) => void write(() => post(`/workstreams/${w}/duties/${duty}`, { owner }), () => post(`/workstreams/${w}/duties/${duty}`, { owner, confirm: true })),
          onShadow: (on) => void write(() => post("/admin/shadow", { on }), () => post("/admin/shadow", { on, confirm: true })),
        }}
      />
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
