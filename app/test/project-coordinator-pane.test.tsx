import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, test } from "vitest";
import { chatActionOutcome, chatActions, paneProblem, readSeen, withSeen, writeSeen, paneStatus, splitList, trustSetupOf, type CardInfo, type ChatAction, type OwnerTaskInfo, type PlannedInfo, type SessionData, type SessionRow, type TranscriptEntry, type WindowData } from "../src/coordinator";
import { ActionLine, ProjectCoordinatorPane, type PaneActions, type PaneMenu } from "../src/screens/ProjectCoordinatorPane";

// docs/SDD-project-coordinator.md §4.3, §4.5, §6 (card P3): the pane is
// the title line, the chat and the input; ⋯ holds the rest.

const today = "2026-12-08";
const at = `${today}T09:15:00Z`;
const entries: TranscriptEntry[] = [
  { seq: 1, workstreamId: "ws1", at, kind: "owner", text: "Plan the README rewrite as one card" },
  { seq: 2, workstreamId: "ws1", at, kind: "assistant", text: "Planned F8: README rewrite" },
];
const row: SessionRow = { workstreamId: "ws1", state: "live", spendTodayUsd: 1.25, host: "tmux", tmuxSession: "wissel-ws1" };
const session: SessionData = { row, entries, judgment: { runsOn: "session" }, attach: "tmux -L wissel attach -t wissel-ws1" };

const data: WindowData = {
  ws: { id: "ws1", name: "WISSEL", projectHome: "p1", projects: [{ projectId: "p1", role: "decide", decider: "milton", decideAlone: ["docs"], mustAsk: ["merge"], never: [] }], coordinator: { mode: "session", host: "tmux", wanted: true, dailySpendUsd: 5 } },
  plans: [{ id: "k1", key: "F8", title: "README rewrite", held: false }],
  decisions: [{ id: "d1", text: "Ship the docs first", alternative: "Ship code first", by: "coordinator", status: "taken", at }],
  ownerTasks: [{ id: "o1", title: "Rotate the key", why: "It expires.", steps: ["Rotate it"], status: "open" }],
  inbox: [],
  duties: [{ duty: "pr-watch", owner: "wissel" }],
  channel: [{ id: "c1", message: { kind: "digest", text: "All quiet" }, status: "posted", queuedAt: at }],
  gateLog: [{ id: "g1", action: { kind: "card.start" }, verdict: "allowed", rule: "decideAlone: docs", mode: "live", at }],
  shadow: false,
};
const noop: PaneActions = { onMenu: () => {}, onSend: () => {}, onTryAgain: () => {}, onStop: () => {}, onRestart: () => {}, onFlip: () => {}, onRole: () => {}, onLists: () => {}, onCap: () => {}, onDuty: () => {}, onShadow: () => {}, onMode: () => {}, onHost: () => {}, onAction: () => {} };
const render = (o: { menu?: PaneMenu; session?: SessionData; startError?: string; d?: WindowData } = {}) =>
  renderToStaticMarkup(<ProjectCoordinatorPane projectName="WISSEL" data={o.d ?? data} session={"session" in o ? o.session : session} menu={o.menu} actions={noop} startError={o.startError} today={today} />);

