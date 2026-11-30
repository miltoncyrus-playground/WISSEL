import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, test } from "vitest";
import { chatItems, followSession, judgmentLine, mergeEntries, sessionStreamUrl, sessionUsage, usesSession, type EventSourceLike, type SessionData, type SessionRow, type TranscriptEntry, type WindowData } from "../src/coordinator";
import { Markdown } from "../src/markdown";
import { JudgmentBar, SessionHeader, WorkstreamWindow, type WindowActions } from "../src/screens/CoordinatorScreen";

// docs/SDD-coordinator-session.md §4.5, card 5: the Conversation tab as the
// coordinator session's chat, its header, and the stream follower.

const at = "2026-11-30T09:15:00Z";
let seq = 0;
const entry = (kind: TranscriptEntry["kind"], text: string, data?: unknown): TranscriptEntry => ({ seq: ++seq, workstreamId: "ws1", at, kind, text, ...(data !== undefined ? { data } : {}) });

const entries: TranscriptEntry[] = [
  entry("system", "Session live", { state: "live" }),
  entry("event", "Inbox events, oldest first: PR #9 ready"),
  entry("tool-call", "propose_action", { toolUseId: "t1", name: "mcp__wissel__propose_action", input: { kind: "channel.post" } }),
  entry("tool-result", '{"verdict":"queued"}', { toolUseId: "t1", name: "mcp__wissel__propose_action" }),
  entry("gate", "queued", { toolUseId: "t1", verdict: "queued", rule: "mustAsk: merge" }),
  entry("tool-call", "board_state", { toolUseId: "t2", name: "mcp__wissel__board_state", input: {} }),
  entry("tool-result", "{}", { toolUseId: "t2" }),
  entry("assistant", "**Queued** the post. <script>alert(1)</script>\n\n- one\n- two"),
  entry("owner", "Hold the export"),
  entry("result", "Turn done, 1000 context tokens", { isError: false }),
  entry("result", "Turn failed: overloaded", { isError: true }),
];

const row: SessionRow = { workstreamId: "ws1", state: "live", spendTodayUsd: 1.234, contextTokens: 50_000, remoteSessionUrl: "https://claude.ai/code/abc" };
const session: SessionData = { row, entries };

const data: WindowData = {
  ws: { id: "ws1", name: "Checkout", projects: [{ projectId: "p1", role: "decide", decideAlone: [], mustAsk: [], never: [] }] },
  plans: [{ id: "k1", key: "A5", title: "Add the export", startsAt: "2026-11-30T10:40:00Z", held: false }],
  decisions: [],
  ownerTasks: [{ id: "o1", title: "Rotate the key", why: "It expires.", steps: ["Rotate it"], status: "open" }],
  inbox: [{ id: "e1", source: "code-host", kind: "pr.ready", payload: { number: 9 }, receivedAt: at, untrusted: true }],
  duties: [],
  channel: [],
  gateLog: [],
  shadow: false,
};
const noop: WindowActions = { onTab: () => {}, onFlip: () => {}, onDone: () => {}, onSend: () => {}, onRole: () => {}, onDuty: () => {}, onShadow: () => {}, onStatus: () => {}, onRestart: () => {}, onHold: () => {}, onRelease: () => {} };
/** The window of a workstream in mode session (card 6), unless `ws` says otherwise. */
const render = (s?: SessionData, ws: WindowData["ws"] = { ...data.ws, coordinator: { mode: "session" } }) => renderToStaticMarkup(<WorkstreamWindow data={{ ...data, ws }} tab="conversation" projectName={() => "shop"} actions={noop} session={s} />);

describe("chatItems", () => {
  test("tool calls fold their result and gate verdict in; turn results show only when they failed", () => {
    const items = chatItems(entries);
    expect(items.map((i) => i.kind)).toEqual(["system", "event", "tool", "tool", "assistant", "owner", "system"]);
    expect(items[2]).toMatchObject({ kind: "tool", name: "propose_action", result: '{"verdict":"queued"}', verdict: "queued", rule: "mustAsk: merge" });
    expect(items[3]).toMatchObject({ kind: "tool", name: "board_state", result: "{}" });
    expect(items[3]).not.toHaveProperty("verdict");
    expect(items[6]).toMatchObject({ text: "Turn failed: overloaded" });
  });

  test("a gate entry with a verdict outside the four makes no chip", () => {
    const items = chatItems([entry("tool-call", "propose_action", { toolUseId: "x", name: "mcp__wissel__propose_action" }), entry("gate", "maybe", { toolUseId: "x" })]);
    expect(items[0]).not.toHaveProperty("verdict");
  });
});

