import { afterEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { randomBytes } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createApp } from "../src/api/server.ts";
import { withPermissions } from "../src/api/permission-door.ts";
import { withSignIn } from "../src/api/sign-in.ts";
import { HarnessPool } from "../src/core/harness-pool.ts";
import { Registry } from "../src/core/registry.ts";
import { AuthorizationLog, OWNER_PRINCIPAL_ID, withAuthorizationRecords } from "../src/services/authorization.ts";
import { SqliteBoard } from "../src/services/board.ts";
import { CoordinatorSessionStore, SIGN_IN_REQUIRED, type CoordinatorSessionDeps } from "../src/services/coordinator-session.ts";
import { Tmux, tmuxSessionName } from "../src/services/coordinator-tmux.ts";
import { IdentityStore } from "../src/services/identity.ts";
import { GrantStore, requirementFor, WRITE_ROUTES } from "../src/services/permissions.ts";
import { principalOf } from "../src/api/sign-in.ts";
import { WorkstreamStore, type Workstream } from "../src/services/workstreams.ts";

// docs/SDD-project-coordinator.md §3, §5, §6, card P1: a project's own
// coordinator workstream (projectHome), its policy, hidden from the
// Workstreams list, and the three /projects/:id/coordinator routes. The
// tmux test runs the stand-in claude in a tmux server of its own
// (`tmux -L wissel-test-<random>`, killed afterwards): never the "wissel"
// socket, never the owner's tmux. No model is called.

const STAND_IN = join(import.meta.dir, "fixtures", "claude-stream", "claude");
const HAVE_TMUX = Tmux.available();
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

const P1 = { id: "p1", name: "WISSEL" };
const entry = (projectId: string) => ({ projectId, role: "follow" as const, decider: "Milton", decideAlone: ["plan-batch" as const], mustAsk: ["pr.merge-forward" as const], never: ["host.restart-when-idle" as const] });

describe("the store", () => {
  test("one per project, named after it, session mode on tmux, not wanted until opened; hidden from listShown and forProject", () => {
    const ws = new WorkstreamStore(new SqliteBoard().db);
    const made = ws.ensureProjectHome(P1);
    expect(made.created).toBe(true);
    expect(made.workstream).toMatchObject({ name: "WISSEL", projectHome: "p1", coordinator: { mode: "session", host: "tmux", wanted: false } });
    expect(made.workstream.projects).toEqual([{ projectId: "p1", role: "decide", decideAlone: [], mustAsk: [], never: [] }]);
    const again = ws.ensureProjectHome({ id: "p1", name: "renamed" });
    expect(again).toEqual({ workstream: made.workstream, created: false });
    expect(ws.list().filter((w) => w.projectHome === "p1")).toHaveLength(1);
    expect(ws.projectHomeOf("p1")?.id).toBe(made.workstream.id);
    expect(ws.ensureProjectHome({ id: "p2", name: "Other" }).workstream.id).not.toBe(made.workstream.id);
    expect(ws.listShown()).toEqual([]);
    expect(ws.forProject("p1")).toBeUndefined();
    // wanted is set and cleared alone; a PATCH keeps it.
    expect(ws.setWanted(made.workstream.id, true)?.coordinator).toEqual({ mode: "session", host: "tmux", wanted: true });
    const patched = ws.update(made.workstream.id, { coordinator: { mode: "session", dailySpendUsd: 7 } });
    expect(patched.ok && patched.workstream.coordinator).toEqual({ mode: "session", host: "tmux", wanted: true, dailySpendUsd: 7 });
    expect(ws.get(made.workstream.id)?.coordinator?.wanted).toBe(true);
  });

  test("policy carries over from the project's one single-project workstream", () => {
    const ws = new WorkstreamStore(new SqliteBoard().db);
    const old = ws.create({ name: "Ready for first users", projects: [entry("p1")], coordinator: { mode: "session" } });
    expect(old.ok).toBe(true);
    const home = ws.ensureProjectHome(P1).workstream;
    expect(home.projects).toEqual([entry("p1")]);
    expect(home.name).toBe("WISSEL");
    // The old workstream is untouched and still listed, and still the
    // project's workstream for cards and grants.
    expect(ws.listShown().map((w) => w.name)).toEqual(["Ready for first users"]);
    expect(ws.forProject("p1")?.name).toBe("Ready for first users");
  });

  test("a multi-project workstream, or none, gives the defaults; multi-project workstreams are unchanged", () => {
    const ws = new WorkstreamStore(new SqliteBoard().db);
    const multi = ws.create({ name: "Cross-repo", projects: [entry("p1"), entry("p2")] });
    if (!multi.ok) throw new Error(multi.error);
    const before = JSON.stringify(ws.get(multi.workstream.id));
    expect(ws.ensureProjectHome(P1).workstream.projects).toEqual([{ projectId: "p1", role: "decide", decideAlone: [], mustAsk: [], never: [] }]);
    expect(JSON.stringify(ws.get(multi.workstream.id))).toBe(before);
    // The home doesn't count as the project's workstream: the multi-project
    // one may still change its projects, and a project still sits in one.
    expect(ws.update(multi.workstream.id, { projects: [entry("p1")] }).ok).toBe(true);
    expect(ws.create({ name: "Clash", projects: [entry("p1")] })).toMatchObject({ ok: false, error: expect.stringContaining("Cross-repo") });
  });

  test("a project's coordinator keeps exactly its one project", () => {
    const ws = new WorkstreamStore(new SqliteBoard().db);
    const home = ws.ensureProjectHome(P1).workstream;
    expect(ws.update(home.id, { projects: [] })).toMatchObject({ ok: false, status: 400 });
    expect(ws.update(home.id, { projects: [{ ...entry("p2"), role: "decide" }] })).toMatchObject({ ok: false, status: 400 });
    expect(ws.update(home.id, { projects: [{ projectId: "p1", role: "decide", decideAlone: ["plan-batch"], mustAsk: [], never: [] }] }).ok).toBe(true);
  });
});

