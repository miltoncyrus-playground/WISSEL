import { afterEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { randomBytes, randomUUID } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createApp } from "../src/api/server.ts";
import { wasPermitted, withPermissions } from "../src/api/permission-door.ts";
import { principalOf, withIdentityRoutes, withSignIn } from "../src/api/sign-in.ts";
import { HarnessPool } from "../src/core/harness-pool.ts";
import { Registry } from "../src/core/registry.ts";
import { AuthorizationLog, OWNER_PRINCIPAL_ID, withAuthorizationRecords } from "../src/services/authorization.ts";
import { SqliteBoard } from "../src/services/board.ts";
import { coordinatorCredentials, CoordinatorSessionHost, CoordinatorSessionStore } from "../src/services/coordinator-session.ts";
import { coordinatorToolAllowed, HOOKS_FILE, hooksSettingsFor, SESSION_HOOK_EVENTS, Tmux, tmuxSessionName } from "../src/services/coordinator-tmux.ts";
import { DecisionStore } from "../src/services/decisions.ts";
import { IdentityStore } from "../src/services/identity.ts";
import { OwnerTaskStore } from "../src/services/owner-tasks.ts";
import { coordinatorReaches, GrantStore, requirementFor } from "../src/services/permissions.ts";
import { evaluate, GateLog } from "../src/services/policy-gate.ts";
import { WorkstreamStore } from "../src/services/workstreams.ts";

// docs/SDD-coordinator-tmux.md §4.2, §5, §6, card 2: the hooks file, the
// hook route, busy and idle, and PreToolUse to the gate. The tmux tests run
// the stand-in claude's interactive mode in a tmux server of their own
// (`tmux -L wissel-test-<random>`, killed after each test), and its hooks
// really curl the board: the full stack (sign-in, the permission door, the
// app) served on a loopback port. Never the "wissel" socket, never the
// owner's tmux. No model is called.

const STAND_IN = join(import.meta.dir, "fixtures", "claude-stream", "claude");
const HAVE_TMUX = Tmux.available();
const HAVE_CURL = Bun.which("curl") !== null;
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
  event: string;
  text?: string;
  hook?: string;
  status?: number;
  stdout?: string;
  tool?: string;
  reason?: string;
}

/** The board's whole stack on a loopback port, a workstream on the tmux
 *  host and another one, and the session host with real hooks. */
async function setup(script: unknown = {}) {
  const dir = mkdtempSync(join(tmpdir(), "wissel-coord-hooks-"));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  const logPath = join(dir, "claude.log");
  const scriptPath = join(dir, "script.json");
  writeFileSync(scriptPath, JSON.stringify(script));

  const board = new SqliteBoard();
  const authLog = new AuthorizationLog(board.db);
  authLog.ensureOwner("milton");
  const identity = new IdentityStore(board.db);
  const grants = new GrantStore(board.db);
  const workstreams = new WorkstreamStore(board.db);
  const made = workstreams.create({ name: "Checkout flow", projects: [], coordinator: { mode: "session", host: "tmux" } });
  const otherMade = workstreams.create({ name: "Other", projects: [], coordinator: { mode: "session", host: "tmux" } });
  if (!made.ok || !otherMade.ok) throw new Error("workstreams");
  const ws = made.workstream;
  const other = otherMade.workstream;

  let stack: (req: Request) => Response | Promise<Response> = () => new Response("not yet", { status: 503 });
  const server = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: (req) => stack(req) });
  cleanups.push(() => server.stop(true));
  const base = `http://127.0.0.1:${server.port}`;

  const socket = `wissel-test-${randomBytes(4).toString("hex")}`;
  const tmux = new Tmux({ socket, systemdScope: false });
  cleanups.push(() => tmux.killServer());

  // The tokens the host minted, so a test can post as the session.
  const sessionTokens: string[] = [];
  const mint = coordinatorCredentials(identity, base);
  const host = new CoordinatorSessionHost({
    store: new CoordinatorSessionStore(board.db),
    workstreams,
    projects: async () => [],
    board,
    ownerTasks: new OwnerTaskStore(board.db, board),
    decisions: new DecisionStore(board.db),
    harnesses: HarnessPool.from([{ id: "h1", tool: "claude-cli", label: "Main", enabled: true, env: { CLAUDE_CONFIG_DIR: join(dir, "cfg") } }]),
    homeDir: dir,
    command: [process.execPath, STAND_IN],
    extraEnv: { FAKE_CLAUDE_LOG: logPath, FAKE_CLAUDE_SCRIPT: scriptPath },
    isTrusted: async () => true,
    instructions: async () => "STANDING INSTRUCTIONS",
    signIn: () => true,
    tickMs: 0,
    log: () => {},
    credentials: (w) => {
      const c = mint(w);
      if (c.ok) sessionTokens.push(c.env.WISSEL_TOKEN!);
      return c;
    },
    revokeCredentials: (id) => identity.revokeCoordinatorToken(id),
    tmux: { socket, systemdScope: false, pollMs: 200, exitWaitMs: 3000, boardUrl: base },
  });
  cleanups.push(() => host.dispose());
  cleanups.push(() => host.stop(ws.id));

  const app = createApp(board, Registry.from([]), undefined, { harnesses: HarnessPool.from([]), coordinatorSession: host, authorization: { log: authLog, principalFor: principalOf, permitted: wasPermitted } });
  stack = withSignIn(
    withAuthorizationRecords(withPermissions(withIdentityRoutes(app, identity, grants), { grants, placeOf: async (from, parts) => (from === "workstream" && parts[1] ? { workstreamId: parts[1] } : undefined) }), authLog, { principalFor: principalOf }),
    { mode: "tokens", identity, secure: false },
  );

  const owner = identity.createToken(OWNER_PRINCIPAL_ID, "setup");
  if (!owner.ok) throw new Error(owner.error);
  const hook = (token: string | undefined, input: unknown, workstreamId = ws.id) =>
    fetch(`${base}/workstreams/${workstreamId}/session/hook`, { method: "POST", headers: { "content-type": "application/json", ...(token ? { authorization: `Bearer ${token}` } : {}) }, body: JSON.stringify(input) });

  const log = (): LogEntry[] => (existsSync(logPath) ? readFileSync(logPath, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l) as LogEntry) : []);
  const inputs = () => log().filter((e) => e.event === "input");
  const gateLog = new GateLog(board.db);
  const folder = join(dir, ".wissel", "coordinator", ws.id);
  return { dir, board, identity, grants, workstreams, ws, other, base, tmux, host, app, owner, hook, log, inputs, gateLog, sessionTokens, folder, name: tmuxSessionName(ws.id), authLog };
}