describe("the chat", () => {
  test("entries in order: events muted, the tool folded with its chip, Markdown text, your message on the right", () => {
    const html = render(session);
    expect(html).toContain('class="ws-chat"');
    const order = ["ws-chat-system", "ws-chat-event", "ws-chat-tool", "ws-chat-assistant", "ws-chat-owner"].map((c) => html.indexOf(`class="${c}"`));
    expect(order.every((i) => i >= 0)).toBe(true);
    expect([...order].sort((a, b) => a - b)).toEqual(order);
    expect(html).toContain("<details><summary>");
    expect(html).toContain('<span class="ws-tool-name">propose_action</span>');
    expect(html).toContain("<strong>Queued</strong>");
    expect(html).toContain("<li>one</li><li>two</li>");
    expect(html).toContain('<li class="ws-chat-owner" data-user-content=""><time');
    expect(html).toContain("Hold the export");
    // The inbox list of today's tab isn't shown; the transcript carries events.
    expect(html).not.toContain('class="ws-events"');
  });

  test("the four gate chips", () => {
    for (const verdict of ["allowed", "asked", "queued", "denied"]) {
      const s: SessionData = { row, entries: [entry("tool-call", "propose_action", { toolUseId: `v-${verdict}`, name: "mcp__wissel__propose_action" }), entry("gate", verdict, { toolUseId: `v-${verdict}` })] };
      expect(render(s)).toContain(`<span class="ws-chip ws-chip-${verdict}" aria-label="Gate: ${verdict}">${verdict}</span>`);
    }
  });

  test("below the entries: the message box, then the planned cards with Hold and the owner tasks", () => {
    const html = render(session);
    const chat = html.indexOf('class="ws-chat"');
    const box = html.indexOf("Message the coordinator");
    const plans = html.indexOf('aria-label="Planned cards"');
    const tasks = html.indexOf('aria-label="Owner tasks"');
    expect(chat).toBeLessThan(box);
    expect(box).toBeLessThan(plans);
    expect(plans).toBeLessThan(tasks);
    expect(html).toContain('aria-label="Hold: Add the export"');
    expect(html).toContain("Rotate the key");
  });

  test("without a session host, or in mode cards, the tab is today's: the inbox in words, no chat, no session header", () => {
    const cases: [SessionData | undefined, WindowData["ws"] | undefined][] = [
      [undefined, undefined],
      [{ row: { workstreamId: "ws1", state: "stopped", spendTodayUsd: 0 }, entries: [] }, data.ws],
      [session, { ...data.ws, coordinator: { mode: "cards" } }],
    ];
    for (const [s, ws] of cases) {
      const html = render(s, ws);
      expect(html).toContain('class="ws-events"');
      expect(html).toContain("PR #9: ready");
      expect(html).not.toContain('class="ws-chat"');
      expect(html).not.toContain("Coordinator session");
    }
  });

  test("in mode session a stopped session still shows its chat, so Restart is at hand", () => {
    const html = render({ row: { ...row, state: "stopped" }, entries });
    expect(html).toContain('class="ws-chat"');
    expect(html).toContain("Stopped");
  });
});

describe("escaping", () => {
  test("HTML in the model's text is text, never markup", () => {
    const html = renderToStaticMarkup(<Markdown text={'<img src=x onerror="alert(1)"> and <script>alert(1)</script>'} />);
    expect(html).not.toContain("<img");
    expect(html).not.toContain("<script");
    expect(html).toContain("&lt;img src=x onerror=&quot;alert(1)&quot;&gt;");
    expect(html).toContain("&lt;script&gt;alert(1)&lt;/script&gt;");
  });

  test("a link keeps only an http(s) or mailto href", () => {
    expect(renderToStaticMarkup(<Markdown text="[the PR](https://example.com/pr/9)" />)).toContain('<a href="https://example.com/pr/9" target="_blank" rel="noreferrer noopener">the PR</a>');
    const bad = renderToStaticMarkup(<Markdown text="[click](javascript:alert(1)) [data](data:text/html,x)" />);
    expect(bad).not.toContain("<a");
    expect(bad).not.toContain("javascript:");
    expect(bad).toContain("<span>click</span>");
  });

  test("Markdown blocks: headings, ordered lists, code, quotes and inline code", () => {
    const html = renderToStaticMarkup(<Markdown text={"# Plan\n\n1. first\n2. second\n\n```\n<b>x</b>\n```\n\n> quoted\n\nuse `bun test` and *now*"} />);
    expect(html).toContain("<h3>Plan</h3>");
    expect(html).toContain("<ol><li>first</li><li>second</li></ol>");
    expect(html).toContain("<pre><code>&lt;b&gt;x&lt;/b&gt;</code></pre>");
    expect(html).toContain("<blockquote>quoted</blockquote>");
    expect(html).toContain("<code>bun test</code>");
    expect(html).toContain("<em>now</em>");
  });

  test("the user's message and inbox events are escaped too", () => {
    const html = render({ row, entries: [entry("owner", "<b>bold?</b>"), entry("event", "<i>pr</i>")] });
    expect(html).toContain("&lt;b&gt;bold?&lt;/b&gt;");
    expect(html).toContain("&lt;i&gt;pr&lt;/i&gt;");
  });
});

