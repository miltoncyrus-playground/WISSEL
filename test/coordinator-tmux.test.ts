import { afterEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { Database } from "bun:sqlite";
import { randomBytes } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createApp } from "../src/api/server.ts";
import { Registry } from "../src/core/registry.ts";
import { HarnessPool } from "../src/core/harness-pool.ts";
import type { Project } from "../src/core/types.ts";
import { SqliteBoard } from "../src/services/board.ts";
import { WorkstreamStore, workstreamCheck, coordinatorHostOf } from "../src/services/workstreams.ts";
import { DecisionStore } from "../src/services/decisions.ts";
import { OwnerTaskStore } from "../src/services/owner-tasks.ts";
import { CoordinatorSessionHost, CoordinatorSessionStore, type CoordinatorSessionDeps } from "../src/services/coordinator-session.ts";
import { BRIEFING_FILE, FIRST_TURN, HOOKS_FILE, Tmux, serverStartPrefix, tmuxSessionName } from "../src/services/coordinator-tmux.ts";
import { AuthorizationLog, withAuthorizationRecords } from "../src/services/authorization.ts";
import { PolicyRevisions } from "../src/services/policy-revision.ts";
import { requirementFor } from "../src/services/permissions.ts";

// docs/SDD-coordinator-tmux.md §4.1, §6, card 1: the tmux host, driven by
// the stand-in claude's interactive mode in a real tmux server of its own
// (`tmux -L wissel-test-<random>`), killed after each test. Never the
// "wissel" socket, never the owner's tmux. No model is called.

const STAND_IN = join(import.meta.dir, "fixtures", "claude-stream", "claude");
const HAVE_TMUX = Tmux.available();
const HOOK_EVENTS = ["SessionStart", "UserPromptSubmit", "PreToolUse", "Stop"];
// Each test starts real processes in a real tmux server.
setDefaultTimeout(30_000);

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

interface LogEntry {
  event: "spawn" | "stdin" | "env" | "input";
  argv?: string[];
  text?: string;
  pasted?: boolean;
  WISSEL_TOKEN?: string | null;
  WISSEL_WORKSTREAM_ID?: string | null;
  ANTHROPIC_API_KEY?: string | null;
  ENABLE_TOOL_SEARCH?: string | null;
}

/** A settings file whose hooks append claude's hook input to `file`, one
 *  JSON line each: what card 2's curl to the board stands for here. */
const hooksTo = (file: string) => ({ hooks: Object.fromEntries(HOOK_EVENTS.map((e) => [e, [{ ...(e === "PreToolUse" ? { matcher: "*" } : {}), hooks: [{ type: "command", command: `cat >> '${file}'; echo >> '${file}'` }] }]])) });

/** A board, a workstream on the tmux host, and a tmux server of its own. */
function world(script: unknown = {}) {
  const dir = mkdtempSync(join(tmpdir(), "wissel-coord-tmux-"));
  const logPath = join(dir, "claude.log");
  const scriptPath = join(dir, "script.json");
  const hooksLog = join(dir, "hooks.jsonl");
  writeFileSync(scriptPath, JSON.stringify(script));
  const board = new SqliteBoard();
  const workstreams = new WorkstreamStore(board.db);
  const decisions = new DecisionStore(board.db);
  const ownerTasks = new OwnerTaskStore(board.db, board);
  const store = new CoordinatorSessionStore(board.db);
  const created = workstreams.create({ name: "Checkout flow", ticket: "CHK-1", projects: [], coordinator: { mode: "session", host: "tmux" } });
  if (!created.ok) throw new Error(created.error);
  const ws = created.workstream;
  const socket = `wissel-test-${randomBytes(4).toString("hex")}`;
  const tmux = new Tmux({ socket, systemdScope: false });
  cleanups.push(() => tmux.killServer());
  const log = (): LogEntry[] => (existsSync(logPath) ? readFileSync(logPath, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l) as LogEntry) : []);
  const spawns = () => log().filter((e) => e.event === "spawn");
  const inputs = () => log().filter((e) => e.event === "input");
  const folder = join(dir, ".wissel", "coordinator", ws.id);
  const name = tmuxSessionName(ws.id);
  return { dir, board, workstreams, decisions, ownerTasks, store, ws, socket, tmux, log, spawns, inputs, folder, name, hooksLog, extraEnv: { FAKE_CLAUDE_LOG: logPath, FAKE_CLAUDE_SCRIPT: scriptPath } };
}
type World = ReturnType<typeof world>;

