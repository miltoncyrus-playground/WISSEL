import { afterEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { Database } from "bun:sqlite";
import { randomBytes } from "node:crypto";
import { appendFileSync, existsSync, mkdtempSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { HarnessPool } from "../src/core/harness-pool.ts";
import { pricingModelId, usageCostUsd } from "../src/core/model-catalog.ts";
import type { Project } from "../src/core/types.ts";
import { SqliteBoard } from "../src/services/board.ts";
import { WorkstreamStore } from "../src/services/workstreams.ts";
import { DecisionStore } from "../src/services/decisions.ts";
import { OwnerTaskStore } from "../src/services/owner-tasks.ts";
import { CoordinatorSessionHost, CoordinatorSessionStore, EVENTS_HEADER, OWNER_MESSAGE_HEADER, type CoordinatorSessionDeps } from "../src/services/coordinator-session.ts";
import { CoordinatorTranscript, PROPOSE_ACTION_TOOL, TRANSCRIPT_KINDS, type NewTranscriptEntry } from "../src/services/coordinator-transcript.ts";
import { TranscriptTail, type TailUsage } from "../src/services/coordinator-transcript-tail.ts";
import { FIRST_TURN, Tmux, tmuxSessionName, wisselInput } from "../src/services/coordinator-tmux.ts";

// docs/SDD-coordinator-tmux.md §4.4, §3, card 4: the transcript tailer over
// claude's session JSONL. The unit tests write the JSONL themselves; the
// tmux tests run the stand-in claude in a tmux server of their own
// (`tmux -L wissel-test-<random>`), killed after each test. No model is
// called.

setDefaultTimeout(30_000);
const STAND_IN = join(import.meta.dir, "fixtures", "claude-stream", "claude");
const HAVE_TMUX = Tmux.available();

const cleanups: (() => unknown)[] = [];
afterEach(async () => {
  for (const c of cleanups.splice(0).reverse()) await c();
});

async function waitFor(cond: () => boolean | Promise<boolean>, ms = 10_000, what = "condition"): Promise<void> {
  const end = Date.now() + ms;
  while (!(await cond())) {
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await Bun.sleep(20);
  }
}

const line = (o: unknown) => `${JSON.stringify(o)}\n`;
const user = (content: unknown, extra: Record<string, unknown> = {}) => line({ type: "user", message: { role: "user", content }, ...extra });
const assistant = (id: string, content: unknown[], usage?: Record<string, unknown>, model = "claude-sonnet-5-5") => line({ type: "assistant", message: { id, role: "assistant", model, content, ...(usage ? { usage } : {}) } });

/** A JSONL file and a tailer over it, its offset kept in a session row. */
function tailWorld(opts: { db?: Database; dir?: string; pasted?: string[] } = {}) {
  const dir = opts.dir ?? mkdtempSync(join(tmpdir(), "wissel-tail-"));
  const path = join(dir, "session.jsonl");
  const db = opts.db ?? new Database(":memory:");
  const store = new CoordinatorSessionStore(db);
  const id = "ws-1";
  if (!store.get(id)) store.update(id, { transcriptPath: path, transcriptOffset: 0 });
  const entries: NewTranscriptEntry[] = [];
  const logs: string[] = [];
  const usages: TailUsage[] = [];
  const notes: string[] = [];
  const pasted = opts.pasted ?? [FIRST_TURN];
  const tail = (extra: { pollMs?: number; watch?: boolean } = {}) =>
    new TranscriptTail({
      position: () => {
        const r = store.get(id)!;
        return { path: r.transcriptPath, offset: r.transcriptOffset };
      },
      setOffset: (offset) => void store.update(id, { transcriptOffset: offset }),
      record: (e) => void entries.push(e),
      wisselInput: (t) => wisselInput(pasted, t),
      onUsage: (u) => void usages.push(u),
      onToolUse: (name, input) => {
        if (name === "mcp__wissel__note") notes.push(String((input as { text?: unknown }).text));
      },
      pollMs: extra.pollMs ?? 0,
      watch: extra.watch ?? false,
      log: (l) => void logs.push(l),
    });
  const offset = () => store.get(id)!.transcriptOffset;
  return { dir, path, db, store, id, entries, logs, usages, notes, pasted, tail, offset, write: (s: string) => appendFileSync(path, s) };
}

describe("the transcript tailer", () => {
  test("a scripted JSONL: the first turn as an event, input the board recorded when it sent it not again, typed lines as the owner's, assistant text, tool calls, results and the gate as today", async () => {
    const t = tailWorld({ pasted: [FIRST_TURN, `${EVENTS_HEADER}\ncard CHK-2 is done`, "a triage turn"] });
    writeFileSync(t.path, "");
    t.write(line({ type: "summary", summary: "older" }));
    t.write(user(FIRST_TURN));
    t.write(assistant("msg_1", [{ type: "text", text: "Ready." }], { input_tokens: 10, output_tokens: 2 }));
    t.write(user(`${EVENTS_HEADER}\ncard CHK-2 is done`));
    t.write(assistant("msg_2", [{ type: "text", text: "Noting it. " }]));
    t.write(assistant("msg_2", [{ type: "text", text: "Done." }]));
    t.write(assistant("msg_2", [{ type: "tool_use", id: "toolu_1", name: "mcp__wissel__note", input: { text: "CHK-2 landed" } }]));
    t.write(user([{ type: "tool_result", tool_use_id: "toolu_1", content: "ok" }]));
    t.write(assistant("msg_3", [{ type: "tool_use", id: "toolu_2", name: PROPOSE_ACTION_TOOL, input: { kind: "merge" } }]));
    t.write(user([{ type: "tool_result", tool_use_id: "toolu_2", content: [{ type: "text", text: JSON.stringify({ verdict: "queued", rule: "merge-needs-owner" }) }] }]));
    t.write(user("a triage turn"));
    // After a board restart (nothing remembered): its headers tell.
    t.write(user(`${OWNER_MESSAGE_HEADER}\nsent before the restart`));
    t.write(user("what is left on checkout?"));
    t.write(user([{ type: "text", text: "and the tests?" }]));
    t.write(user("a triage turn"));
    t.write(user("<command-name>/model</command-name>\n<command-message>model</command-message>\n<command-args>sonnet</command-args>"));
    t.write(user("<local-command-stdout>Set model to sonnet</local-command-stdout>"));
    t.write(user("Caveat: the messages below were generated by the user", { isMeta: true }));
    t.write(user("a subagent's prompt", { isSidechain: true }));
    t.write(user([{ type: "text", text: "[Request interrupted by user]" }]));
    await t.tail().read();

    expect(t.entries.map((e) => [e.kind, e.text])).toEqual([
      ["event", FIRST_TURN],
      ["assistant", "Ready."],
      ["assistant", "Noting it. Done."],
      ["tool-call", "CHK-2 landed"],
      ["tool-result", "ok"],
      ["tool-call", "propose_action"],
      ["tool-result", JSON.stringify({ verdict: "queued", rule: "merge-needs-owner" })],
      ["gate", "queued"],
      ["owner", "what is left on checkout?"],
      ["owner", "and the tests?"],
      ["owner", "a triage turn"],
      ["owner", "/model sonnet"],
      ["system", "[Request interrupted by user]"],
    ]);
    expect(t.entries[1]!.data).toEqual({ messageId: "msg_1" });
    expect(t.entries[4]!.data).toEqual({ toolUseId: "toolu_1", name: "mcp__wissel__note" });
    expect(t.entries[8]!.data).toEqual({ via: "terminal" });
    expect(t.notes).toEqual(["CHK-2 landed"]);
    // Each pasted text matched once: the same words typed later are the owner's.
    expect(t.pasted).toEqual([]);
    expect(t.offset()).toBe(statSync(t.path).size);
    expect(t.logs).toEqual([]);
  });

  test("a partial last line is left for the next read, and completed there", async () => {
    const t = tailWorld();
    const first = user("one");
    const second = assistant("msg_1", [{ type: "text", text: "two, with ünïcode" }]);
    const cut = Math.floor(second.length / 2);
    writeFileSync(t.path, first + second.slice(0, cut));
    const tail = t.tail();
    await tail.read();
    expect(t.entries.map((e) => e.text)).toEqual(["one"]);
    expect(t.offset()).toBe(Buffer.byteLength(first));

    t.write(second.slice(cut));
    await tail.read();
    expect(t.entries.map((e) => e.text)).toEqual(["one", "two, with ünïcode"]);
    expect(t.offset()).toBe(statSync(t.path).size);
    expect(t.logs).toEqual([]);
  });

  test("a line that doesn't parse is skipped and logged once", async () => {
    const t = tailWorld();
    writeFileSync(t.path, user("before") + "{not json\n" + user("after"));
    const tail = t.tail();
    await tail.read();
    expect(t.entries.map((e) => e.text)).toEqual(["before", "after"]);
    expect(t.logs).toHaveLength(1);
    expect(t.logs[0]).toContain("doesn't parse");
    expect(t.logs[0]).toContain("{not json");

    t.write(user("later"));
    await tail.read();
    await tail.read();
    expect(t.entries.map((e) => e.text)).toEqual(["before", "after", "later"]);
    expect(t.logs).toHaveLength(1);
  });

  test("usage per assistant message: priced once per message, to spend and contextTokens", async () => {
    const t = tailWorld();
    const u1 = { input_tokens: 1000, cache_read_input_tokens: 10_000, cache_creation_input_tokens: 2000, output_tokens: 10 };
    // claude writes one line per content block, each with the usage so far.
    writeFileSync(t.path, assistant("msg_1", [{ type: "text", text: "a" }], u1) + assistant("msg_1", [{ type: "tool_use", id: "t1", name: "mcp__wissel__board", input: {} }], { ...u1, output_tokens: 500 }));
    const tail = t.tail();
    await tail.read();
    // Sonnet 5.5 at $2 / $10 per million: input 1000 + reads 0.1 x 10000 +
    // writes 1.25 x 2000 = 4500 input units, and 500 output.
    expect(t.usages).toHaveLength(1);
    expect(t.usages[0]!.spentUsd).toBeCloseTo((4500 * 2 + 500 * 10) / 1e6, 10);
    expect(t.usages[0]!.contextTokens).toBe(13_000);

    // The next message, on a dated id with the 1M-context suffix, and a
    // model with no price: counted toward the context, not the spend, and
    // logged once.
    t.write(assistant("msg_2", [{ type: "text", text: "b" }], { input_tokens: 20_000, output_tokens: 100 }, "claude-sonnet-5-5-20261001[1m]"));
    t.write(assistant("msg_3", [{ type: "text", text: "c" }], { input_tokens: 30_000, output_tokens: 100 }, "some-future-model"));
    t.write(assistant("msg_4", [{ type: "text", text: "d" }], { input_tokens: 31_000, output_tokens: 100 }, "some-future-model"));
    await tail.read();
    expect(t.usages[1]!.spentUsd).toBeCloseTo((20_000 * 2 + 100 * 10) / 1e6, 10);
    expect(t.usages[1]!.contextTokens).toBe(31_000);
    expect(t.logs.filter((l) => l.includes("no price for model some-future-model"))).toHaveLength(1);
  });

  test("usageCostUsd: the catalog's prices, cache reads and writes, unknown models unpriced", () => {
    expect(pricingModelId("claude-opus-5-5-20261001")).toBe("claude-opus-5-5");
    expect(pricingModelId("claude-opus-5-5[1m]")).toBe("claude-opus-5-5");
    expect(usageCostUsd("claude-opus-5-5", { input_tokens: 1_000_000, output_tokens: 1_000_000 })).toBeCloseTo(24, 10);
    // The TTL split, when claude gives it, wins over the total.
    expect(usageCostUsd("claude-opus-5-5", { cache_creation_input_tokens: 3000, cache_creation: { ephemeral_5m_input_tokens: 1000, ephemeral_1h_input_tokens: 2000 } })).toBeCloseTo(((1.25 * 1000 + 2 * 2000) * 4) / 1e6, 10);
    expect(usageCostUsd("stand-in", { input_tokens: 5 })).toBeUndefined();
  });

  test("a restart resumes from the stored offset: nothing read twice, nothing missed", async () => {
    const dir = mkdtempSync(join(tmpdir(), "wissel-tail-"));
    const db = new Database(join(dir, "board.db"));
    const before = tailWorld({ db, dir });
    writeFileSync(before.path, user("one") + assistant("msg_1", [{ type: "text", text: "two" }], { input_tokens: 1000, output_tokens: 10 }));
    await before.tail().read();
    expect(before.entries.map((e) => e.text)).toEqual(["one", "two"]);
    const stored = before.offset();
    expect(stored).toBe(statSync(before.path).size);
    db.close();

    // The board restarts: a new store over the same database, a new tailer.
    const db2 = new Database(join(dir, "board.db"));
    const after = tailWorld({ db: db2, dir });
    expect(after.offset()).toBe(stored);
    after.write(user("three"));
    await after.tail().read();
    expect(after.entries.map((e) => e.text)).toEqual(["three"]);
    expect(after.usages).toEqual([]);
    expect(after.offset()).toBe(statSync(after.path).size);
  });

  test("a file shorter than the offset is read from its start, logged once", async () => {
    const t = tailWorld();
    writeFileSync(t.path, user("one") + user("two"));
    const tail = t.tail();
    await tail.read();
    writeFileSync(t.path, user("new"));
    await tail.read();
    await tail.read();
    expect(t.entries.map((e) => e.text)).toEqual(["one", "two", "new"]);
    expect(t.logs.filter((l) => l.includes("shorter"))).toHaveLength(1);
  });

  test("start follows the file (fs.watch and the poll) until stop", async () => {
    const t = tailWorld();
    const tail = t.tail({ pollMs: 50, watch: true });
    // No file yet: the poll finds it once claude writes it.
    tail.start();
    cleanups.push(() => tail.stop());
    await Bun.sleep(80);
    writeFileSync(t.path, user("one"));
    await waitFor(() => t.entries.length === 1, 5000, "the first line");
    t.write(user("two"));
    await waitFor(() => t.entries.length === 2, 5000, "the second line");
    tail.stop();
    t.write(user("three"));
    await Bun.sleep(200);
    expect(t.entries.map((e) => e.text)).toEqual(["one", "two"]);
  });

  test("the terminal kind is a transcript kind", () => {
    expect(TRANSCRIPT_KINDS).toContain("terminal");
    const transcript = new CoordinatorTranscript(new Database(":memory:"));
    const e = transcript.append("ws-1", { kind: "terminal", text: "the owner attached from a terminal", data: { who: "owner", from: "tmux" } });
    expect(transcript.last("ws-1")).toEqual([e]);
  });
});

// ---------------------------------------------------------------------------
// The tmux host starts and stops the tailer.

const HOOK_EVENTS = ["SessionStart", "UserPromptSubmit", "PreToolUse", "Stop"];
const hooksTo = (file: string) => ({ hooks: Object.fromEntries(HOOK_EVENTS.map((e) => [e, [{ ...(e === "PreToolUse" ? { matcher: "*" } : {}), hooks: [{ type: "command", command: `cat >> '${file}'; echo >> '${file}'` }] }]])) });

function world(script: unknown = {}, dailySpendUsd?: number) {
  const dir = mkdtempSync(join(tmpdir(), "wissel-coord-tail-"));
  const scriptPath = join(dir, "script.json");
  const hooksLog = join(dir, "hooks.jsonl");
  writeFileSync(scriptPath, JSON.stringify(script));
  const board = new SqliteBoard();
  const workstreams = new WorkstreamStore(board.db);
  const ownerTasks = new OwnerTaskStore(board.db, board);
  const store = new CoordinatorSessionStore(board.db);
  const transcript = new CoordinatorTranscript(board.db);
  const created = workstreams.create({ name: "Checkout flow", ticket: "CHK-1", projects: [], coordinator: { mode: "session", host: "tmux", ...(dailySpendUsd !== undefined ? { dailySpendUsd } : {}) } });
  if (!created.ok) throw new Error(created.error);
  const ws = created.workstream;
  const socket = `wissel-test-${randomBytes(4).toString("hex")}`;
  const tmux = new Tmux({ socket, systemdScope: false });
  cleanups.push(() => tmux.killServer());
  const project: Project = { id: "p1", name: "Wissel", path: "/repo/wissel", source: "local", createdAt: "2026-11-01T00:00:00.000Z" } as Project;
  const deps: CoordinatorSessionDeps = {
    store,
    workstreams,
    projects: async () => [project],
    board,
    ownerTasks,
    decisions: new DecisionStore(board.db),
    harnesses: HarnessPool.from([{ id: "h1", tool: "claude-cli", label: "Main", enabled: true, env: { CLAUDE_CONFIG_DIR: join(dir, "cfg") } }]),
    homeDir: dir,
    command: [process.execPath, STAND_IN],
    extraEnv: { FAKE_CLAUDE_SCRIPT: scriptPath },
    transcript,
    isTrusted: async () => true,
    instructions: async () => "STANDING INSTRUCTIONS",
    signIn: () => true,
    tickMs: 0,
    batchMs: 50,
    log: () => {},
    tmux: { socket, systemdScope: false, pollMs: 200, exitWaitMs: 3000, tailPollMs: 100, hooksSettings: () => hooksTo(hooksLog) },
  };
  const host = new CoordinatorSessionHost(deps);
  cleanups.push(() => host.dispose());
  // The hooks file's lines go to the host, as card 2's route will send them.
  let offset = 0;
  const timer = setInterval(() => {
    if (!existsSync(hooksLog)) return;
    const text = readFileSync(hooksLog).subarray(offset).toString();
    const end = text.lastIndexOf("\n");
    if (end === -1) return;
    offset += Buffer.byteLength(text.slice(0, end + 1));
    for (const l of text.slice(0, end).split("\n")) if (l.trim()) void host.hook(ws.id, JSON.parse(l));
  }, 20);
  cleanups.push(() => clearInterval(timer));
  const entries = () => transcript.last(ws.id).filter((e) => e.kind !== "system");
  return { ws, host, tmux, store, ownerTasks, entries, name: tmuxSessionName(ws.id) };
}

if (!HAVE_TMUX) test.skip("the tmux tailer tests need tmux, which is not installed here", () => {});

describe.skipIf(!HAVE_TMUX)("the tmux host's transcript", () => {
  test("the chat shows the session's turns from its JSONL: the first turn as an event, board-sent input once with its kind, typed lines as the owner's", async () => {
    const w = world();
    expect(await w.host.start(w.ws.id)).toEqual({ ok: true });
    await waitFor(() => w.host.row(w.ws.id).state === "live", 10_000, "live");
    await waitFor(() => w.entries().some((e) => e.kind === "assistant"), 5000, "the first reply");
    expect(w.entries().map((e) => [e.kind, e.text])).toEqual([
      ["event", FIRST_TURN],
      ["assistant", `reply 1: ${FIRST_TURN}`],
    ]);

    // Sent from the board: recorded once, when sent (owner and event), and
    // not again when the tailer reads the nudge back.
    const replyTo = (n: number, text: string) => `reply ${n}: ${text.replace(/\s+/g, " ").slice(0, 80)}`;
    const ownerNudge = "1 owner message. Call wissel_inbox.";
    const eventNudge = "1 new event and 1 owner message. Call wissel_inbox.";
    expect(await w.host.sendOwnerMessage(w.ws.id, "hi")).toEqual({ ok: true });
    await waitFor(() => w.entries().some((e) => e.text === replyTo(2, ownerNudge)), 10_000, "the owner's turn");
    await waitFor(() => w.host.row(w.ws.id).busy === false, 10_000, "idle");
    w.host.sendEvent(w.ws.id, "- card CHK-2 is done");
    await waitFor(() => w.entries().some((e) => e.text === replyTo(3, eventNudge)), 10_000, "the events turn");
    expect(w.host.inbox(w.ws.id)).toEqual([`${OWNER_MESSAGE_HEADER}\nhi`, `${EVENTS_HEADER}\n- card CHK-2 is done`]);
    await waitFor(() => w.host.row(w.ws.id).busy === false, 10_000, "idle");
    // Typed in the terminal by someone attached: the owner's own turn.
    expect(await w.tmux.typeAndSubmit(w.name, "typed by me")).toBe(true);
    await waitFor(() => w.entries().some((e) => e.text === replyTo(4, "typed by me")), 10_000, "the typed turn");
    const row = w.host.row(w.ws.id);
    await waitFor(() => w.host.row(w.ws.id).transcriptOffset === statSync(row.transcriptPath!).size, 5000, "the offset kept");
    expect(w.entries().slice(2).map((e) => [e.kind, e.text])).toEqual([
      ["owner", "hi"],
      ["assistant", replyTo(2, ownerNudge)],
      ["event", "- card CHK-2 is done"],
      ["assistant", replyTo(3, eventNudge)],
      ["owner", "typed by me"],
      ["assistant", replyTo(4, "typed by me")],
    ]);
    expect(w.entries().find((e) => e.text === "typed by me")!.data).toEqual({ via: "terminal" });
    // The stand-in's model has no price: context, but no spend.
    expect(w.host.row(w.ws.id)).toMatchObject({ spendTodayUsd: 0, contextTokens: 4000 });

    // Stopped: the tailer reads no more.
    await w.host.stop(w.ws.id);
    const count = w.entries().length;
    appendFileSync(row.transcriptPath!, `${JSON.stringify({ type: "user", message: { role: "user", content: "after the stop" } })}\n`);
    await Bun.sleep(300);
    expect(w.entries()).toHaveLength(count);
  });

  test("usage feeds today's spend, and the spend cap stops the tmux session for the day", async () => {
    const w = world({ model: "claude-sonnet-5-5", turns: [{ inputTokens: 1_000_000, outputTokens: 50 }] }, 0.5);
    expect(await w.host.start(w.ws.id)).toEqual({ ok: true });
    await waitFor(() => w.host.row(w.ws.id).state === "stopped", 15_000, "stopped at the cap");
    const row = w.host.row(w.ws.id);
    expect(row.spendTodayUsd).toBeCloseTo((1_000_000 * 2 + 50 * 10) / 1e6, 10);
    expect(row.contextTokens).toBe(1_000_000);
    expect(row.capDay).toBeDefined();
    expect(row.lastError).toContain("reached the cap of $0.50");
    expect(w.ownerTasks.list("open").map((t) => t.title)).toContain("The coordinator session for Checkout flow reached its daily spend cap");
    await waitFor(async () => !(await w.tmux.hasSession(w.name)), 10_000, "the tmux session gone");
    expect(w.host.judgment(w.ws.id).runsOn).toBe("cards");
  });
});