describe("the header", () => {
  const head = (r: SessionRow, cap = 5) => renderToStaticMarkup(<SessionHeader row={r} capUsd={cap} />);

  test("the state dot for each state", () => {
    for (const [state, label] of [["live", "Live"], ["idle", "Idle"], ["starting", "Starting"], ["stopped", "Stopped"], ["failed", "Failed"]] as const) {
      const html = head({ ...row, state });
      expect(html).toContain(`ws-dot-${state}`);
      expect(html).toContain(`aria-label="Session ${state}"`);
      expect(html).toContain(label);
    }
  });

  test("today's spend against the cap, and context use", () => {
    expect(head(row)).toContain("$1.23 of $5.00 today · context 50k of 200k (25%)");
    expect(sessionUsage({ ...row, contextTokens: undefined, spendTodayUsd: 0 }, 2)).toBe("$0.00 of $2.00 today");
  });

  test("the cap comes from the workstream when it sets one", () => {
    const html = renderToStaticMarkup(<WorkstreamWindow data={{ ...data, ws: { ...data.ws, coordinator: { mode: "session", dailySpendUsd: 12 } } }} tab="conversation" projectName={() => "shop"} actions={noop} session={session} />);
    expect(html).toContain("of $12.00 today");
  });

  test("the Remote Control link, https only; Stop and Restart; Stop off when stopped; the error when failed", () => {
    const html = head(row);
    expect(html).toContain('<a class="ws-session-remote" href="https://claude.ai/code/abc" target="_blank" rel="noreferrer noopener">open in Claude</a>');
    expect(html).toContain(">Stop</button>");
    expect(html).toContain(">Restart</button>");
    expect(head({ ...row, remoteSessionUrl: "javascript:alert(1)" })).not.toContain("open in Claude");
    expect(head({ ...row, remoteSessionUrl: undefined })).not.toContain("open in Claude");
    expect(head({ ...row, state: "stopped" })).toContain('disabled="">Stop</button>');
    expect(head({ ...row, state: "failed", lastError: "claude crashed 3 times" })).toContain("claude crashed 3 times");
    expect(head({ ...row, lastError: "old" })).not.toContain("old");
  });
});

describe("usesSession: the mode decides (card 6)", () => {
  const ws = data.ws;
  test("no session host, no mode, or mode cards: today's tab, whatever the row or transcript", () => {
    expect(usesSession(ws, undefined)).toBe(false);
    expect(usesSession({ ...ws, coordinator: { mode: "session" } }, undefined)).toBe(false);
    expect(usesSession(ws, { row: { workstreamId: "ws1", state: "idle", spendTodayUsd: 0 }, entries: [entries[0]!] })).toBe(false);
    expect(usesSession({ ...ws, coordinator: { mode: "cards" } }, { row: { workstreamId: "ws1", state: "live", spendTodayUsd: 0 }, entries: [entries[0]!] })).toBe(false);
  });
  test("mode session: the chat, even stopped with no transcript", () => {
    expect(usesSession({ ...ws, coordinator: { mode: "session" } }, { row: { workstreamId: "ws1", state: "stopped", spendTodayUsd: 0 }, entries: [] })).toBe(true);
  });
});

