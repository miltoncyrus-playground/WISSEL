import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, test } from "vitest";
import { paneProblem, paneStatus, splitList, trustSetupOf, type SessionData, type SessionRow, type TranscriptEntry, type WindowData } from "../src/coordinator";
import { ProjectCoordinatorPane, type PaneActions, type PaneMenu } from "../src/screens/ProjectCoordinatorPane";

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
const noop: PaneActions = { onMenu: () => {}, onSend: () => {}, onTryAgain: () => {}, onStop: () => {}, onRestart: () => {}, onFlip: () => {}, onRole: () => {}, onLists: () => {}, onCap: () => {}, onDuty: () => {}, onShadow: () => {}, onMode: () => {}, onHost: () => {} };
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
    expect(items).toEqual(["Terminal", "Decisions", "Log", "Settings"]);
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

test("splitList: commas or lines, trimmed, no blanks", () => {
  expect(splitList(" docs, tests\nmerge,, ")).toEqual(["docs", "tests", "merge"]);
});
