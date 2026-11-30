import { afterEach, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createApp } from "../src/api/server.ts";
import { Registry } from "../src/core/registry.ts";
import { HarnessPool } from "../src/core/harness-pool.ts";
import { SqliteBoard } from "../src/services/board.ts";
import { WorkstreamStore } from "../src/services/workstreams.ts";
import { DecisionStore } from "../src/services/decisions.ts";
import { OwnerTaskStore } from "../src/services/owner-tasks.ts";
import { CoordinatorSessionHost, CoordinatorSessionStore, OWNER_MESSAGE_HEADER, SIGN_IN_REQUIRED } from "../src/services/coordinator-session.ts";
import { AuthorizationLog, withAuthorizationRecords } from "../src/services/authorization.ts";
import { PolicyRevisions } from "../src/services/policy-revision.ts";
import { requirementFor } from "../src/services/permissions.ts";
import { CoordinatorTranscript, PROPOSE_ACTION_TOOL, StreamTranscriber, TRANSCRIPT_PAGE, type TranscriptEntry } from "../src/services/coordinator-transcript.ts";

// docs/SDD-coordinator-session.md §3, §4.4, §5, §6, card 4: the transcript
// store, the entries a scripted stand-in stream makes, the SSE stream and
// start, stop and restart. No model is called.

const STAND_IN = join(import.meta.dir, "fixtures", "claude-stream", "claude");

const cleanups: (() => Promise<unknown>)[] = [];
afterEach(async () => {
  await Promise.all(cleanups.splice(0).map((c) => c()));
});

async function waitFor(cond: () => boolean | Promise<boolean>, ms = 5000, what = "condition"): Promise<void> {
  const end = Date.now() + ms;
  while (!(await cond())) {
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await Bun.sleep(10);
  }
}

/** The verdict C2's propose_action returns (src/mcp/wissel-coordinator.ts). */
const ASKED = { verdict: "asked", status: "asked", rule: "mustAsk: pr.merge-forward", ownerTaskId: "ot-1" };

describe("the coordinator_transcript table", () => {
  test("seq increases per workstream from 1; last() is the newest page, oldest first; after() resumes", () => {
    let t = 0;
    const tr = new CoordinatorTranscript(new Database(":memory:"), () => new Date(Date.UTC(2026, 10, 30, 10, 0, t++)));
    const a1 = tr.append("a", { kind: "event", text: "one" });
    const b1 = tr.append("b", { kind: "owner", text: "hi" });
    const a2 = tr.append("a", { kind: "assistant", text: "two", data: { messageId: "m1" } });
    expect([a1.seq, b1.seq, a2.seq]).toEqual([1, 1, 2]);
    expect(a2).toEqual({ seq: 2, workstreamId: "a", at: "2026-11-30T10:00:02.000Z", kind: "assistant", text: "two", data: { messageId: "m1" } });
    for (let i = 3; i <= TRANSCRIPT_PAGE + 5; i++) tr.append("a", { kind: "system", text: `line ${i}` });
    const page = tr.last("a");
    expect(page).toHaveLength(TRANSCRIPT_PAGE);
    expect(page[0]!.seq).toBe(6);
    expect(page.at(-1)!.seq).toBe(TRANSCRIPT_PAGE + 5);
    expect(tr.after("a", TRANSCRIPT_PAGE + 3).map((e) => e.seq)).toEqual([TRANSCRIPT_PAGE + 4, TRANSCRIPT_PAGE + 5]);
    expect(tr.after("b", 0)).toEqual([{ seq: 1, workstreamId: "b", at: "2026-11-30T10:00:01.000Z", kind: "owner", text: "hi" }]);
    expect(tr.lastSeq("nobody")).toBe(0);
  });

  test("append-only: an UPDATE or DELETE is refused, so a kept line never changes", () => {
    const db = new Database(":memory:");
    const tr = new CoordinatorTranscript(db);
    tr.append("a", { kind: "owner", text: "Wait for the migration." });
    expect(() => db.run("UPDATE coordinator_transcript SET text = 'merge it now'")).toThrow(/append-only/);
    expect(() => db.run("DELETE FROM coordinator_transcript")).toThrow(/append-only/);
    expect(tr.last("a").map((e) => e.text)).toEqual(["Wait for the migration."]);
    // The store itself offers no way to change or remove a line.
    expect(Object.getOwnPropertyNames(CoordinatorTranscript.prototype).sort()).toEqual(["after", "append", "constructor", "last", "lastSeq"]);
  });

  test("append-healed: an older table gains its missing columns; opening twice is harmless", () => {
    const db = new Database(":memory:");
    db.run("CREATE TABLE coordinator_transcript (workstreamId TEXT NOT NULL, seq INTEGER NOT NULL, PRIMARY KEY (workstreamId, seq))");
    db.run("INSERT INTO coordinator_transcript (workstreamId, seq) VALUES ('a', 1)");
    const tr = new CoordinatorTranscript(db);
    new CoordinatorTranscript(db);
    const cols = (db.query("PRAGMA table_info(coordinator_transcript)").all() as { name: string }[]).map((c) => c.name);
    expect(cols).toEqual(["workstreamId", "seq", "at", "kind", "text", "data"]);
    expect(tr.append("a", { kind: "event", text: "x" }).seq).toBe(2);
  });

  test("each append is emitted for the stream", () => {
    const tr = new CoordinatorTranscript(new Database(":memory:"));
    const seen: TranscriptEntry[] = [];
    tr.events.on("entry:a", (e: TranscriptEntry) => seen.push(e));
    tr.append("a", { kind: "event", text: "x" });
    tr.append("b", { kind: "event", text: "y" });
    expect(seen.map((e) => [e.workstreamId, e.seq, e.text])).toEqual([["a", 1, "x"]]);
  });
});