function depsFor(w: World, extra: Partial<CoordinatorSessionDeps> = {}): CoordinatorSessionDeps {
  const project: Project = { id: "p1", name: "Wissel", path: "/repo/wissel", source: "local", createdAt: "2026-11-01T00:00:00.000Z" } as Project;
  return {
    store: w.store,
    workstreams: w.workstreams,
    projects: async () => [project],
    board: w.board,
    ownerTasks: w.ownerTasks,
    decisions: w.decisions,
    harnesses: HarnessPool.from([{ id: "h1", tool: "claude-cli", label: "Main", enabled: true, env: { CLAUDE_CONFIG_DIR: join(w.dir, "cfg") } }]),
    homeDir: w.dir,
    command: [process.execPath, STAND_IN],
    extraEnv: w.extraEnv,
    isTrusted: async () => true,
    instructions: async () => "STANDING INSTRUCTIONS",
    signIn: () => true,
    tickMs: 0,
    backoffMs: [50, 50],
    log: () => {},
    ...extra,
    tmux: { socket: w.socket, systemdScope: false, pollMs: 200, exitWaitMs: 3000, hooksSettings: () => hooksTo(w.hooksLog), ...extra.tmux },
  };
}

/** Delivers the hooks file's lines to the host, as card 2's route will. */
function relayHooks(w: World, host: CoordinatorSessionHost, fromEnd = false): void {
  let offset = fromEnd && existsSync(w.hooksLog) ? statSync(w.hooksLog).size : 0;
  const timer = setInterval(() => {
    if (!existsSync(w.hooksLog)) return;
    const text = readFileSync(w.hooksLog).subarray(offset).toString();
    const end = text.lastIndexOf("\n");
    if (end === -1) return;
    offset += Buffer.byteLength(text.slice(0, end + 1));
    for (const line of text.slice(0, end).split("\n")) if (line.trim()) void host.hook(w.ws.id, JSON.parse(line));
  }, 20);
  cleanups.push(() => clearInterval(timer));
}

function hostFor(w: World, extra: Partial<CoordinatorSessionDeps> = {}, fromEnd = false): CoordinatorSessionHost {
  const host = new CoordinatorSessionHost(depsFor(w, extra));
  cleanups.push(() => host.dispose());
  relayHooks(w, host, fromEnd);
  return host;
}

const showOption = async (w: World, option: string) => (await w.tmux.run(["show-options", "-w", "-v", "-t", `=${w.name}:`, option])).stdout.trim();

if (!HAVE_TMUX) test.skip("the tmux host tests need tmux, which is not installed here", () => {});

