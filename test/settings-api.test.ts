import { describe, expect, test } from "bun:test";
import { createApp } from "../src/api/server.ts";
import { SqliteBoard } from "../src/services/board.ts";
import { Registry } from "../src/core/registry.ts";
import { HarnessPool } from "../src/core/harness-pool.ts";
import { AuthorizationLog, OWNER_PRINCIPAL_ID, withAuthorizationRecords } from "../src/services/authorization.ts";
import { PolicyRevisions } from "../src/services/policy-revision.ts";
import { IdentityStore } from "../src/services/identity.ts";
import { GrantStore } from "../src/services/permissions.ts";
import { InstanceSettings } from "../src/services/instance-settings.ts";
import { STARTUP_ONLY } from "../src/core/instance-settings.ts";
import { wasPermitted, withPermissions } from "../src/api/permission-door.ts";
import { principalOf, withIdentityRoutes, withSignIn } from "../src/api/sign-in.ts";

// docs/SDD-settings-tab.md §4.4, §4.6, §5 (API); build plan card 2.

function setup(env: Record<string, string | undefined> = {}) {
  const board = new SqliteBoard();
  const log = new AuthorizationLog(board.db);
  log.ensureOwner("milton");
  const policy = new PolicyRevisions(board.db);
  const identity = new IdentityStore(board.db);
  const grants = new GrantStore(board.db);
  const settings = new InstanceSettings(board.db, env);
  const inner = createApp(board, Registry.from([]), undefined, {
    harnesses: HarnessPool.from([]),
    authorization: { log, principalFor: principalOf, policy, permitted: wasPermitted },
    instanceSettings: settings,
    startupEnv: { WISSEL_BIND: "127.0.0.1", WISSEL_PORT: "4400", WISSEL_TOKEN: "sekret-token" },
  });
  const fetch = withSignIn(
    withAuthorizationRecords(withPermissions(withIdentityRoutes(inner, identity, grants), { grants, placeOf: async () => undefined }), log, { principalFor: principalOf, policy }),
    { mode: "tokens", identity, secure: false },
  );
  const person = (h: string, perms: string[]) => {
    const id = (identity.addPerson(h, h) as { principal: { id: string } }).principal.id;
    if (perms.length) grants.grant(OWNER_PRINCIPAL_ID, id, { kind: "instance" }, perms as never);
    const token = (identity.createToken(id, "t") as { secret: string }).secret;
    return { id, token };
  };
  const call = async (token: string, method: string, path: string, body?: unknown) => {
    const r = await fetch(new Request(`http://x${path}`, { method, headers: { authorization: `Bearer ${token}`, "content-type": "application/json" }, ...(body !== undefined ? { body: JSON.stringify(body) } : {}) }));
    const text = await r.text();
    let parsed: Record<string, any> | null = null;
    try {
      parsed = text ? (JSON.parse(text) as Record<string, any>) : null;
    } catch {
      parsed = { text };
    }
    return { status: r.status, text, body: parsed };
  };
  return { board, log, policy, settings, person, call };
}

const settingRecords = (log: AuthorizationLog, principalId: string) =>
  log.list({ principalId }).filter((r) => r.action.kind === "POST /settings/:id" || r.action.kind === "DELETE /settings/:id");

describe("GET /settings", () => {
  test("lists every setting and the start-up-only list; needs board.read; a secret shows only whether it is set", async () => {
    const { person, call } = setup({ WISSEL_PR_WATCH: "0" });
    const reader = person("rita", ["board.read"]);
    const nobody = person("nora", []);
    expect((await call(nobody.token, "GET", "/settings")).status).toBe(403);
    const r = await call(reader.token, "GET", "/settings");
    expect(r.status).toBe(200);
    const byKey = Object.fromEntries((r.body!.settings as Array<{ key: string }>).map((s) => [s.key, s]));
    expect(byKey.orchestrator).toMatchObject({ value: false, default: false, source: "default", readOnly: false, group: "running" });
    expect(byKey.prWatch).toMatchObject({ value: false, source: "env", readOnly: true, envText: "0" });
    const startup = r.body!.startupOnly as Array<{ env: string; set: boolean; value?: string; why: string }>;
    expect(startup.map((s) => s.env)).toEqual(STARTUP_ONLY.map((s) => s.env));
    expect(startup.find((s) => s.env === "WISSEL_BIND")).toMatchObject({ set: true, value: "127.0.0.1" });
    expect(startup.find((s) => s.env === "WISSEL_AUTH")).toMatchObject({ set: false });
    expect(startup.find((s) => s.env === "WISSEL_TOKEN")).toMatchObject({ set: true, secret: true });
    expect(r.text).not.toContain("sekret-token");
  });
});