describe("the pane, closed", () => {
  const html = render();

  test("the title line: project name, the status dot and its word, and ⋯", () => {
    expect(html).toContain("Coordinator · <span class=\"pc-project\">WISSEL</span>");
    expect(html).toContain('aria-label="Status: live"');
    expect(html).toContain('class="pc-dot"');
    expect(html).toMatch(/aria-label="More"[^>]*aria-expanded="false"[^>]*>⋯<\/button>/);
  });

  test("the chat reads the transcript", () => {
    expect(html).toContain('class="ws-chat"');
    expect(html).toContain("Plan the README rewrite as one card");
    expect(html).toContain("Planned F8: README rewrite");
  });

  test("one input, Tell the board what to do, and Send", () => {
    expect(html.match(/<input/g)).toHaveLength(1);
    expect(html).toContain('aria-label="Tell the board what to do"');
    expect(html).toContain('placeholder="Tell the board what to do…"');
    expect(html).toContain(">Send</button>");
  });

  test("nothing else: no tabs, terminal, decisions, log, settings, stop, spend, attach, plans or quick actions", () => {
    for (const absent of ['role="tablist"', "pc-sheet", "ws-term", "ws-decisions", "ws-channel", "ws-gate", "Roles", "Duties", "Shadow", ">Stop<", ">Restart<", "Spend today", "tmux -L wissel attach", "ws-plans", "ws-owner-tasks", "ws-quick", "Status now", "ws-judgment", "Rotate the key"]) {
      expect(html, absent).not.toContain(absent);
    }
    expect(html.match(/<button/g)).toHaveLength(2); // ⋯ and Send
  });

  test("with no problem, no problem line", () => {
    expect(html).not.toContain("pc-problem");
    expect(html).not.toContain("Try again");
  });
});

describe("⋯ holds the rest", () => {
  test("its list: Terminal, Decisions, Log, Settings, Stop and Restart, spend today", () => {
    const html = render({ menu: "menu" });
    expect(html).toMatch(/aria-expanded="true"/);
    expect(html).toContain('class="pc-sheet" role="dialog" aria-label="More"');
    const items = [...html.matchAll(/role="menuitem">([^<]+)</g)].map((m) => m[1]);
    expect(items).toEqual(["Claude coordinator session", "Decisions", "Log", "Settings"]);
    expect(html).toContain(">Stop</button>");
    expect(html).toContain(">Restart</button>");
    expect(html).toContain("Spend today: $1.25 of $5.00 today");
  });

  test("no Terminal without a tmux session", () => {
    const html = render({ menu: "menu", d: { ...data, ws: { ...data.ws, coordinator: { mode: "session", host: "stream" } } }, session: { ...session, row: { ...row, host: "stream" } } });
    const items = [...html.matchAll(/role="menuitem">([^<]+)</g)].map((m) => m[1]);
    expect(items).toEqual(["Decisions", "Log", "Settings"]);
  });

  test("Terminal: the xterm view and the attach line", () => {
    const html = render({ menu: "terminal" });
    expect(html).toContain('class="ws-term"');
    expect(html).toContain("tmux -L wissel attach -t wissel-ws1");
    expect(html).toContain("← Back");
  });

  test("Decisions, with Flip", () => {
    const html = render({ menu: "decisions" });
    expect(html).toContain("Ship the docs first");
    expect(html).toContain('aria-label="Flip: Ship the docs first"');
  });

  test("Log: the channel and the gate", () => {
    const html = render({ menu: "log" });
    expect(html).toContain("digest: All quiet · posted");
    expect(html).toContain("card.start: allowed · decideAlone: docs");
  });

  test("Settings: role, lists and decider, the cap, Shadow, duties, and Advanced with mode and host", () => {
    const html = render({ menu: "settings" });
    const order = ["Roles", "Lists and decider", "Daily spend cap", "Shadow", "Duties", "<summary>Advanced</summary>"].map((s) => html.indexOf(s));
    expect(order.every((i) => i >= 0)).toBe(true);
    expect([...order].sort((a, b) => a - b)).toEqual(order);
    expect(html).toContain('aria-label="Role of WISSEL"');
    expect(html).toContain('value="milton"');
    expect(html).toContain('value="docs"');
    expect(html).toContain('value="merge"');
    expect(html).toContain('value="5"');
    expect(html).toContain('aria-label="Session host"');
    expect(html).toContain("Use decision cards");
  });

  test("the chat and the input stay while ⋯ is open", () => {
    const html = render({ menu: "settings" });
    expect(html).toContain('class="ws-chat"');
    expect(html).toContain('aria-label="Tell the board what to do"');
  });
});