describe.skipIf(!HAVE_TMUX)("the tmux host", () => {
  test("start: a detached tmux session with the token in its env, the briefing in a file, the first turn, and live on the first Stop", async () => {
    const w = world();
    const host = hostFor(w, { credentials: () => ({ ok: true, env: { WISSEL_TOKEN: "wct_secret", WISSEL_API_URL: "http://127.0.0.1:1" }, revoke: () => {} }) });
    expect(await host.start(w.ws.id)).toEqual({ ok: true });
    expect(host.row(w.ws.id)).toMatchObject({ state: "starting", host: "tmux", tmuxSession: w.name });
    expect(await w.tmux.hasSession(w.name)).toBe(true);
    await waitFor(() => host.row(w.ws.id).state === "live", 10_000, "live");

    const [spawn] = w.spawns();
    const row = host.row(w.ws.id);
    expect(row.sessionId).toMatch(/^[0-9a-f-]{36}$/);
    expect(spawn!.argv).toEqual([
      "--session-id", row.sessionId!, "-n", "wissel coordinator: Checkout flow",
      "--settings", join(w.folder, HOOKS_FILE), "--mcp-config", join(w.folder, "wissel-mcp.json"), "--strict-mcp-config", "--allowedTools", "mcp__wissel__*,mcp__wissel__wissel_inbox",
      "--append-system-prompt-file", join(w.folder, BRIEFING_FILE), FIRST_TURN,
    ]);
    // The token came in with -e, never on the command line.
    expect(spawn!.argv!.join(" ")).not.toContain("wct_secret");
    expect(w.log().find((e) => e.event === "env")).toMatchObject({ WISSEL_TOKEN: "wct_secret", WISSEL_WORKSTREAM_ID: w.ws.id, ANTHROPIC_API_KEY: "", ENABLE_TOOL_SEARCH: "false" });

    const briefing = readFileSync(join(w.folder, BRIEFING_FILE), "utf8");
    expect(briefing.startsWith("STANDING INSTRUCTIONS")).toBe(true);
    expect(briefing).toContain("# Workstream: Checkout flow");
    expect(row.briefedAt).toBeDefined();
    expect(w.inputs().map((e) => e.text)).toEqual([FIRST_TURN]);
    // The transcript path the SessionStart hook gave, where claude keeps it.
    expect(row.transcriptPath).toBe(join(w.dir, "cfg", "projects", w.folder.replace(/[^a-zA-Z0-9]/g, "-"), `${row.sessionId}.jsonl`));
    expect(existsSync(row.transcriptPath!)).toBe(true);
    expect(row.busy).toBe(false);
    expect(await showOption(w, "remain-on-exit")).toBe("on");
    expect(await showOption(w, "window-size")).toBe("latest");

    // Input while idle: a one-line nudge as a bracketed paste, one turn;
    // the payload waits for wissel_inbox.
    expect(await host.send(w.ws.id, "first line\nsecond line")).toEqual({ ok: true });
    await waitFor(() => w.inputs().length === 2, 10_000, "the nudge");
    expect(w.inputs()[1]).toMatchObject({ text: "1 request. Call wissel_inbox.", pasted: true });
    await waitFor(() => host.row(w.ws.id).busy === false, 10_000, "idle again");
    expect(host.inbox(w.ws.id)).toEqual(["first line\nsecond line"]);
    // At most one session per workstream.
    expect(await host.start(w.ws.id)).toEqual({ ok: true });
    expect(w.spawns()).toHaveLength(1);
  });

  test("input sent while a turn runs waits for its Stop", async () => {
    const w = world({ turns: [{ delayMs: 600 }] });
    const host = hostFor(w);
    await host.start(w.ws.id);
    await waitFor(() => host.row(w.ws.id).busy === true && w.inputs().length === 1, 10_000, "the first turn running");
    await host.send(w.ws.id, "queued while busy");
    expect(host.queued(w.ws.id)).toEqual(["queued while busy"]);
    await waitFor(() => w.inputs().length === 2, 10_000, "the nudge after the Stop");
    expect(w.inputs()[1]!.text).toBe("1 request. Call wissel_inbox.");
    // Named by the nudge, it waits for wissel_inbox, and no second nudge.
    await waitFor(() => host.row(w.ws.id).busy === false, 10_000, "idle");
    await Bun.sleep(300);
    expect(w.inputs()).toHaveLength(2);
    expect(host.queued(w.ws.id)).toEqual(["queued while busy"]);
    expect(host.inbox(w.ws.id)).toEqual(["queued while busy"]);
    expect(host.queued(w.ws.id)).toEqual([]);
  });

  test("a crash (the pane-died hook) backs off and resumes in a fresh pane, and after the backoff runs out the session is failed with an owner task", async () => {
    const w = world({ spawns: [{ turns: [{ crash: true }] }, { crashOnStart: true }, { crashOnStart: true }] });
    // The poll is off (an hour), so only the pane-died hook can see the deaths.
    const host = hostFor(w, { tmux: { pollMs: 3_600_000 } });
    await host.start(w.ws.id);
    const sessionId = host.row(w.ws.id).sessionId!;
    await waitFor(() => host.row(w.ws.id).state === "failed", 15_000, "failed");
    const spawns = w.spawns();
    expect(spawns).toHaveLength(3);
    for (const s of spawns.slice(1)) {
      expect(s.argv!.slice(0, 2)).toEqual(["--resume", sessionId]);
      expect(s.argv).not.toContain(FIRST_TURN);
    }
    expect(host.row(w.ws.id).lastError).toContain("claude exited 3");
    expect(host.isRunning(w.ws.id)).toBe(false);
    expect(w.ownerTasks.list("open").map((t) => t.title)).toContain("The coordinator session for Checkout flow keeps crashing");
    expect(host.judgment(w.ws.id)).toMatchObject({ runsOn: "cards" });
  });

  test("the poll finds a dead pane too", async () => {
    const w = world({ spawns: [{ turns: [{ crash: true }] }, { crashOnStart: true }, { crashOnStart: true }] });
    const host = hostFor(w);
    // The pane-died hook is taken off, so only the 200 ms poll is left.
    await host.start(w.ws.id);
    await w.tmux.run(["set-hook", "-u", "-t", `=${w.name}:`, "pane-died"]);
    await waitFor(() => host.row(w.ws.id).state === "failed", 15_000, "failed");
    expect(w.spawns()).toHaveLength(3);
  });

  test("a wanted session's crash goes to keep-alive (docs/SDD-project-coordinator.md §4.2): no host retry, never failed; the tick after the wait resumes it", async () => {
    const w = world({ spawns: [{ turns: [{ crash: true }] }, {}] });
    w.workstreams.setWanted(w.ws.id, true);
    const host = hostFor(w, { keepAliveBackoffMs: [400] });
    await host.start(w.ws.id);
    const sessionId = host.row(w.ws.id).sessionId!;
    await waitFor(() => host.keepAliveOf(w.ws.id).failures === 1, 15_000, "the crash");
    expect(host.row(w.ws.id)).toMatchObject({ state: "starting", lastError: expect.stringContaining("crashing on turn 1") });
    expect(host.keepAliveOf(w.ws.id).retryAt).toBeDefined();
    // The host's own 50 ms retry doesn't run, nor does a tick before the wait.
    await host.tick();
    await Bun.sleep(150);
    expect(w.spawns()).toHaveLength(1);
    await Bun.sleep(300);
    await host.tick();
    await waitFor(() => w.spawns().length === 2, 10_000, "the restart");
    expect(w.spawns()[1]!.argv!.slice(0, 2)).toEqual(["--resume", sessionId]);
    await waitFor(() => host.row(w.ws.id).state === "live", 10_000, "live");
    expect(host.keepAliveOf(w.ws.id)).toEqual({ wanted: true, failures: 0 });
    expect(w.ownerTasks.list("open").map((t) => t.title)).not.toContain("The coordinator session for Checkout flow keeps crashing");
  });

  test("an untrusted workspace stops it with the trust owner task", async () => {
    const w = world({ untrusted: true });
    const host = hostFor(w);
    await host.start(w.ws.id);
    await waitFor(() => host.row(w.ws.id).state === "failed", 10_000, "failed");
    expect(host.row(w.ws.id).lastError).toContain("doesn't trust the coordinator workspace");
    expect(w.ownerTasks.list("open").map((t) => t.title)).toContain("Trust the coordinator workspace for Checkout flow");
  });

  test("restart: /exit, then claude --resume in the same tmux session name, live on its SessionStart", async () => {
    const w = world();
    const host = hostFor(w);
    await host.start(w.ws.id);
    await waitFor(() => host.row(w.ws.id).state === "live", 10_000, "live");
    const sessionId = host.row(w.ws.id).sessionId!;
    expect(await host.restart(w.ws.id)).toEqual({ ok: true });
    await waitFor(() => w.spawns().length === 2 && host.row(w.ws.id).state === "live", 10_000, "live again");
    const argv = w.spawns()[1]!.argv!;
    expect(argv.slice(0, 2)).toEqual(["--resume", sessionId]);
    expect(argv).toContain("--append-system-prompt-file");
    expect(argv).not.toContain(FIRST_TURN);
    expect(w.inputs().map((e) => e.text)).toEqual([FIRST_TURN, "/exit"]);
    expect(host.row(w.ws.id)).toMatchObject({ sessionId, tmuxSession: w.name, host: "tmux" });
  });

  test("a board restart reconnects to the running session, with no new process; a session that went is idle", async () => {
    const w = world();
    const first = hostFor(w);
    await first.start(w.ws.id);
    await waitFor(() => first.row(w.ws.id).state === "live", 10_000, "live");
    // Board shutdown leaves the session running.
    first.shutdown();
    await first.dispose();
    expect(await w.tmux.hasSession(w.name)).toBe(true);

    const second = hostFor(w, {}, true);
    expect(second.isRunning(w.ws.id)).toBe(false);
    await second.reconnect();
    expect(second.isRunning(w.ws.id)).toBe(true);
    expect(second.row(w.ws.id).state).toBe("live");
    await second.send(w.ws.id, "after the board restart");
    await waitFor(() => w.inputs().length === 2, 10_000, "the nudge after reconnect");
    expect(w.inputs()[1]!.text).toBe("1 request. Call wissel_inbox.");
    expect(second.inbox(w.ws.id)).toEqual(["after the board restart"]);
    expect(w.spawns()).toHaveLength(1);

    // Gone while the board was down: idle, to start on its next input.
    second.shutdown();
    await w.tmux.killSession(w.name);
    const third = hostFor(w, {}, true);
    await third.reconnect();
    expect(third.isRunning(w.ws.id)).toBe(false);
    expect(third.row(w.ws.id).state).toBe("idle");
    expect(third.judgment(w.ws.id)).toEqual({ runsOn: "session" });
  });

  test("Stop sends /exit, then kills the session, and revokes the token", async () => {
    const w = world();
    let revoked = 0;
    const host = hostFor(w, { credentials: () => ({ ok: true, env: { WISSEL_TOKEN: "t" }, revoke: () => revoked++ }) });
    await host.start(w.ws.id);
    await waitFor(() => host.row(w.ws.id).state === "live", 10_000, "live");
    await host.stop(w.ws.id);
    expect(w.inputs().at(-1)!.text).toBe("/exit");
    expect(await w.tmux.hasSession(w.name)).toBe(false);
    expect(host.row(w.ws.id).state).toBe("stopped");
    expect(host.isRunning(w.ws.id)).toBe(false);
    expect(revoked).toBe(1);
  });

  test("Stop kills a session that ignores /exit once the wait is over", async () => {
    const w = world();
    const host = hostFor(w, { command: ["sh", "-c", "trap '' INT; while :; do sleep 1; done", "ignored"], tmux: { exitWaitMs: 300 } });
    await host.start(w.ws.id);
    expect(await w.tmux.hasSession(w.name)).toBe(true);
    await host.stop(w.ws.id);
    expect(await w.tmux.hasSession(w.name)).toBe(false);
  });
});