describe("POST /settings/:key", () => {
  test("the first call asks to confirm, saying from, to and when; it changes and records nothing", async () => {
    const { person, call, settings, policy, log } = setup();
    const admin = person("ada", ["board.read", "host.admin"]);
    const r = await call(admin.token, "POST", "/settings/orchestrator", { value: true });
    expect(r.status).toBe(409);
    expect(r.body).toMatchObject({ confirmRequired: true, key: "orchestrator", from: false, to: true, applies: "next-sweep" });
    expect(r.body!.message).toContain("from off to on");
    expect(r.body!.message).toContain("on the next sweep");
    expect(settings.get("orchestrator")).toBe(false);
    expect(policy.current()).toBe("r0");
    expect(settingRecords(log, admin.id).filter((x) => x.outcome === "allowed")).toEqual([]);
  });

  test("the same call with confirm: true applies it: one policy revision and one authorization record", async () => {
    const { person, call, settings, policy, log } = setup();
    const admin = person("ada", ["board.read", "host.admin"]);
    await call(admin.token, "POST", "/settings/maxConcurrentTasks", { value: 3 });
    const r = await call(admin.token, "POST", "/settings/maxConcurrentTasks", { value: 3, confirm: true });
    expect(r.status).toBe(200);
    expect(r.body).toMatchObject({ changed: true, setting: { key: "maxConcurrentTasks", value: 3, source: "settings", updatedBy: admin.id } });
    expect(settings.get("maxConcurrentTasks")).toBe(3);
    expect(policy.history()).toEqual([expect.objectContaining({ revision: "r1", what: "POST /settings/:id", target: "maxConcurrentTasks", principalId: admin.id })]);
    const allowed = settingRecords(log, admin.id).filter((x) => x.outcome === "allowed");
    expect(allowed).toHaveLength(1);
    expect(allowed[0]).toMatchObject({ action: { kind: "POST /settings/:id", target: "maxConcurrentTasks" }, policyRevision: "r0" });
  });

  test("403 without host.admin, recorded as denied; nothing changes", async () => {
    const { person, call, settings, policy, log } = setup();
    const reader = person("rita", ["board.read"]);
    for (const [method, body] of [["POST", { value: true, confirm: true }], ["DELETE", { confirm: true }]] as const) {
      expect((await call(reader.token, method, "/settings/orchestrator", body)).status).toBe(403);
    }
    expect(settings.get("orchestrator")).toBe(false);
    expect(policy.current()).toBe("r0");
    expect(settingRecords(log, reader.id).map((x) => x.outcome)).toEqual(["denied", "denied"]);
  });

  test("a bad value is refused before the confirm step; an env-locked key is refused; an unknown key is 404", async () => {
    const { person, call, policy } = setup({ WISSEL_PR_WATCH: "0" });
    const admin = person("ada", ["board.read", "host.admin"]);
    expect(await call(admin.token, "POST", "/settings/maxConcurrentTasks", { value: 0, confirm: true })).toMatchObject({ status: 400 });
    expect(await call(admin.token, "POST", "/settings/orchestrator", { confirm: true })).toMatchObject({ status: 400 });
    expect(await call(admin.token, "POST", "/settings/prWatch", { value: true, confirm: true })).toMatchObject({ status: 409, body: { error: "set by WISSEL_PR_WATCH at start" } });
    expect(await call(admin.token, "DELETE", "/settings/prWatch", { confirm: true })).toMatchObject({ status: 409, body: { error: "set by WISSEL_PR_WATCH at start" } });
    expect((await call(admin.token, "POST", "/settings/nope", { value: 1, confirm: true })).status).toBe(404);
    expect(policy.current()).toBe("r0");
  });

  test("no start-up-only variable is readable or writable through the key routes", async () => {
    const { person, call, policy } = setup();
    const admin = person("ada", ["board.read", "host.admin"]);
    for (const { env } of STARTUP_ONLY) {
      for (const key of [env, env.replace(/^WISSEL_/, "").toLowerCase()]) {
        const post = await call(admin.token, "POST", `/settings/${key}`, { value: "0.0.0.0", confirm: true });
        expect(post.status).toBe(404);
        expect(post.text).not.toContain("127.0.0.1");
        expect(post.text).not.toContain("sekret-token");
        expect((await call(admin.token, "DELETE", `/settings/${key}`, { confirm: true })).status).toBe(404);
        expect((await call(admin.token, "GET", `/settings/${key}`)).status).toBe(404);
      }
    }
    expect(policy.current()).toBe("r0");
  });
});

describe("DELETE /settings/:key", () => {
  test("asks to confirm, then goes back to the default as one policy revision and one authorization record", async () => {
    const { person, call, settings, policy, log } = setup();
    const admin = person("ada", ["board.read", "host.admin"]);
    await call(admin.token, "POST", "/settings/planHoldMinutes", { value: 30, confirm: true });
    expect(settings.get("planHoldMinutes")).toBe(30);
    const preview = await call(admin.token, "DELETE", "/settings/planHoldMinutes");
    expect(preview).toMatchObject({ status: 409, body: { confirmRequired: true, from: 30, to: 10 } });
    expect(preview.body!.message).toContain("from 30 to 10");
    expect(settings.get("planHoldMinutes")).toBe(30);
    expect(policy.current()).toBe("r1");
    const done = await call(admin.token, "DELETE", "/settings/planHoldMinutes", { confirm: true });
    expect(done).toMatchObject({ status: 200, body: { changed: true, setting: { key: "planHoldMinutes", value: 10, source: "default" } } });
    expect(settings.get("planHoldMinutes")).toBe(10);
    expect(settings.source("planHoldMinutes")).toBe("default");
    expect(policy.history()[0]).toMatchObject({ revision: "r2", what: "DELETE /settings/:id", target: "planHoldMinutes" });
    expect(settingRecords(log, admin.id).filter((x) => x.outcome === "allowed").map((x) => x.action.kind).sort()).toEqual(["DELETE /settings/:id", "POST /settings/:id"]);
  });
});