describe("the hooks file", () => {
  test("each of the four hooks curls the board's hook route with $WISSEL_TOKEN; PreToolUse matches every tool and fails closed", () => {
    const s = hooksSettingsFor("http://127.0.0.1:8787/", "ws-1");
    expect(Object.keys(s.hooks)).toEqual([...SESSION_HOOK_EVENTS]);
    for (const e of SESSION_HOOK_EVENTS) {
      const [group] = s.hooks[e] as { matcher?: string; hooks: { type: string; command: string; timeout: number }[] }[];
      expect(group!.hooks).toHaveLength(1);
      const h = group!.hooks[0]!;
      expect(h.type).toBe("command");
      expect(h.command).toContain("'http://127.0.0.1:8787/workstreams/ws-1/session/hook'");
      // The token comes from the pane's env, never the file.
      expect(h.command).toContain('"Authorization: Bearer $WISSEL_TOKEN"');
      expect(h.command.includes("exit 2")).toBe(e === "PreToolUse");
      expect(group!.matcher).toBe(e === "PreToolUse" ? "*" : undefined);
    }
  });

  test("the allowed tools are mcp__wissel__* and nothing else", () => {
    expect(coordinatorToolAllowed("mcp__wissel__note")).toBe(true);
    expect(coordinatorToolAllowed("mcp__wissel__propose_action")).toBe(true);
    for (const t of ["Bash", "Edit", "Write", "WebFetch", "mcp__other__x", "mcp__wissel"]) expect(coordinatorToolAllowed(t)).toBe(false);
  });

  test("the gate denies a session tool by hard limit, whatever the role or Shadow", () => {
    const d = evaluate({ kind: "session.tool", workstreamId: "w", tool: { name: "Bash" } }, { hardLimits: { production: { accounts: [], clusters: [], hosts: [] }, readOnlyRepos: [] }, now: new Date(), mainBranch: "main", channels: [], shadow: true, project: { role: "decide-over", decideAlone: [], mustAsk: [], never: [] } });
    expect(d).toMatchObject({ verdict: "deny", mode: "live" });
    expect(d.rule).toStartWith("hard-limit: Bash is not one of the coordinator session's tools");
  });
});