describe("which judgment runs, and the mode switch (card 6)", () => {
  const sessionWs = { ...data.ws, coordinator: { mode: "session" as const } };
  const win = (ws: WindowData["ws"], s: SessionData | undefined, actions: WindowActions = noop) => renderToStaticMarkup(<WorkstreamWindow data={{ ...data, ws }} tab="conversation" projectName={() => "shop"} actions={actions} session={s} />);

  test("the session in use: says so, and offers decision cards", () => {
    const html = win(sessionWs, { ...session, judgment: { runsOn: "session" } });
    expect(html).toContain('role="group" aria-label="Judgment"');
    expect(html).toContain("Judgment runs in the coordinator session.");
    expect(html).toContain(">Use decision cards</button>");
  });

  test("cards while the mode is session: says why (failed, over the cap, no harness)", () => {
    for (const reason of ["the session is failed (claude exited 3); Restart it to go back to the session", "the session reached today's spend cap of $5.00; it is back after UTC midnight", "no claude-cli harness is free"]) {
      const html = win(sessionWs, { ...session, judgment: { runsOn: "cards", reason } });
      expect(html).toContain(`Judgment runs as decision cards: ${reason.split("'").join("&#x27;")}.`);
      // Still the session's chat, so its header and Restart are at hand.
      expect(html).toContain('class="ws-chat"');
    }
    expect(judgmentLine({ runsOn: "cards", reason: "no claude-cli harness is free" })).toBe("Judgment runs as decision cards: no claude-cli harness is free.");
  });

  test("mode cards: today's tab, saying cards run, with a switch to the session; no session host: no switch", () => {
    const html = win(data.ws, { ...session, judgment: { runsOn: "cards", reason: "the workstream is set to decision cards" } });
    expect(html).toContain("Judgment runs as decision cards: the workstream is set to decision cards.");
    expect(html).toContain(">Use the coordinator session</button>");
    expect(html).toContain('class="ws-events"');
    expect(html).not.toContain('class="ws-chat"');
    expect(win(data.ws, undefined)).not.toContain('aria-label="Judgment"');
  });

  test("the switch sends the other mode", () => {
    const sent: string[] = [];
    const bar = (ws: WindowData["ws"]) => JudgmentBar({ ws, onMode: (m) => void sent.push(m) }) as unknown as { props: { children: unknown[] } };
    const click = (ws: WindowData["ws"]) => ((bar(ws).props.children[2] as { props: { onClick: () => void } }).props.onClick());
    click(sessionWs);
    click(data.ws);
    expect(sent).toEqual(["cards", "session"]);
  });
});

describe("the stream", () => {
  class FakeSource implements EventSourceLike {
    onmessage: ((ev: { data: string }) => void) | null = null;
    onerror: ((ev: unknown) => void) | null = null;
    listeners = new Map<string, (ev: { data: string }) => void>();
    closed = false;
    constructor(readonly url: string) {}
    addEventListener(type: string, fn: (ev: { data: string }) => void) {
      this.listeners.set(type, fn);
    }
    close() {
      this.closed = true;
    }
  }

  test("follows from a seq, skips what it has, takes state events, and reopens from the last seq after a drop", async () => {
    const opened: FakeSource[] = [];
    const got: number[] = [];
    const states: string[] = [];
    const stop = followSession("ws 1", 4, { entry: (e) => got.push(e.seq), state: (r) => states.push(r.state) }, (url) => {
      const s = new FakeSource(url);
      opened.push(s);
      return s;
    }, 1);
    expect(opened[0]!.url).toBe(sessionStreamUrl("ws 1", 4));
    expect(opened[0]!.url).toBe("/workstreams/ws%201/session/stream?after=4");
    const send = (s: FakeSource, e: Partial<TranscriptEntry>) => s.onmessage!({ data: JSON.stringify({ workstreamId: "ws 1", at, kind: "assistant", text: "x", ...e }) });
    send(opened[0]!, { seq: 3 });
    send(opened[0]!, { seq: 5 });
    send(opened[0]!, { seq: 5 });
    opened[0]!.onmessage!({ data: "not json" });
    opened[0]!.listeners.get("state")!({ data: JSON.stringify({ ...row, state: "idle" }) });
    expect(got).toEqual([5]);
    expect(states).toEqual(["idle"]);

    opened[0]!.onerror!(new Event("error"));
    expect(opened[0]!.closed).toBe(true);
    await new Promise((r) => setTimeout(r, 10));
    expect(opened[1]!.url).toBe("/workstreams/ws%201/session/stream?after=5");
    send(opened[1]!, { seq: 6 });
    expect(got).toEqual([5, 6]);

    stop();
    expect(opened[1]!.closed).toBe(true);
    opened[1]!.onerror!(new Event("error"));
    await new Promise((r) => setTimeout(r, 10));
    expect(opened).toHaveLength(2);
  });

  test("mergeEntries adds new entries in seq order and drops repeats", () => {
    const a = entries.slice(0, 2);
    expect(mergeEntries(a, [entries[0]!])).toBe(a);
    expect(mergeEntries(a, [entries[3]!, entries[2]!, entries[3]!]).map((e) => e.seq)).toEqual([entries[0]!.seq, entries[1]!.seq, entries[2]!.seq, entries[3]!.seq]);
  });
});