describe("the status and the problem line", () => {
  test("live, starting, paused at the cap, stopped", () => {
    expect(paneStatus({ ...row, state: "idle" }, today)).toEqual({ dot: "live", word: "live" });
    expect(paneStatus({ ...row, state: "starting" }, today)).toEqual({ dot: "starting", word: "starting" });
    expect(paneStatus({ ...row, state: "stopped", capDay: today }, today)).toEqual({ dot: "paused", word: "paused until tomorrow: spend cap" });
    expect(paneStatus({ ...row, state: "stopped", capDay: "2026-12-07" }, today).word).toBe("stopped");
    expect(paneStatus(undefined, today).word).toBe("stopped");
  });

  test("a refused start is one line under the title with Try again; the chat and input stay", () => {
    const html = render({ startError: "Claude Code does not trust the coordinator folder", session: { ...session, row: { ...row, state: "stopped" } } });
    expect(html).toContain('aria-label="Status: stopped"');
    expect(html.match(/class="pc-problem"/g)).toHaveLength(1);
    expect(html).toContain("Claude Code does not trust the coordinator folder");
    expect(html.match(/>Try again</g)).toHaveLength(1);
    expect(html.indexOf("pc-problem")).toBeLessThan(html.indexOf("ws-chat"));
    expect(html).toContain('aria-label="Tell the board what to do"');
  });

  test("a crash waiting for its backoff shows; a cap or a Stop doesn't", () => {
    const ws = data.ws;
    expect(paneProblem(ws, { ...row, state: "stopped", lastError: "crashed; trying again in 5 minutes" }, undefined, today)).toBe("crashed; trying again in 5 minutes");
    expect(paneProblem(ws, { ...row, state: "failed" }, undefined, today)).toBe("The session failed.");
    expect(paneProblem(ws, { ...row, state: "stopped", capDay: today, lastError: "daily cap reached" }, undefined, today)).toBeUndefined();
    expect(paneProblem({ ...ws, coordinator: { mode: "session", wanted: false } }, { ...row, state: "stopped", lastError: "stopped by you" }, undefined, today)).toBeUndefined();
    expect(paneProblem(ws, row, undefined, today)).toBeUndefined();
  });

  test("the pane renders with no session yet: an empty chat and the input", () => {
    const html = render({ session: undefined });
    expect(html).toContain('aria-label="Status: stopped"');
    expect(html).toContain('class="ws-chat"');
    expect(html).toContain('aria-label="Tell the board what to do"');
  });
});

describe("first-run trust (§4.6)", () => {
  const folder = "/home/me/.wissel/coordinator/ws1";
  const setup = { folder, command: `cd ${folder} && claude` };
  const untrusted = { wanted: true, failures: 0, skipped: { reason: "untrusted", text: "claude doesn't trust it", trust: setup } };

  test("the open's answer gives the card only for an untrusted folder", () => {
    expect(trustSetupOf(untrusted)).toEqual(setup);
    expect(trustSetupOf({ wanted: true, failures: 0, skipped: { reason: "sign-in", text: "sign in" } })).toBeUndefined();
    expect(trustSetupOf({ wanted: true, failures: 0 })).toBeUndefined();
    expect(trustSetupOf(undefined)).toBeUndefined();
  });

  test("one card in place of the problem line: the text, the exact command, Copy and Check again; the chat and input stay", () => {
    const html = renderToStaticMarkup(
      <ProjectCoordinatorPane projectName="WISSEL" data={data} session={{ ...session, row: { ...row, state: "failed", lastError: "claude doesn't trust it" } }} actions={noop} startError="claude doesn't trust it" trustSetup={trustSetupOf(untrusted)} today={today} />,
    );
    expect(html.match(/class="pc-trust"/g)).toHaveLength(1);
    expect(html).toContain("One-time setup:</strong> let Claude Code trust Wissel&#x27;s coordinator folder. Run <code>cd /home/me/.wissel/coordinator/ws1 &amp;&amp; claude</code> in a terminal on this host, then press Check again.");
    expect(html).toContain('aria-label="Copy the command"');
    expect(html.match(/>Check again</g)).toHaveLength(1);
    expect(html).not.toContain("pc-problem");
    expect(html).not.toContain(">Try again<");
    expect(html).toContain('aria-label="Tell the board what to do"');
    expect(html).toContain('class="ws-chat"');
  });

  test("a trusted folder: no card", () => {
    expect(render()).not.toContain("pc-trust");
  });
});