describe.skipIf(!HAVE_CURL)("POST /workstreams/:id/session/hook", () => {
  test("is a service route: only this workstream's coordinator token, not the owner, a member with policy.edit, or another workstream's coordinator", async () => {
    expect(requirementFor("POST", "/workstreams/w1/session/hook")).toMatchObject({ needs: "service", place: "workstream" });
    expect(coordinatorReaches("POST", "/workstreams/w1/session/hook", "w1")).toBe(true);
    expect(coordinatorReaches("POST", "/workstreams/w2/session/hook", "w1")).toBe(false);
    expect(coordinatorReaches("POST", "/workstreams/w1/session/start", "w1")).toBe(false);

    const t = await setup();
    const input = { hook_event_name: "Stop", session_id: randomUUID() };
    const dana = (t.identity.addPerson("dana", "Dana") as { principal: { id: string } }).principal.id;
    expect(t.grants.grant(OWNER_PRINCIPAL_ID, dana, { kind: "instance" }, ["policy.edit", "board.read"]).ok).toBe(true);
    const danaToken = t.identity.createToken(dana, "dana");
    if (!danaToken.ok) throw new Error(danaToken.error);
    const otherToken = t.identity.issueCoordinatorToken(t.other.id, t.other.name);
    const ownToken = t.identity.issueCoordinatorToken(t.ws.id, t.ws.name);
    if (!otherToken.ok || !ownToken.ok) throw new Error("tokens");

    expect((await t.hook(undefined, input)).status).toBe(401);
    expect((await t.hook("wso_not-a-token", input)).status).toBe(401);
    for (const token of [t.owner.secret, danaToken.secret, otherToken.secret]) {
      const r = await t.hook(token, input);
      expect(r.status).toBe(403);
    }
    // The other workstream's token is good on its own route.
    expect((await t.hook(otherToken.secret, input, t.other.id)).status).toBe(200);
    // Its own token: a hook for a session this board doesn't run is ignored.
    const own = await t.hook(ownToken.secret, input);
    expect(own.status).toBe(200);
    expect(await own.json()).toEqual({});
    expect((await t.hook(ownToken.secret, { session_id: "x" })).status).toBe(400);
    // A revoked token is refused.
    t.identity.revokeCoordinatorToken(t.ws.id);
    expect((await t.hook(ownToken.secret, input)).status).toBe(401);
    // Refusals are in the authorization log as denied.
    expect(t.authLog.list({ principalId: OWNER_PRINCIPAL_ID }).filter((r) => r.action.kind === "POST /workstreams/:id/session/hook").map((r) => r.outcome)).toEqual(["denied"]);

    // Without sign-in (the owner behind every request) nothing gets in.
    const bare = await t.app(new Request(`http://x/workstreams/${t.ws.id}/session/hook`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(input) }));
    expect(bare.status).toBe(403);
  });

  test("PreToolUse: a tool outside the session's own goes to the gate and is denied with its verdict; a Wissel tool passes untouched", async () => {
    const t = await setup();
    const token = t.identity.issueCoordinatorToken(t.ws.id, t.ws.name);
    if (!token.ok) throw new Error(token.error);
    const denied = await t.hook(token.secret, { hook_event_name: "PreToolUse", tool_name: "Bash", tool_input: { command: "gh pr merge 12" } });
    expect(denied.status).toBe(200);
    const out = (await denied.json()) as { hookSpecificOutput: { hookEventName: string; permissionDecision: string; permissionDecisionReason: string } };
    expect(out.hookSpecificOutput).toMatchObject({ hookEventName: "PreToolUse", permissionDecision: "deny" });
    expect(out.hookSpecificOutput.permissionDecisionReason).toStartWith("Wissel's policy gate answered deny (hard-limit: Bash is not one of the coordinator session's tools");
    const [rec] = t.gateLog.list(t.ws.id);
    expect(rec).toMatchObject({ workstreamId: t.ws.id, verdict: "deny", action: { kind: "session.tool", tool: { name: "Bash", input: '{"command":"gh pr merge 12"}' } } });

    const allowed = await t.hook(token.secret, { hook_event_name: "PreToolUse", tool_name: "mcp__wissel__note", tool_input: { text: "hi" } });
    expect(await allowed.json()).toEqual({});
    expect(t.gateLog.list(t.ws.id)).toHaveLength(1);
    expect((await t.hook(token.secret, { hook_event_name: "PreToolUse" })).status).toBe(400);
  });
});

if (!HAVE_TMUX || !HAVE_CURL) test.skip("the hook tests in tmux need tmux and curl, and one is not installed here", () => {});

