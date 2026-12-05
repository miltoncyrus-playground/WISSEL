import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, test } from "vitest";
import { usesTmux, type SessionData, type SessionRow, type WindowData } from "../src/coordinator";
import { JudgmentBar, TerminalPanel, WorkstreamWindow, type WindowActions, type WindowTab } from "../src/screens/CoordinatorScreen";
import { connectTerminal, terminalPath, terminalUrl, TOKEN_NAME, type SocketLike, type TerminalDeps, type TerminalView } from "../src/terminal";

// docs/SDD-coordinator-tmux.md §4.5, §4.7, card 6: the Terminal tab for a
// session on the tmux host, its connection, the attach line and the host
// selector.

const at = "2026-12-04T09:15:00Z";
const ATTACH = "tmux -L wissel attach -t wissel-coord-ws1";
const SIGN_IN_OFF = "the browser terminal needs sign-in on (WISSEL_AUTH=tokens): without it nobody can be told apart, so nobody gets a terminal";

const row: SessionRow = { workstreamId: "ws1", state: "live", spendTodayUsd: 0.5, host: "tmux", tmuxSession: "wissel-coord-ws1" };
const tmuxSession: SessionData = { row, entries: [{ seq: 1, workstreamId: "ws1", at, kind: "assistant", text: "Ready." }], attach: ATTACH };
const streamSession: SessionData = { row: { ...row, host: "stream", tmuxSession: undefined }, entries: [] };

const base: WindowData = {
  ws: { id: "ws1", name: "Checkout", projects: [{ projectId: "p1", role: "decide", decideAlone: [], mustAsk: [], never: [] }] },
  plans: [],
  decisions: [],
  ownerTasks: [],
  inbox: [],
  duties: [],
  channel: [],
  gateLog: [],
  shadow: false,
};
const onTmux = { ...base.ws, coordinator: { mode: "session" as const, host: "tmux" as const } };
const onStream = { ...base.ws, coordinator: { mode: "session" as const } };
const noop: WindowActions = { onTab: () => {}, onFlip: () => {}, onDone: () => {}, onSend: () => {}, onRole: () => {}, onDuty: () => {}, onShadow: () => {}, onStatus: () => {}, onRestart: () => {}, onHold: () => {}, onRelease: () => {} };
const win = (ws: WindowData["ws"], s: SessionData | undefined, tab: WindowTab = "conversation") => renderToStaticMarkup(<WorkstreamWindow data={{ ...base, ws }} tab={tab} projectName={() => "shop"} actions={noop} session={s} />);

/** Finds an element in a component's returned tree (host elements only;
 *  nested components are not rendered). */
type El = { type: unknown; props: Record<string, unknown> & { children?: unknown } };
function find(node: unknown, pred: (e: El) => boolean): El | undefined {
  if (Array.isArray(node)) {
    for (const n of node) {
      const f = find(n, pred);
      if (f) return f;
    }
    return undefined;
  }
  if (!node || typeof node !== "object" || !("props" in node)) return undefined;
  const el = node as El;
  if (pred(el)) return el;
  return find(el.props.children, pred);
}
const textOf = (node: unknown): string => (typeof node === "string" ? node : Array.isArray(node) ? node.map(textOf).join("") : node && typeof node === "object" && "props" in node ? textOf((node as El).props.children) : "");

describe("the Terminal tab is shown only for a tmux session", () => {
  test("mode session on the tmux host: a Terminal tab beside Conversation", () => {
    const html = win(onTmux, tmuxSession);
    expect(html).toContain('role="tab" aria-selected="false">Terminal</button>');
    expect(html.indexOf(">Conversation</button>")).toBeLessThan(html.indexOf(">Terminal</button>"));
  });

  test("the stream host, mode cards, or no session host: no Terminal tab", () => {
    expect(win(onStream, streamSession)).not.toContain(">Terminal</button>");
    expect(win({ ...base.ws, coordinator: { mode: "cards", host: "tmux" } }, tmuxSession)).not.toContain(">Terminal</button>");
    expect(win(onTmux, undefined)).not.toContain(">Terminal</button>");
  });

  test("asked for on a stream session, the window shows Conversation instead", () => {
    const html = win(onStream, streamSession, "terminal");
    expect(html).toContain('role="tabpanel" aria-label="Conversation"');
    expect(html).not.toContain('aria-label="Terminal"');
  });

  test("the tab: the state dot, the connection, Reconnect, the attach line with Copy, and the screen", () => {
    const html = win(onTmux, tmuxSession, "terminal");
    expect(html).toContain('role="tab" aria-selected="true">Terminal</button>');
    expect(html).toContain('role="group" aria-label="Terminal"');
    expect(html).toContain('aria-label="Session live"');
    expect(html).toContain("Connecting…");
    expect(html).toContain(">Reconnect</button>");
    expect(html).toContain(`<code class="ws-attach-line">${ATTACH}</code>`);
    expect(html).toContain('aria-label="Copy the attach command">Copy</button>');
    expect(html).toContain('class="ws-term-screen"');
    // Not the chat: that stays on Conversation.
    expect(html).not.toContain('class="ws-chat"');
  });

  test("the session header shows the attach line for a tmux session, not for a stream one", () => {
    expect(win(onTmux, tmuxSession)).toContain(`<code class="ws-attach-line">${ATTACH}</code>`);
    expect(win(onStream, streamSession)).not.toContain("ws-attach-line");
  });

  test("usesTmux: the workstream's host, or a tmux session still running after a switch back", () => {
    expect(usesTmux(onTmux, { ...tmuxSession, row: { ...row, host: undefined, state: "stopped" } })).toBe(true);
    expect(usesTmux(onStream, tmuxSession)).toBe(true);
    expect(usesTmux(onStream, { ...tmuxSession, row: { ...row, state: "stopped" } })).toBe(false);
    expect(usesTmux(onStream, streamSession)).toBe(false);
    expect(usesTmux(onTmux, undefined)).toBe(false);
  });
});

