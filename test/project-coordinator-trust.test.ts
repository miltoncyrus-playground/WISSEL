import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Harness, Project } from "../src/core/types.ts";
import { SqliteBoard } from "../src/services/board.ts";
import { CoordinatorSessionHost, CoordinatorSessionStore, trustSetupOf, type CoordinatorSessionDeps } from "../src/services/coordinator-session.ts";
import { DecisionStore } from "../src/services/decisions.ts";
import { OwnerTaskStore } from "../src/services/owner-tasks.ts";
import { WorkstreamStore } from "../src/services/workstreams.ts";

// docs/SDD-project-coordinator.md §4.6, card P6: first-run trust. The
// spike found no supported way to trust a folder for an interactive claude
// without its prompt, so the trust check's outcome drives the path: a
// trusted folder starts on its own; an untrusted one gets the one-time
// setup card (its exact command), and Check again starts it once trusted.
// Driven on the stream host by the stand-in claude; no model is called, no
// tmux is started, and Claude Code's config is only ever a file in a temp
// dir, read and never written.

const STAND_IN = join(import.meta.dir, "fixtures", "claude-stream", "claude");

const cleanups: (() => unknown)[] = [];
afterEach(async () => {
  for (const c of cleanups.splice(0).reverse()) await c();
});

async function waitFor(cond: () => boolean, ms = 5000, what = "condition"): Promise<void> {
  const end = Date.now() + ms;
  while (!cond()) {
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await Bun.sleep(10);
  }
}

function setup(deps: Partial<CoordinatorSessionDeps> = {}) {
  const dir = mkdtempSync(join(tmpdir(), "wissel-first-run-trust-"));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  const logPath = join(dir, "claude.log");
  writeFileSync(join(dir, "script.json"), "{}");
  const board = new SqliteBoard();
  const workstreams = new WorkstreamStore(board.db);
  const ownerTasks = new OwnerTaskStore(board.db, board);
  const world = { trusted: false };
  const cfg = join(dir, "cfg");
  const host = new CoordinatorSessionHost({
    store: new CoordinatorSessionStore(board.db),
    workstreams,
    projects: async () => [{ id: "p1", name: "WISSEL", path: "/repo/wissel", source: "local", createdAt: "2026-11-01T00:00:00.000Z" } as Project],
    board,
    ownerTasks,
    decisions: new DecisionStore(board.db),
    harnesses: { all: () => [{ id: "h1", tool: "claude-cli", label: "Main", enabled: true, env: { CLAUDE_CONFIG_DIR: cfg } }] as Harness[] },
    homeDir: dir,
    command: [process.execPath, STAND_IN],
    extraEnv: { FAKE_CLAUDE_LOG: logPath, FAKE_CLAUDE_SCRIPT: join(dir, "script.json") },
    isTrusted: async () => world.trusted,
    instructions: async () => "STANDING INSTRUCTIONS",
    signIn: () => true,
    tickMs: 0,
    log: () => {},
    ...deps,
  });
  cleanups.push(() => host.dispose());
  // A project's coordinator, wanted, on the stream host so the stand-in
  // runs without tmux.
  const home = workstreams.ensureProjectHome({ id: "p1", name: "WISSEL" }).workstream;
  workstreams.update(home.id, { coordinator: { mode: "session", host: "stream" } });
  workstreams.setWanted(home.id, true);
  const spawns = () => (existsSync(logPath) ? readFileSync(logPath, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l) as { event: string }) : []).filter((e) => e.event === "spawn");
  const folder = join(dir, ".wissel", "coordinator", home.id);
  return { dir, cfg, folder, workstreams, ownerTasks, host, world, home, spawns };
}

describe("the setup command", () => {
  test("the exact folder, on the harness's account; quoted only when it must be", () => {
    expect(trustSetupOf("/home/me/.wissel/coordinator/ab-12", { env: {} })).toEqual({ folder: "/home/me/.wissel/coordinator/ab-12", command: "cd /home/me/.wissel/coordinator/ab-12 && claude" });
    expect(trustSetupOf("/home/me/.wissel/coordinator/ab", { env: { CLAUDE_CONFIG_DIR: "/home/me/.claude-work" } }).command).toBe("cd /home/me/.wissel/coordinator/ab && CLAUDE_CONFIG_DIR=/home/me/.claude-work claude");
    expect(trustSetupOf("/home/my user/it's", {}).command).toBe(`cd '/home/my user/it'\\''s' && claude`);
  });
});