// §4.4, §6 (card P4): actions in the chat.
describe("actions in the chat", () => {
  const ws = data.ws;
  const later = `${today}T09:20:00Z`;
  const question: OwnerTaskInfo = {
    id: "q1",
    title: "Ship the docs first?",
    why: "The coordinator of WISSEL asks: Ship the docs first?\n\nIt leans to: docs first",
    steps: ["Option 1: Docs first", "Option 2: Code first"],
    status: "open",
    createdAt: later,
  };
  const cards: CardInfo[] = [
    { id: "c5", key: "F5", title: "Integration", status: "review", workstreamId: "ws1", needsYou: { kind: "report", line: "Report ready", action: { label: "Close", href: "/tasks/c5/close", method: "POST" } } },
    { id: "c6", key: "F6", title: "Flaky", status: "failed", workstreamId: "ws1", needsYou: { kind: "failed", line: "It failed", action: { label: "Retry", href: "/tasks/c6/run", method: "POST" } } },
    { id: "c7", title: "Other workstream", status: "failed", workstreamId: "ws2", needsYou: { kind: "failed", line: "x", action: { label: "Retry", href: "/tasks/c7/run", method: "POST" } } },
    { id: "c8", title: "Owner task card", status: "review", workstreamId: "ws1", needsYou: { kind: "owner-task", line: "Only you", action: { label: "Done", href: "/owner-tasks/o1/done", method: "POST" } } },
  ];
  const owner: OwnerTaskInfo = { id: "o1", title: "Rotate the key", why: "It expires today.\nSteps follow.", steps: ["Rotate it"], status: "open", createdAt: later };
  const plans: PlannedInfo[] = [{ id: "k1", key: "F8", title: "README rewrite", held: false }];
  const seenAt = `${today}T09:16:00Z`;
  const items = (o: Partial<Parameters<typeof chatActions>[0]> = {}) => chatActions({ ws, plans, ownerTasks: [owner, question], cards, now: seenAt, ...o });
  const renderChat = (chat: ChatAction[], onAction: PaneActions["onAction"] = () => {}) =>
    renderToStaticMarkup(<ProjectCoordinatorPane projectName="WISSEL" data={data} session={session} actions={{ ...noop, onAction }} today={today} chat={chat} />);

  test("a planned card renders with Start and Hold", () => {
    const html = renderChat(items({ ownerTasks: [], cards: [] }));
    expect(html).toContain("Planned F8: README rewrite");
    expect(html).toMatch(/pc-action-planned[^]*>Start<\/button>[^]*>Hold<\/button>/);
  });

  test("an owner task renders its title and first line with Done and Dismiss", () => {
    const html = renderChat(items({ plans: [], cards: [], ownerTasks: [owner] }));
    expect(html).toContain("Rotate the key");
    expect(html).toContain("It expires today.");
    expect(html).not.toContain("Steps follow.");
    expect(html).toMatch(/pc-action-owner-task[^]*>Done<\/button>[^]*>Dismiss<\/button>/);
  });

  test("a gate question renders its own choices", () => {
    const [q] = items({ plans: [], cards: [], ownerTasks: [question] });
    expect(q).toMatchObject({ kind: "owner-task", choices: ["Docs first", "Code first"], firstLine: "It leans to: docs first" });
    const html = renderChat([q!]);
    expect(html).toContain(">Docs first</button>");
    expect(html).toContain(">Code first</button>");
    expect(html).not.toContain(">Done</button>");
    // Another workstream's question isn't this chat's.
    expect(chatActions({ ws: { ...ws, name: "Other" }, plans: [], ownerTasks: [question], cards: [] })).toEqual([]);
  });

  test("a card that needs the owner renders Open, plus Close or Run where the board offers them", () => {
    const got = items({ plans: [], ownerTasks: [] });
    expect(got.map((a) => a.id)).toEqual(["c5", "c6"]);
    const html = renderChat(got);
    expect(html).toContain("F5: Integration needs you");
    expect(html).toContain('href="#/board/c5"');
    expect(html).toContain(">Close</button>");
    expect(html).toContain(">Run</button>");
    expect(html.match(/>Close<\/button>/g)).toHaveLength(1);
    expect(html.match(/>Run<\/button>/g)).toHaveLength(1);
  });

  test("a done item renders its outcome instead of buttons", () => {
    const started = items({ ownerTasks: [], cards: [], outcomes: { "planned:k1": chatActionOutcome("start") } });
    const html = renderChat(started);
    expect(html).toContain("Started by you");
    expect(html).not.toContain(">Start</button>");
    expect(html).not.toContain(">Hold</button>");
    // A closed owner task since the chat began shows Done; a held plan shows Held.
    const closed = items({ plans: [{ ...plans[0]!, held: true }], cards: [], ownerTasks: [{ ...owner, status: "done", closedAt: later }], since: at });
    const h2 = renderChat(closed);
    expect(h2).toContain('class="pc-outcome">Held<');
    expect(h2).toContain('class="pc-outcome">Done<');
    expect(h2).not.toContain(">Dismiss</button>");
    // A started plan the server no longer lists stays, kept with its outcome.
    expect(items({ plans: [], ownerTasks: [], cards: [], kept: [{ ...started[0]! }] })).toEqual(started);
  });

  test("items join the transcript at the time they happen", () => {
    const html = renderChat(items({ ownerTasks: [owner], cards: [] }));
    const order = ["Plan the README rewrite as one card", "pc-action-planned", "Rotate the key"].map((s) => html.indexOf(s));
    expect(order.every((i) => i >= 0)).toBe(true);
    expect([...order].sort((a, b) => a - b)).toEqual(order);
  });

  test("a card sits where it was first seen, kept across reloads", () => {
    const store = new Map<string, string>();
    const fake = { getItem: (k: string) => store.get(k) ?? null, setItem: (k: string, v: string) => void store.set(k, v) };
    const first = items({ ownerTasks: [], cards: [], seen: readSeen("ws1", fake) });
    const seen = withSeen({}, first, seenAt)!;
    expect(seen).toEqual({ "planned:k1": seenAt });
    writeSeen("ws1", seen, fake);
    const again = items({ ownerTasks: [], cards: [], seen: readSeen("ws1", fake), now: later });
    expect(again[0]!.at).toBe(seenAt);
    expect(withSeen(readSeen("ws1", fake), again, later)).toBeUndefined();
    // An owner task sits at its own createdAt.
    expect(items({ plans: [], cards: [], ownerTasks: [owner] })[0]!.at).toBe(later);
  });

  test("a button calls onAction with its verb", () => {
    const calls: string[] = [];
    const [q] = items({ plans: [], cards: [], ownerTasks: [question] });
    const el = ActionLine({ action: q!, onAction: (a, verb, choice) => calls.push(`${a.id} ${verb} ${choice}`) });
    const buttons = (el.props.children as unknown[]).flat(3).filter((c): c is { props: { role?: string; children: { props: { onClick: () => void } }[] } } => typeof c === "object" && c !== null && (c as { props?: { role?: string } }).props?.role === "group");
    buttons[0]!.props.children[1]!.props.onClick();
    expect(calls).toEqual(["q1 choose Code first"]);
  });
});

test("splitList: commas or lines, trimmed, no blanks", () => {
  expect(splitList(" docs, tests\nmerge,, ")).toEqual(["docs", "tests", "merge"]);
});