describe("the panel", () => {
  const panel = (view: TerminalView, onReconnect?: () => void) => <TerminalPanel row={row} view={view} attach={ATTACH} onReconnect={onReconnect} />;

  test("a board.read member gets the read-only badge; someone who can type does not", () => {
    expect(renderToStaticMarkup(panel({ status: "open", readOnly: true }))).toContain(">Read-only</span>");
    expect(renderToStaticMarkup(panel({ status: "open", readOnly: true }))).toContain("Connected");
    expect(renderToStaticMarkup(panel({ status: "open", readOnly: false }))).not.toContain("Read-only");
  });

  test("with sign-in off, the tab says why, in the board's own words, and hides the screen", () => {
    const html = renderToStaticMarkup(panel({ status: "refused", readOnly: false, message: SIGN_IN_OFF }));
    expect(html).toContain(`<p class="ws-term-message">${SIGN_IN_OFF}</p>`);
    expect(html).toContain("Not connected");
    expect(html).toContain('class="ws-term-screen" hidden=""');
  });

  test("closed: says so, with the reason, and Reconnect is there", () => {
    const html = renderToStaticMarkup(panel({ status: "closed", readOnly: false, message: "the tmux session ended" }));
    expect(html).toContain("Disconnected");
    expect(html).toContain("the tmux session ended");
    expect(html).toContain(">Reconnect</button>");
  });

  test("Reconnect calls back", () => {
    let n = 0;
    const tree = TerminalPanel({ row, view: { status: "closed", readOnly: false }, attach: ATTACH, onReconnect: () => void n++ });
    const button = find(tree, (e) => e.type === "button" && textOf(e.props.children) === "Reconnect");
    expect(button).toBeDefined();
    (button!.props.onClick as () => void)();
    expect(n).toBe(1);
  });
});

describe("the host selector, where the mode is set", () => {
  test("shows the workstream's host, stream by default", () => {
    expect(renderToStaticMarkup(<JudgmentBar ws={onTmux} />)).toContain('<option value="tmux" selected="">in a terminal (tmux)</option>');
    expect(renderToStaticMarkup(<JudgmentBar ws={onStream} />)).toContain('<option value="stream" selected="">in the background (stream)</option>');
    expect(renderToStaticMarkup(<JudgmentBar ws={onStream} />)).toContain('aria-label="Session host"');
  });

  test("a choice sends the host", () => {
    const sent: string[] = [];
    const tree = JudgmentBar({ ws: onStream, onHost: (h) => void sent.push(h) });
    const select = find(tree, (e) => e.type === "select");
    (select!.props.onChange as (e: { target: { value: string } }) => void)({ target: { value: "tmux" } });
    expect(sent).toEqual(["tmux"]);
  });

  test("the window wires it", () => {
    expect(win(onStream, streamSession)).toContain('aria-label="Session host"');
  });
});