describe("starting the tmux server per supervisor (docs/SDD-first-users.md §3.4)", () => {
  test("systemd uses its scope; launchd relies on AbandonProcessGroup; the script supervisor uses setsid where it exists", () => {
    expect(serverStartPrefix({ scope: true, supervisor: "systemd", setsid: true })).toEqual({ kind: "scope", prefix: [] });
    expect(serverStartPrefix({ scope: false, supervisor: "launchd", setsid: true })).toEqual({ kind: "plain", prefix: [] });
    expect(serverStartPrefix({ scope: false, supervisor: "launchd", setsid: false })).toEqual({ kind: "plain", prefix: [] });
    expect(serverStartPrefix({ scope: false, supervisor: "script", setsid: true })).toEqual({ kind: "setsid", prefix: ["setsid"] });
    // A stock Mac has no setsid: a plain start, which stops with the board.
    expect(serverStartPrefix({ scope: false, supervisor: "script", setsid: false })).toEqual({ kind: "plain", prefix: [] });
    expect(serverStartPrefix({ scope: false, supervisor: undefined, setsid: true })).toEqual({ kind: "plain", prefix: [] });
  });
});

describe("the host setting", () => {
  test("coordinator.host is checked; a PATCH may set it alone and keeps the mode and the cap", () => {
    const yes = () => true;
    expect(workstreamCheck({ coordinator: { host: "tmux" } }, yes, true)).toEqual({ ok: true, input: { coordinator: { host: "tmux" } as never } });
    for (const bad of [{ host: "vm" }, { host: 1 }, {}, { mode: "session", host: "tmux", extra: 1 }]) expect(workstreamCheck({ coordinator: bad }, yes, true).ok).toBe(false);
    // Creating one still needs the mode.
    expect(workstreamCheck({ name: "W", projects: [], coordinator: { host: "tmux" } }, yes).ok).toBe(false);

    const store = new WorkstreamStore(new Database(":memory:"));
    const created = store.create({ name: "W", projects: [], coordinator: { mode: "session", dailySpendUsd: 7 } });
    if (!created.ok) throw new Error(created.error);
    expect(coordinatorHostOf(created.workstream)).toBe("stream");
    const set = store.update(created.workstream.id, { coordinator: { host: "tmux" } as never });
    expect(set.ok && set.workstream.coordinator).toEqual({ mode: "session", dailySpendUsd: 7, host: "tmux" });
    const mode = store.update(created.workstream.id, { coordinator: { mode: "cards" } });
    expect(mode.ok && mode.workstream.coordinator).toEqual({ mode: "cards", dailySpendUsd: 7, host: "tmux" });
  });

  test("the row's new columns are append-healed onto an older table", () => {
    const db = new Database(":memory:");
    db.run("CREATE TABLE coordinator_sessions (workstreamId TEXT PRIMARY KEY, state TEXT NOT NULL, spendTodayUsd REAL NOT NULL DEFAULT 0)");
    db.run("INSERT INTO coordinator_sessions (workstreamId, state) VALUES ('old', 'idle')");
    const store = new CoordinatorSessionStore(db);
    expect(store.get("old")).toEqual({ workstreamId: "old", state: "idle", spendTodayUsd: 0 });
    expect(store.update("old", { host: "tmux", tmuxSession: "wissel-coord-old", transcriptPath: "/t.jsonl", transcriptOffset: 12, busy: true })).toEqual({ workstreamId: "old", state: "idle", spendTodayUsd: 0, host: "tmux", tmuxSession: "wissel-coord-old", transcriptPath: "/t.jsonl", transcriptOffset: 12, busy: true });
    expect(store.update("old", { busy: false }).busy).toBe(false);
  });

  test.skipIf(!HAVE_TMUX)("PATCH {coordinator: {host}} needs policy.edit, is a policy revision, and moves a running session to the new host, resuming it", async () => {
    expect(requirementFor("PATCH", "/workstreams/w1")).toMatchObject({ needs: ["policy.edit"], place: "workstream" });
    const w = world();
    w.workstreams.update(w.ws.id, { coordinator: { mode: "session", host: "stream" } });
    // createApp drives this host (the stream host first).
    const host = new CoordinatorSessionHost(depsFor(w));
    cleanups.push(() => host.dispose());
    cleanups.push(() => host.stop(w.ws.id));
    relayHooks(w, host);
    const app = createApp(w.board, Registry.from([]), undefined, { harnesses: HarnessPool.from([{ id: "h1", tool: "claude-cli", label: "Main", enabled: true }]), coordinatorSession: host });
    const db = new Database(":memory:");
    const policy = new PolicyRevisions(db);
    const front = withAuthorizationRecords(app, new AuthorizationLog(db), { principalFor: () => "owner", policy });
    const patch = (body: unknown) => front(new Request(`http://x/workstreams/${w.ws.id}`, { method: "PATCH", headers: { "content-type": "application/json" }, body: JSON.stringify(body) }));

    expect((await patch({ coordinator: { host: "vm" } })).status).toBe(400);
    expect(policy.current()).toBe("r0");

    await host.start(w.ws.id);
    await waitFor(() => host.row(w.ws.id).state === "live", 10_000, "the stream session live");
    const streamSession = host.row(w.ws.id).sessionId!;
    expect(host.row(w.ws.id).host).toBeUndefined();

    const moved = await patch({ coordinator: { host: "tmux" } });
    expect(moved.status).toBe(200);
    expect(((await moved.json()) as { coordinator: unknown; sessionRestartError?: string }).sessionRestartError).toBeUndefined();
    expect(w.workstreams.get(w.ws.id)!.coordinator).toEqual({ mode: "session", host: "tmux" });
    expect(policy.current()).toBe("r1");
    expect(policy.history()[0]).toMatchObject({ what: "PATCH /workstreams/:id", principalId: "owner" });
    expect(host.row(w.ws.id)).toMatchObject({ host: "tmux", tmuxSession: w.name });
    expect(await w.tmux.hasSession(w.name)).toBe(true);
    // The same conversation, resumed in tmux.
    await waitFor(() => w.spawns().length === 2, 10_000, "the tmux spawn");
    const tmuxSpawn = w.spawns().at(-1)!;
    expect(tmuxSpawn.argv!.slice(0, 2)).toEqual(["--resume", streamSession]);
    await waitFor(() => host.row(w.ws.id).state === "live", 10_000, "the tmux session live");

    // The same host again changes nothing; back to stream stops tmux.
    const same = await patch({ coordinator: { host: "tmux" } });
    expect(same.status).toBe(200);
    expect(w.spawns().filter((s) => s.argv!.includes("--settings"))).toHaveLength(1);
    // Back on the stream host it resumes on its next input, as there.
    await patch({ coordinator: { host: "stream" } });
    expect(await w.tmux.hasSession(w.name)).toBe(false);
    expect(host.row(w.ws.id)).toMatchObject({ state: "idle", sessionId: streamSession });
    expect(host.row(w.ws.id).host).toBeUndefined();
  });
});