/** An app with project p1 registered; the session host's deps as given. */
function appWith(deps: Partial<CoordinatorSessionDeps>) {
  const dir = mkdtempSync(join(tmpdir(), "wissel-project-coord-"));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  const board = new SqliteBoard();
  const app = createApp(board, Registry.from([]), undefined, {
    harnesses: HarnessPool.from([{ id: "h1", tool: "claude-cli", label: "Main", enabled: true, env: { CLAUDE_CONFIG_DIR: join(dir, "cfg") } }]),
    coordinatorSessionDeps: { homeDir: dir, isTrusted: async () => true, instructions: async () => "STANDING INSTRUCTIONS", tickMs: 0, log: () => {}, ...deps },
  });
  board.db.run("INSERT INTO projects (id, name, path, source, createdAt) VALUES ('p1', 'WISSEL', '/tmp/wissel-project-coord', 'local', '2026-12-01T00:00:00Z')");
  const call = async (method: string, path: string, f: (req: Request) => Response | Promise<Response> = app, token?: string) => {
    const r = await f(new Request(`http://x${path}`, { method, headers: token ? { authorization: `Bearer ${token}` } : {} }));
    const text = await r.text();
    return { status: r.status, body: (text.startsWith("{") ? JSON.parse(text) : {}) as { workstreamId?: string; row?: { state: string; host?: string }; keepAlive?: unknown; startError?: string; error?: string } };
  };
  return { dir, board, app, call, workstreams: new WorkstreamStore(board.db) };
}