describe("the connection", () => {
  class FakeSocket implements SocketLike {
    binaryType = "blob";
    onopen: ((ev: unknown) => void) | null = null;
    onmessage: ((ev: { data: unknown }) => void) | null = null;
    onclose: ((ev: { code: number; reason: string }) => void) | null = null;
    onerror: ((ev: unknown) => void) | null = null;
    sent: (string | Uint8Array)[] = [];
    closed?: { code?: number; reason?: string };
    constructor(readonly url: string) {}
    send(data: string | Uint8Array) {
      this.sent.push(data);
    }
    close(code?: number, reason?: string) {
      this.closed = { code, reason };
    }
  }
  const tick = () => new Promise((r) => setTimeout(r, 0));

  function setup(opts: { refusal?: string } = {}) {
    const sockets: FakeSocket[] = [];
    const calls: string[] = [];
    const deps: TerminalDeps = {
      openSocket: (url) => {
        const s = new FakeSocket(url);
        sockets.push(s);
        return s;
      },
      mintToken: async () => {
        calls.push("mint");
        return { id: "tok1", secret: "wsl_secret" };
      },
      revokeToken: async (id) => void calls.push(`revoke ${id}`),
      refusalReason: async () => {
        calls.push("reason");
        return opts.refusal;
      },
    };
    const views: TerminalView[] = [];
    const written: (Uint8Array | string)[] = [];
    const conn = connectTerminal("ws://board/workstreams/ws1/session/terminal", { write: (d) => void written.push(d) }, (v) => void views.push(v), deps);
    return { sockets, calls, views, written, conn };
  }

  test("the URL is the page's own origin, ws or wss; nothing secret in it", () => {
    expect(terminalUrl({ protocol: "http:", host: "localhost:8787" }, "ws 1")).toBe("ws://localhost:8787/workstreams/ws%201/session/terminal");
    expect(terminalUrl({ protocol: "https:", host: "board.example" }, "ws1")).toBe("wss://board.example/workstreams/ws1/session/terminal");
    expect(terminalPath("ws1")).toBe("/workstreams/ws1/session/terminal");
    expect(TOKEN_NAME).toBe("browser terminal");
  });

  test("the token goes in the first message and is revoked once the board answers; output flows; keys and size go once open", async () => {
    const { sockets, calls, views, written, conn } = setup();
    const ws = sockets[0]!;
    expect(ws.binaryType).toBe("arraybuffer");
    expect(views.at(-1)).toEqual({ status: "connecting", readOnly: false });
    conn.keys("early");
    conn.resize(100, 30);
    expect(ws.sent).toEqual([]);

    ws.onopen!({});
    await tick();
    expect(calls).toEqual(["mint"]);
    expect(ws.sent).toEqual([JSON.stringify({ token: "wsl_secret" })]);

    ws.onmessage!({ data: JSON.stringify({ type: "ready", readOnly: false, session: "wissel-coord-ws1" }) });
    expect(calls).toEqual(["mint", "revoke tok1"]);
    expect(views.at(-1)).toEqual({ status: "open", readOnly: false });
    // The size it was given before it opened goes now.
    expect(ws.sent[1]).toBe(JSON.stringify({ type: "resize", cols: 100, rows: 30 }));

    ws.onmessage!({ data: new TextEncoder().encode("> ").buffer });
    expect(new TextDecoder().decode(written[0] as Uint8Array)).toBe("> ");

    conn.keys("hi\r");
    expect(new TextDecoder().decode(ws.sent[2] as Uint8Array)).toBe("hi\r");

    ws.onclose!({ code: 1000, reason: "the tmux session ended" });
    expect(views.at(-1)).toEqual({ status: "closed", readOnly: false, message: "the tmux session ended" });
    // Revoked once only.
    expect(calls.filter((c) => c.startsWith("revoke"))).toHaveLength(1);
  });

  test("read-only: the badge's view, and no keys or size leave the browser", async () => {
    const { sockets, views, conn } = setup();
    const ws = sockets[0]!;
    ws.onopen!({});
    await tick();
    ws.onmessage!({ data: JSON.stringify({ type: "ready", readOnly: true, session: "wissel-coord-ws1" }) });
    expect(views.at(-1)).toEqual({ status: "open", readOnly: true });
    conn.keys("rm -rf\r");
    conn.resize(80, 24);
    expect(ws.sent).toEqual([JSON.stringify({ token: "wsl_secret" })]);
  });

  test("sign-in off: the upgrade is refused before it opens, so no token is minted and the tab shows the route's 403 reason", async () => {
    const { sockets, calls, views } = setup({ refusal: SIGN_IN_OFF });
    sockets[0]!.onerror!({});
    sockets[0]!.onclose!({ code: 1006, reason: "" });
    await tick();
    expect(calls).toEqual(["reason"]);
    expect(views.at(-1)).toEqual({ status: "refused", readOnly: false, message: SIGN_IN_OFF });
  });

  test("a refusal after the token (no board.read) shows the board's reason", async () => {
    const { sockets, calls, views } = setup();
    const ws = sockets[0]!;
    ws.onopen!({});
    await tick();
    ws.onmessage!({ data: JSON.stringify({ type: "error", error: "the terminal needs board.read on this workstream to watch, policy.edit to type" }) });
    ws.onclose!({ code: 4403, reason: "the terminal needs board.read" });
    await tick();
    expect(views.at(-1)).toEqual({ status: "refused", readOnly: false, message: "the terminal needs board.read on this workstream to watch, policy.edit to type" });
    expect(calls).toEqual(["mint", "revoke tok1"]);
  });

  test("close (leaving the tab, or Reconnect) closes the socket and shows nothing more", async () => {
    const { sockets, views, conn } = setup();
    const ws = sockets[0]!;
    conn.close();
    expect(ws.closed).toEqual({ code: 1000, reason: "closed" });
    const before = views.length;
    ws.onclose!({ code: 1000, reason: "closed" });
    await tick();
    expect(views).toHaveLength(before);
  });
});