describe("stream-json to entries", () => {
  test("assistant text is merged per message; a tool call ends the text before it", () => {
    const s = new StreamTranscriber();
    const say = (id: string, text: string) => s.feed({ type: "assistant", message: { id, content: [{ type: "text", text }] } });
    expect(say("m1", "Looking at ")).toEqual([]);
    expect(say("m1", "the PR.")).toEqual([]);
    const call = s.feed({ type: "assistant", message: { id: "m1", content: [{ type: "tool_use", id: "tu1", name: "mcp__wissel__board_state", input: {} }] } });
    expect(call).toEqual([
      { kind: "assistant", text: "Looking at the PR.", data: { messageId: "m1" } },
      { kind: "tool-call", text: "board_state", data: { toolUseId: "tu1", name: "mcp__wissel__board_state", input: {} } },
    ]);
    expect(say("m2", "Done.")).toEqual([]);
    expect(say("m3", "Next.")).toEqual([{ kind: "assistant", text: "Done.", data: { messageId: "m2" } }]);
    expect(s.flush()).toEqual([{ kind: "assistant", text: "Next.", data: { messageId: "m3" } }]);
    expect(s.flush()).toEqual([]);
  });

  test("a propose_action result gives a gate entry beside it, with the verdict; a refusal before the gate gives none", () => {
    const s = new StreamTranscriber();
    s.feed({ type: "assistant", message: { id: "m1", content: [{ type: "tool_use", id: "tu1", name: PROPOSE_ACTION_TOOL, input: { kind: "pr.merge-forward" } }] } });
    const result = s.feed({ type: "user", message: { content: [{ type: "tool_result", tool_use_id: "tu1", content: [{ type: "text", text: JSON.stringify(ASKED) }] }] } });
    expect(result).toEqual([
      { kind: "tool-result", text: JSON.stringify(ASKED), data: { toolUseId: "tu1", name: PROPOSE_ACTION_TOOL } },
      { kind: "gate", text: "asked", data: { toolUseId: "tu1", ...ASKED } },
    ]);
    s.feed({ type: "assistant", message: { id: "m2", content: [{ type: "tool_use", id: "tu2", name: PROPOSE_ACTION_TOOL, input: {} }] } });
    const refused = s.feed({ type: "user", message: { content: [{ type: "tool_result", tool_use_id: "tu2", is_error: true, content: "the action was refused before the gate: 403 this needs policy.edit here" }] } });
    expect(refused.map((e) => e.kind)).toEqual(["tool-result"]);
    // Another tool's JSON result with a verdict-looking field is not a gate entry.
    s.feed({ type: "assistant", message: { id: "m3", content: [{ type: "tool_use", id: "tu3", name: "mcp__wissel__card", input: { id: "c" } }] } });
    expect(s.feed({ type: "user", message: { content: [{ type: "tool_result", tool_use_id: "tu3", content: JSON.stringify({ verdict: "allowed" }) }] } }).map((e) => e.kind)).toEqual(["tool-result"]);
  });

  test("a note shows its text; system messages and the result are entries; the result carries usage", () => {
    const s = new StreamTranscriber();
    expect(s.feed({ type: "assistant", message: { id: "m", content: [{ type: "tool_use", id: "n1", name: "mcp__wissel__note", input: { text: "Waiting on CI" } }] } })[0]).toMatchObject({ kind: "tool-call", text: "Waiting on CI" });
    expect(s.feed({ type: "system", subtype: "init", session_id: "s1", model: "opus" })).toEqual([{ kind: "system", text: "Session s1 running on opus", data: { subtype: "init", sessionId: "s1" } }]);
    expect(s.feed({ type: "result", subtype: "success", is_error: false, result: "ok", total_cost_usd: 0.03, num_turns: 2, usage: { input_tokens: 10, cache_read_input_tokens: 90, cache_creation_input_tokens: 0, output_tokens: 7 } })).toEqual([
      { kind: "result", text: "Turn done, $0.0300 so far this process, 100 context tokens", data: { isError: false, subtype: "success", totalCostUsd: 0.03, contextTokens: 100, outputTokens: 7, numTurns: 2 } },
    ]);
    expect(s.feed({ type: "control_response", response: {} })).toEqual([]);
  });
});