describe.skipIf(!HAVE_TMUX || !HAVE_CURL)("the hooks in a tmux session", () => {
  test("SessionStart records the session; UserPromptSubmit makes it busy and Stop idle again, live on the first, letting queued input in", async () => {
    const t = await setup({ turns: [{}, { delayMs: 1500 }] });
    expect(await t.host.start(t.ws.id)).toEqual({ ok: true });
    const settings = JSON.parse(readFileSync(join(t.folder, HOOKS_FILE), "utf8")) as { hooks: Record<string, unknown> };
    expect(Object.keys(settings.hooks)).toEqual([...SESSION_HOOK_EVENTS]);
    expect(JSON.stringify(settings)).not.toContain(t.sessionTokens[0]!);
    await waitFor(() => t.host.row(t.ws.id).state === "live", 15_000, "live on the first Stop");
    const row = t.host.row(t.ws.id);
    expect(row.busy).toBe(false);
    expect(row.lastTurnAt).toBeDefined();
    expect(row.transcriptPath).toBe(join(t.dir, "cfg", "projects", t.folder.replace(/[^a-zA-Z0-9]/g, "-"), `${row.sessionId}.jsonl`));
    // Every hook so far reached the board and got its answer. The board
    // goes live when the Stop hook reaches it; the stand-in logs that hook
    // only once its curl returns, a moment later (flaky in CI on #102).
    await waitFor(() => t.log().filter((e) => e.event === "hook").length >= 3, 10_000, "the Stop hook's own log line");
    const hooks = t.log().filter((e) => e.event === "hook");
    expect(hooks.map((h) => h.hook)).toEqual(["SessionStart", "UserPromptSubmit", "Stop"]);
    for (const h of hooks) expect([h.hook, h.status, h.stdout]).toEqual([h.hook, 0, "{}"]);

    // Someone attached types a turn: only the hooks can tell the board.
    expect(await t.tmux.typeAndSubmit(t.name, "typed by hand")).toBe(true);
    await waitFor(() => t.host.row(t.ws.id).busy === true, 10_000, "busy from UserPromptSubmit");
    // Input sent meanwhile waits for the Stop.
    await t.host.send(t.ws.id, "queued while busy");
    expect(t.host.queued(t.ws.id)).toEqual(["queued while busy"]);
    await waitFor(() => t.inputs().length === 3, 10_000, "the nudge after the Stop");
    expect(t.inputs().map((e) => e.text)).toEqual([expect.any(String), "typed by hand", "1 request. Call wissel_inbox."]);
    await waitFor(() => t.host.row(t.ws.id).busy === false, 10_000, "idle after the last Stop");
    expect(t.host.inbox(t.ws.id)).toEqual(["queued while busy"]);
    expect(t.host.queued(t.ws.id)).toEqual([]);
  });

  test("PreToolUse in the session: an unlisted tool is sent to the gate and denied there with the gate's reason; a Wissel tool runs", async () => {
    const t = await setup({ turns: [{}, { toolCall: { name: "Bash", input: { command: "rm -rf ~/work" } } }, { toolCall: { name: "mcp__wissel__note", input: { text: "noted" } } }] });
    await t.host.start(t.ws.id);
    await waitFor(() => t.host.row(t.ws.id).state === "live", 15_000, "live");
    await t.host.send(t.ws.id, "clean up the checkout");
    await waitFor(() => t.log().some((e) => e.event === "tool-denied"), 10_000, "the denial");
    const denial = t.log().find((e) => e.event === "tool-denied")!;
    expect(denial.tool).toBe("Bash");
    expect(denial.reason).toStartWith("Wissel's policy gate answered deny (hard-limit: Bash is not one of the coordinator session's tools");
    expect(t.gateLog.list(t.ws.id)).toMatchObject([{ verdict: "deny", action: { kind: "session.tool", tool: { name: "Bash", input: '{"command":"rm -rf ~/work"}' } } }]);
    // Nothing waits at a prompt: the turn ended and the session is idle.
    await waitFor(() => t.host.row(t.ws.id).busy === false && t.log().filter((e) => e.event === "hook" && e.hook === "Stop").length === 2, 10_000, "the turn's Stop");

    await t.host.send(t.ws.id, "note it");
    await waitFor(() => t.log().some((e) => e.event === "tool-ran"), 10_000, "the Wissel tool");
    expect(t.log().find((e) => e.event === "tool-ran")!.tool).toBe("mcp__wissel__note");
    expect(t.gateLog.list(t.ws.id)).toHaveLength(1);
  });

  test("a SessionStart whose session id isn't the --session-id is refused and not recorded", async () => {
    const t = await setup();
    await t.host.start(t.ws.id);
    await waitFor(() => t.host.row(t.ws.id).state === "live", 15_000, "live");
    const before = t.host.row(t.ws.id);
    const token = t.sessionTokens.at(-1)!;
    const wrong = await t.hook(token, { hook_event_name: "SessionStart", source: "startup", session_id: randomUUID(), transcript_path: "/tmp/elsewhere.jsonl" });
    expect(wrong.status).toBe(409);
    expect(((await wrong.json()) as { error: string }).error).toContain(`not ${before.sessionId}, the one it was started with`);
    expect(t.host.row(t.ws.id)).toMatchObject({ sessionId: before.sessionId, transcriptPath: before.transcriptPath, state: "live" });
    // The matching one is recorded.
    const right = await t.hook(token, { hook_event_name: "SessionStart", source: "startup", session_id: before.sessionId, transcript_path: join(t.dir, "moved.jsonl") });
    expect(right.status).toBe(200);
    expect(t.host.row(t.ws.id).transcriptPath).toBe(join(t.dir, "moved.jsonl"));
  });
});