describe("the routes", () => {
  test("the write routes need policy.edit on the project; the read is board.read", () => {
    for (const path of ["/projects/p1/coordinator/open", "/projects/p1/coordinator/stop"]) {
      expect(requirementFor("POST", path)).toMatchObject({ needs: ["policy.edit"], place: "project" });
      expect(WRITE_ROUTES.some((r) => r.method === "POST" && r.path === path.replace("p1", "*"))).toBe(true);
    }
    expect(requirementFor("GET", "/projects/p1/coordinator")).toMatchObject({ needs: ["board.read"], place: "instance" });
  });

  test("open refused by the host still makes the workstream and sets wanted, saying why; GET and stop; unknown project is 404", async () => {
    const t = appWith({ signIn: () => false });
    expect(await t.call("GET", "/projects/p1/coordinator")).toEqual({ status: 200, body: {} });
    expect((await t.call("POST", "/projects/p1/coordinator/stop")).body).toEqual({});
    const opened = await t.call("POST", "/projects/p1/coordinator/open");
    expect(opened.status).toBe(200);
    expect(opened.body.startError).toBe(SIGN_IN_REQUIRED);
    const id = opened.body.workstreamId!;
    expect(opened.body.row).toMatchObject({ workstreamId: id, state: "stopped" });
    // The pane shows why keep-alive leaves it down (§4.2).
    expect(opened.body.keepAlive).toEqual({ wanted: true, failures: 0, skipped: { reason: "sign-in", text: SIGN_IN_REQUIRED } });
    expect((await t.call("GET", "/projects/p1/coordinator")).body.keepAlive).toMatchObject({ wanted: true, skipped: { reason: "sign-in" } });
    expect(t.workstreams.get(id)).toMatchObject({ name: "WISSEL", projectHome: "p1", coordinator: { mode: "session", host: "tmux", wanted: true } });
    expect((await t.call("POST", "/projects/p1/coordinator/open")).body.workstreamId).toBe(id);
    expect(t.workstreams.list().filter((w) => w.projectHome === "p1")).toHaveLength(1);
    expect(await t.call("GET", "/projects/p1/coordinator")).toMatchObject({ status: 200, body: { workstreamId: id, row: { state: "stopped" } } });
    // Hidden from the Workstreams list; its own routes work as for any.
    expect(await (await t.app(new Request("http://x/workstreams"))).json()).toEqual([]);
    expect(((await (await t.app(new Request(`http://x/workstreams/${id}`))).json()) as Workstream).projectHome).toBe("p1");
    expect((await t.call("GET", `/workstreams/${id}/session`)).status).toBe(200);
    const stopped = await t.call("POST", "/projects/p1/coordinator/stop");
    expect(stopped).toMatchObject({ status: 200, body: { workstreamId: id, row: { state: "stopped" } } });
    expect(t.workstreams.get(id)?.coordinator?.wanted).toBe(false);
    expect(stopped.body.keepAlive).toEqual({ wanted: false, failures: 0 });
    // The workstream's own session Stop clears wanted too, so keep-alive
    // doesn't undo it.
    await t.call("POST", "/projects/p1/coordinator/open");
    expect(t.workstreams.get(id)?.coordinator?.wanted).toBe(true);
    expect((await t.call("POST", `/workstreams/${id}/session/stop`)).status).toBe(200);
    expect(t.workstreams.get(id)?.coordinator?.wanted).toBe(false);
    for (const [method, path] of [["GET", "/projects/nope/coordinator"], ["POST", "/projects/nope/coordinator/open"], ["POST", "/projects/nope/coordinator/stop"]] as const) {
      expect((await t.call(method, path)).status).toBe(404);
    }
    expect(t.workstreams.list()).toHaveLength(1);
    expect((await t.call("DELETE", "/projects/p1/coordinator")).status).toBe(405);
  });

  test("first-run trust (§4.6): an untrusted folder opens the pane with the setup card's exact command, and no owner task", async () => {
    const t = appWith({ signIn: () => true, isTrusted: async () => false });
    const opened = await t.call("POST", "/projects/p1/coordinator/open");
    expect(opened.status).toBe(200);
    const folder = join(t.dir, ".wissel", "coordinator", opened.body.workstreamId!);
    expect(opened.body.startError).toContain("doesn't trust");
    expect(opened.body.keepAlive).toMatchObject({ wanted: true, skipped: { reason: "untrusted", trust: { folder, command: `cd ${folder} && CLAUDE_CONFIG_DIR=${join(t.dir, "cfg")} claude` } } });
    expect((await t.call("GET", "/projects/p1/coordinator")).body.keepAlive).toMatchObject({ skipped: { trust: { folder } } });
    const tasks = (await (await t.app(new Request("http://x/owner-tasks"))).json()) as unknown;
    expect(JSON.stringify(tasks)).not.toContain("Trust the coordinator workspace");
  });

  test("migration (§4.7): the first open takes the old workstream's policy and stops its session; nothing is deleted; later opens leave it", async () => {
    const t = appWith({ signIn: () => false });
    const sessions = new CoordinatorSessionStore(t.board.db);
    const old = t.workstreams.create({ name: "Ready for first users", projects: [entry("p1")], coordinator: { mode: "session", host: "stream" } });
    if (!old.ok) throw new Error(old.error);
    const other = t.workstreams.create({ name: "Cross-repo", projects: [entry("p2"), entry("p3")], coordinator: { mode: "session", host: "stream" } });
    if (!other.ok) throw new Error(other.error);
    sessions.update(old.workstream.id, { state: "idle", host: "stream", sessionId: "s-old", spendTodayUsd: 1.5, spendDay: new Date().toISOString().slice(0, 10) });
    sessions.update(other.workstream.id, { state: "idle", host: "stream", sessionId: "s-other" });
    const before = JSON.stringify(t.workstreams.get(old.workstream.id));

    const opened = await t.call("POST", "/projects/p1/coordinator/open");
    expect(opened.status).toBe(200);
    const home = t.workstreams.get(opened.body.workstreamId!)!;
    expect(home.projects).toEqual([entry("p1")]);
    // Stopped, with its conversation and spend kept.
    expect(sessions.get(old.workstream.id)).toMatchObject({ state: "stopped", sessionId: "s-old", spendTodayUsd: 1.5 });
    // The workstream itself as it was, still in the Workstreams list.
    expect(JSON.stringify(t.workstreams.get(old.workstream.id))).toBe(before);
    const listed = (await (await t.app(new Request("http://x/workstreams"))).json()) as Workstream[];
    expect(listed.map((w) => w.name).sort()).toEqual(["Cross-repo", "Ready for first users"]);
    expect(t.workstreams.list()).toHaveLength(3);
    // A multi-project workstream is not touched.
    expect(sessions.get(other.workstream.id)).toMatchObject({ state: "idle", sessionId: "s-other" });

    // Only the first open migrates: the owner may start the old one again.
    sessions.update(old.workstream.id, { state: "idle" });
    await t.call("POST", "/projects/p1/coordinator/open");
    expect(sessions.get(old.workstream.id)?.state).toBe("idle");
  });

  test("migration leaves a workstream without a session alone: no session row is made", async () => {
    const t = appWith({ signIn: () => false });
    const sessions = new CoordinatorSessionStore(t.board.db);
    const old = t.workstreams.create({ name: "Cards only", projects: [entry("p1")] });
    if (!old.ok) throw new Error(old.error);
    const before = JSON.stringify(t.workstreams.get(old.workstream.id));
    expect((await t.call("POST", "/projects/p1/coordinator/open")).status).toBe(200);
    expect(sessions.get(old.workstream.id)).toBeUndefined();
    expect(JSON.stringify(t.workstreams.get(old.workstream.id))).toBe(before);
  });

  test("with sign-in on: policy.edit on the project opens and stops; board.read only reads; another project's grant is refused", async () => {
    const t = appWith({ signIn: () => false });
    const authLog = new AuthorizationLog(t.board.db);
    authLog.ensureOwner("milton");
    const identity = new IdentityStore(t.board.db);
    const grants = new GrantStore(t.board.db);
    const stack = withSignIn(
      withAuthorizationRecords(
        withPermissions(t.app, { grants, placeOf: async (from, parts) => (from === "project" && parts[1] ? { projectId: parts[1] } : undefined) }),
        authLog,
        { principalFor: principalOf },
      ),
      { mode: "tokens", identity, secure: false },
    );
    const person = (handle: string, scope: { kind: "instance" } | { kind: "project"; id: string }, perms: ("board.read" | "policy.edit")[]) => {
      const id = (identity.addPerson(handle, handle) as { principal: { id: string } }).principal.id;
      grants.grant(OWNER_PRINCIPAL_ID, id, { kind: "instance" }, ["board.read"]);
      if (perms.includes("policy.edit")) expect(grants.grant(OWNER_PRINCIPAL_ID, id, scope, ["policy.edit"]).ok).toBe(true);
      const tok = identity.createToken(id, handle);
      if (!tok.ok) throw new Error(tok.error);
      return tok.secret;
    };
    const lead = person("lead", { kind: "project", id: "p1" }, ["board.read", "policy.edit"]);
    const elsewhere = person("elsewhere", { kind: "project", id: "p9" }, ["board.read", "policy.edit"]);
    const reader = person("reader", { kind: "instance" }, ["board.read"]);

    expect((await t.call("POST", "/projects/p1/coordinator/open", stack)).status).toBe(401);
    for (const tok of [reader, elsewhere]) {
      expect((await t.call("POST", "/projects/p1/coordinator/open", stack, tok)).status).toBe(403);
      expect((await t.call("POST", "/projects/p1/coordinator/stop", stack, tok)).status).toBe(403);
    }
    expect(t.workstreams.list()).toEqual([]);
    const opened = await t.call("POST", "/projects/p1/coordinator/open", stack, lead);
    expect(opened.status).toBe(200);
    expect(await t.call("GET", "/projects/p1/coordinator", stack, reader)).toMatchObject({ status: 200, body: { workstreamId: opened.body.workstreamId } });
    expect((await t.call("POST", "/projects/p1/coordinator/stop", stack, lead)).status).toBe(200);
  });

  test.skipIf(!HAVE_TMUX)("open starts the tmux session once; a second open starts no other; stop clears wanted and ends it", async () => {
    const dir = mkdtempSync(join(tmpdir(), "wissel-project-coord-stand-in-"));
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
    const logPath = join(dir, "claude.log");
    const scriptPath = join(dir, "script.json");
    writeFileSync(scriptPath, "{}");
    const socket = `wissel-test-${randomBytes(4).toString("hex")}`;
    const tmux = new Tmux({ socket, systemdScope: false });
    cleanups.push(() => tmux.killServer());
    const t = appWith({ signIn: () => true, command: [process.execPath, STAND_IN], extraEnv: { FAKE_CLAUDE_LOG: logPath, FAKE_CLAUDE_SCRIPT: scriptPath }, tmux: { socket, systemdScope: false, pollMs: 200, exitWaitMs: 3000 } });
    const spawns = () => (existsSync(logPath) ? readFileSync(logPath, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l) as { event: string }) : []).filter((e) => e.event === "spawn");

    const opened = await t.call("POST", "/projects/p1/coordinator/open");
    const id = opened.body.workstreamId!;
    cleanups.push(() => t.call("POST", "/projects/p1/coordinator/stop"));
    expect(opened.status).toBe(200);
    expect(opened.body.startError).toBeUndefined();
    expect(opened.body.row).toMatchObject({ state: "starting", host: "tmux" });
    expect(await tmux.hasSession(tmuxSessionName(id))).toBe(true);
    await waitFor(() => spawns().length === 1, 10_000, "the spawn");
    const again = await t.call("POST", "/projects/p1/coordinator/open");
    expect(again.body.workstreamId).toBe(id);
    await Bun.sleep(300);
    expect(spawns()).toHaveLength(1);

    const stopped = await t.call("POST", "/projects/p1/coordinator/stop");
    expect(stopped.body.row).toMatchObject({ state: "stopped" });
    expect(t.workstreams.get(id)?.coordinator?.wanted).toBe(false);
    await waitFor(async () => !(await tmux.hasSession(tmuxSessionName(id))), 10_000, "the tmux session to end");
  });
});