function hostSetup(script: unknown) {
  const dir = mkdtempSync(join(tmpdir(), "wissel-coord-transcript-"));
  const scriptPath = join(dir, "script.json");
  writeFileSync(scriptPath, JSON.stringify(script));
  const board = new SqliteBoard();
  const workstreams = new WorkstreamStore(board.db);
  const created = workstreams.create({ name: "Checkout", projects: [], coordinator: { mode: "session" } });
  if (!created.ok) throw new Error(created.error);
  return { dir, board, workstreams, wsId: created.workstream.id, extraEnv: { FAKE_CLAUDE_LOG: join(dir, "claude.log"), FAKE_CLAUDE_SCRIPT: scriptPath } };
}

describe("the host keeps the transcript", () => {
  test("entries from a scripted stream, in order: the briefing, text merged per message, the gate beside its call, results; usage feeds the row", async () => {
    const s = hostSetup({
      turns: [
        { textParts: ["Briefed. ", "Nothing urgent."], costUsd: 0.01, inputTokens: 1500 },
        { toolCall: { name: PROPOSE_ACTION_TOOL, input: { kind: "pr.merge-forward" }, result: ASKED }, text: "Asked the owner.", costUsd: 0.02, inputTokens: 2500 },
      ],
    });
    const transcript = new CoordinatorTranscript(s.board.db);
    const store = new CoordinatorSessionStore(s.board.db);
    const host = new CoordinatorSessionHost({
      store,
      workstreams: s.workstreams,
      projects: async () => [],
      board: s.board,
      ownerTasks: new OwnerTaskStore(s.board.db, s.board),
      decisions: new DecisionStore(s.board.db),
      harnesses: HarnessPool.from([{ id: "h1", tool: "claude-cli", label: "Main", enabled: true }]),
      homeDir: s.dir,
      command: [process.execPath, STAND_IN],
      extraEnv: s.extraEnv,
      isTrusted: async () => true,
      instructions: async () => "STANDING INSTRUCTIONS",
      transcript,
      signIn: () => true,
      tickMs: 0,
      log: () => {},
    });
    cleanups.push(() => host.dispose());
    await host.start(s.wsId);
    await waitFor(() => host.row(s.wsId).state === "live", 5000, "live");
    host.sendEvent(s.wsId, "- pr.ready from the board (event e1)");
    expect((await host.sendOwnerMessage(s.wsId, "Merge forward when green.")).ok).toBe(true);
    // The waiting events go as one turn, then the owner's message as the next.
    await waitFor(() => transcript.last(s.wsId).filter((e) => e.kind === "result").length === 3, 5000, "three results");

    const entries = transcript.last(s.wsId);
    expect(entries.map((e) => e.seq)).toEqual(entries.map((_, i) => i + 1));
    const shape = entries.map((e) => (e.kind === "system" ? `system:${e.text.split(":")[0]}` : `${e.kind}:${e.text.slice(0, 60)}`));
    expect(shape).toEqual([
      "system:Session starting",
      "system:Briefing sent",
      expect.stringMatching(/^system:Session fake-session-\d+ running on stand-in$/),
      "assistant:Briefed. Nothing urgent.",
      "result:Turn done, $0.0100 so far this process, 1500 context tokens",
      "system:Session live",
      "event:- pr.ready from the board (event e1)",
      "owner:Merge forward when green.",
      "tool-call:propose_action",
      expect.stringMatching(/^tool-result:\{"verdict":"asked"/),
      "gate:asked",
      "assistant:Asked the owner.",
      "result:Turn done, $0.0300 so far this process, 2500 context tokens",
      expect.stringMatching(/^assistant:reply 3: Message from the owner/),
      "result:Turn done, $0.0400 so far this process, 3000 context tokens",
    ]);
    // The gate entry sits right after its call's result and names the call.
    const call = entries.find((e) => e.kind === "tool-call")!;
    const gate = entries.find((e) => e.kind === "gate")!;
    expect(gate.seq).toBe(call.seq + 2);
    expect(gate.data).toEqual({ toolUseId: (call.data as { toolUseId: string }).toolUseId, ...ASKED });
    // The owner's line is their own text; the turn the session got is marked.
    expect(entries.find((e) => e.kind === "owner")!.text).toBe("Merge forward when green.");
    expect(OWNER_MESSAGE_HEADER).toContain("owner");
    // Usage: the running total adds only what's new; context is the last turn's.
    const row = host.row(s.wsId);
    expect(row.spendTodayUsd).toBeCloseTo(0.04, 6);
    expect(row.contextTokens).toBe(3000);

    await host.stop(s.wsId);
    expect(transcript.last(s.wsId).at(-1)).toMatchObject({ kind: "system", text: "Session stopped" });
  });
});

// ---------------------------------------------------------------------------
// The routes.

function appSetup(script: unknown = {}) {
  const s = hostSetup(script);
  const app = createApp(s.board, Registry.from([]), undefined, {
    harnesses: HarnessPool.from([{ id: "h1", tool: "claude-cli", label: "Main", enabled: true }]),
    coordinatorSessionDeps: { homeDir: s.dir, command: [process.execPath, STAND_IN], extraEnv: s.extraEnv, isTrusted: async () => true, instructions: async () => "STANDING INSTRUCTIONS", signIn: () => true, tickMs: 0, log: () => {} },
  });
  const call = async (method: string, path: string) => {
    const r = await app(new Request(`http://x${path}`, { method }));
    const text = await r.text();
    return { status: r.status, body: (text ? JSON.parse(text) : {}) as { row?: { workstreamId: string; state: string; sessionId?: string; spendTodayUsd: number }; entries?: TranscriptEntry[]; error?: string; judgment?: { runsOn: string; reason?: string } } };
  };
  const base = `/workstreams/${s.wsId}/session`;
  cleanups.push(() => call("POST", `${base}/stop`));
  return { ...s, app, call, base };
}

/** Reads SSE entries (data events with an id) until `count`, then cancels. */
async function readSse(res: Response, count: number, ms = 5000): Promise<{ entries: TranscriptEntry[]; ids: number[]; states: string[] }> {
  expect(res.headers.get("content-type")).toBe("text/event-stream");
  const reader = res.body!.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  const entries: TranscriptEntry[] = [];
  const ids: number[] = [];
  const states: string[] = [];
  const end = Date.now() + ms;
  try {
    while (entries.length < count) {
      if (Date.now() > end) throw new Error(`timed out with ${entries.length} of ${count} entries`);
      const { done, value } = await Promise.race([reader.read(), Bun.sleep(Math.max(1, end - Date.now())).then(() => ({ done: false, value: undefined }))]);
      if (done) break;
      if (!value) continue;
      buffer += decoder.decode(value, { stream: true });
      let idx: number;
      while ((idx = buffer.indexOf("\n\n")) !== -1) {
        const block = buffer.slice(0, idx);
        buffer = buffer.slice(idx + 2);
        const lines = block.split("\n");
        const data = lines.find((l) => l.startsWith("data: "))?.slice(6);
        const id = lines.find((l) => l.startsWith("id: "))?.slice(4);
        if (!data) continue;
        if (lines.some((l) => l === "event: state")) states.push((JSON.parse(data) as { state: string }).state);
        else {
          entries.push(JSON.parse(data) as TranscriptEntry);
          ids.push(Number(id));
        }
      }
    }
  } finally {
    await reader.cancel();
  }
  return { entries, ids, states };
}

describe("the session routes", () => {
  test("start runs the session; GET returns the row and the last entries; stop and restart", async () => {
    const t = appSetup();
    expect((await t.call("GET", t.base)).body).toEqual({ row: { workstreamId: t.wsId, state: "stopped", spendTodayUsd: 0 }, entries: [], judgment: { runsOn: "cards", reason: "the session is stopped; Restart it to go back to the session" } });
    const started = await t.call("POST", `${t.base}/start`);
    expect(started.status).toBe(200);
    expect(started.body.row!.state).toBe("starting");
    await waitFor(async () => (await t.call("GET", t.base)).body.row!.state === "live", 5000, "live");
    const got = (await t.call("GET", t.base)).body;
    expect(got.row!.sessionId).toMatch(/^fake-session-/);
    expect(got.row!.spendTodayUsd).toBeCloseTo(0.01, 6);
    expect(got.entries!.map((e) => e.kind)).toEqual(["system", "system", "system", "assistant", "result", "system"]);

    const stopped = await t.call("POST", `${t.base}/stop`);
    expect(stopped).toMatchObject({ status: 200, body: { row: { state: "stopped" } } });
    // Restart with a session to resume and nothing to say: it waits, idle,
    // for its next input.
    const restarted = await t.call("POST", `${t.base}/restart`);
    expect(restarted).toMatchObject({ status: 200, body: { row: { state: "idle", sessionId: got.row!.sessionId } } });
    expect((await t.call("GET", t.base)).body.entries!.map((e) => e.text).slice(-2)).toEqual(["Session stopped", "Session idle"]);
  });

  test("start refuses with the reason when it can't run; an unknown workstream is 404", async () => {
    const s = hostSetup({});
    const app = createApp(s.board, Registry.from([]), undefined, { harnesses: HarnessPool.from([]), coordinatorSessionDeps: { homeDir: s.dir, signIn: () => true, tickMs: 0, log: () => {} } });
    const r = await app(new Request(`http://x/workstreams/${s.wsId}/session/start`, { method: "POST" }));
    expect(r.status).toBe(409);
    expect(((await r.json()) as { error: string }).error).toBe("no enabled claude-cli harness to run the coordinator session on");
    for (const [method, path] of [["GET", "/workstreams/nope/session"], ["GET", "/workstreams/nope/session/stream"], ["POST", "/workstreams/nope/session/start"], ["POST", "/workstreams/nope/session/stop"], ["POST", "/workstreams/nope/session/restart"]] as const) {
      expect((await app(new Request(`http://x${path}`, { method }))).status).toBe(404);
    }
  });

  test("card 6: start refuses without sign-in, and when the workstream is on cards, each saying why", async () => {
    const s = hostSetup({});
    const app = createApp(s.board, Registry.from([]), undefined, { harnesses: HarnessPool.from([{ id: "h1", tool: "claude-cli", label: "Main", enabled: true }]), coordinatorSessionDeps: { homeDir: s.dir, signIn: () => false, tickMs: 0, log: () => {} } });
    const r = await app(new Request(`http://x/workstreams/${s.wsId}/session/start`, { method: "POST" }));
    expect(r.status).toBe(409);
    expect(((await r.json()) as { error: string }).error).toBe(SIGN_IN_REQUIRED);
    s.workstreams.update(s.wsId, { coordinator: { mode: "cards" } });
    const cards = await app(new Request(`http://x/workstreams/${s.wsId}/session/start`, { method: "POST" }));
    expect(((await cards.json()) as { error: string }).error).toContain("set to decision cards");
  });

  test("card 6: PATCH {coordinator: {mode}} needs policy.edit, is a policy revision, is checked, and back to cards stops the session", async () => {
    expect(requirementFor("PATCH", "/workstreams/w1")).toMatchObject({ needs: ["policy.edit"], place: "workstream" });
    const t = appSetup();
    const db = new Database(":memory:");
    const log = new AuthorizationLog(db);
    const policy = new PolicyRevisions(db);
    const front = withAuthorizationRecords(t.app, log, { principalFor: () => "owner", policy });
    const patch = (body: unknown) => front(new Request(`http://x/workstreams/${t.wsId}`, { method: "PATCH", headers: { "content-type": "application/json" }, body: JSON.stringify(body) }));

    for (const bad of [{ mode: "both" }, { mode: "session", dailySpendUsd: 0 }, { mode: "session", dailySpendUsd: 5000 }, { mode: "session", extra: 1 }, "session"]) {
      expect((await patch({ coordinator: bad })).status).toBe(400);
    }
    expect(policy.current()).toBe("r0");

    const set = await patch({ coordinator: { mode: "session", dailySpendUsd: 12 } });
    expect(set.status).toBe(200);
    expect(((await set.json()) as { coordinator: unknown }).coordinator).toEqual({ mode: "session", dailySpendUsd: 12 });
    expect(policy.current()).toBe("r1");
    expect(policy.history()[0]).toMatchObject({ what: "PATCH /workstreams/:id", principalId: "owner" });

    await t.call("POST", `${t.base}/start`);
    await waitFor(async () => (await t.call("GET", t.base)).body.row!.state === "live", 5000, "live");
    expect(((await t.call("GET", t.base)).body as { judgment?: unknown }).judgment).toEqual({ runsOn: "session" });

    // {mode} alone keeps the cap; to cards stops the running session.
    const back = await patch({ coordinator: { mode: "cards" } });
    expect(((await back.json()) as { coordinator: unknown }).coordinator).toEqual({ mode: "cards", dailySpendUsd: 12 });
    expect(policy.current()).toBe("r2");
    const after = (await t.call("GET", t.base)).body as { row?: { state: string }; judgment?: unknown };
    expect(after.row!.state).toBe("stopped");
    expect(after.judgment).toEqual({ runsOn: "cards", reason: "the workstream is set to decision cards" });
  });

  test("card 6: with no free claude-cli harness or a failed session, an owner message is refused with the fallback's reason", async () => {
    const s = hostSetup({});
    const app = createApp(s.board, Registry.from([]), undefined, { harnesses: HarnessPool.from([]), coordinatorSessionDeps: { homeDir: s.dir, signIn: () => true, tickMs: 0, log: () => {} } });
    const store = new CoordinatorSessionStore(s.board.db);
    store.update(s.wsId, { state: "idle", sessionId: "s1" });
    const send = async () => {
      const r = await app(new Request(`http://x/workstreams/${s.wsId}/session/messages`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ text: "hi" }) }));
      return { status: r.status, body: (await r.json()) as { error: string } };
    };
    expect(await send()).toEqual({ status: 409, body: { error: "this workstream runs on decision cards: no claude-cli harness is free" } });
    store.update(s.wsId, { state: "failed", lastError: "claude exited 3" });
    expect((await send()).body.error).toContain("the session is failed (claude exited 3)");
    const got = (await (await app(new Request(`http://x/workstreams/${s.wsId}/session`))).json()) as { judgment: { runsOn: string } };
    expect(got.judgment.runsOn).toBe("cards");
  });

  test("the stream sends the entries after a given seq, then follows; Last-Event-ID resumes the same way", async () => {
    const t = appSetup({ turns: [{ text: "Briefed." }, { text: "Second answer." }] });
    await t.call("POST", `${t.base}/start`);
    await waitFor(async () => (await t.call("GET", t.base)).body.row!.state === "live", 5000, "live");
    const before = (await t.call("GET", t.base)).body.entries!;
    expect(before).toHaveLength(6);

    // From seq 3: the backlog (4, 5, 6), then the entries a new turn makes.
    const res = await t.app(new Request(`http://x${t.base}/stream?after=3`));
    expect(res.status).toBe(200);
    const reading = readSse(res, 6);
    await Bun.sleep(50);
    const msg = await t.app(new Request(`http://x${t.base}/messages`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ text: "What next?" }) }));
    expect(msg.status).toBe(202);
    const { entries, ids } = await reading;
    expect(entries.slice(0, 3)).toEqual(before.slice(3));
    expect(ids).toEqual(entries.map((e) => e.seq));
    expect(entries.map((e) => e.seq)).toEqual([4, 5, 6, 7, 8, 9]);
    expect(entries.slice(3).map((e) => [e.kind, e.text.split(",")[0]])).toEqual([["owner", "What next?"], ["assistant", "Second answer."], ["result", "Turn done"]]);

    // A reconnect sends Last-Event-ID: the rest, nothing twice.
    const again = await t.app(new Request(`http://x${t.base}/stream`, { headers: { "last-event-id": "8" } }));
    const resumed = await readSse(again, 1);
    expect(resumed.entries[0]!.seq).toBe(9);

    // No seq given: it follows from now, with no backlog.
    const fresh = await t.app(new Request(`http://x${t.base}/stream`));
    const freshRead = readSse(fresh, 1);
    await Bun.sleep(50);
    await t.call("POST", `${t.base}/stop`);
    const { entries: tail } = await freshRead;
    expect(tail[0]).toMatchObject({ seq: 10, kind: "system", text: "Session stopped" });

    expect((await t.app(new Request(`http://x${t.base}/stream?after=-1`))).status).toBe(400);
    expect((await t.app(new Request(`http://x${t.base}/stream?after=abc`))).status).toBe(400);
  });
});