describe("the trust check drives the path", () => {
  test("trusted: the session starts on its own, with no setup card and no owner task", async () => {
    const t = setup();
    t.world.trusted = true;
    expect(await t.host.keepUp(t.home.id)).toEqual({ ok: true });
    await waitFor(() => t.host.row(t.home.id).state === "live", 5000, "live");
    expect(t.spawns()).toHaveLength(1);
    expect(t.host.keepAliveOf(t.home.id).skipped).toBeUndefined();
    expect(t.ownerTasks.list("open")).toEqual([]);
  });

  test("untrusted: the setup card's exact command, no owner task, nothing spawned; once trusted, Check again starts it and the card goes", async () => {
    const t = setup();
    const r = await t.host.keepUp(t.home.id);
    expect(r).toMatchObject({ ok: false, error: expect.stringContaining("doesn't trust") });
    const skipped = t.host.keepAliveOf(t.home.id).skipped;
    expect(skipped).toEqual({
      reason: "untrusted",
      text: `claude doesn't trust the coordinator workspace ${t.folder} on the h1 account`,
      trust: { folder: t.folder, command: `cd ${t.folder} && CLAUDE_CONFIG_DIR=${t.cfg} claude` },
    });
    // The folder exists, so the command works as given.
    expect(existsSync(t.folder)).toBe(true);
    // The pane's card replaces the owner task for a project's coordinator.
    expect(t.ownerTasks.list("open")).toEqual([]);
    // The tick keeps the card, and starts nothing.
    await t.host.tick();
    expect(t.host.keepAliveOf(t.home.id).skipped?.trust?.command).toBe(skipped!.trust!.command);
    expect(t.spawns()).toHaveLength(0);

    // The owner ran the command; Check again opens it again.
    t.world.trusted = true;
    expect(await t.host.keepUp(t.home.id)).toEqual({ ok: true });
    await waitFor(() => t.host.row(t.home.id).state === "live", 5000, "live");
    expect(t.host.keepAliveOf(t.home.id).skipped).toBeUndefined();
    expect(t.spawns()).toHaveLength(1);
  });

  test("a workstream that isn't a project's still gets its owner task, as before", async () => {
    const t = setup();
    const made = t.workstreams.create({ name: "Cross-repo", projects: [], coordinator: { mode: "session", host: "stream" } });
    if (!made.ok) throw new Error(made.error);
    t.workstreams.setWanted(made.workstream.id, true);
    await t.host.keepUp(made.workstream.id);
    const task = t.ownerTasks.list("open").find((x) => x.title === "Trust the coordinator workspace for Cross-repo");
    expect(task?.steps[0]).toBe(`Run: cd ${join(t.dir, ".wissel", "coordinator", made.workstream.id)} && CLAUDE_CONFIG_DIR=${t.cfg} claude, accept the trust dialog, then /exit`);
  });

  test("the default check only reads the account's .claude.json, in a temp config dir, and never writes it", async () => {
    const t = setup({ isTrusted: undefined });
    mkdirSync(t.cfg, { recursive: true });
    const file = join(t.cfg, ".claude.json");
    const untrusted = JSON.stringify({ projects: { "/elsewhere": { hasTrustDialogAccepted: true } } });
    writeFileSync(file, untrusted);
    await t.host.keepUp(t.home.id);
    expect(t.host.keepAliveOf(t.home.id).skipped?.reason).toBe("untrusted");
    expect(readFileSync(file, "utf8")).toBe(untrusted);

    // As accepting claude's prompt would record it.
    const trusted = JSON.stringify({ projects: { [t.folder]: { hasTrustDialogAccepted: true } } });
    writeFileSync(file, trusted);
    expect(await t.host.keepUp(t.home.id)).toEqual({ ok: true });
    await waitFor(() => t.host.row(t.home.id).state === "live", 5000, "live");
    expect(readFileSync(file, "utf8")).toBe(trusted);
  });
});
