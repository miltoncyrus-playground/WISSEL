import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runViaBun, type CommandRunner } from "../src/executors/claude-cli.ts";
import { SqliteBoard } from "../src/services/board.ts";
import { Registry } from "../src/core/registry.ts";
import { ConflictClose, conflictSourceId } from "../src/services/conflict-close.ts";
import { ConflictResume } from "../src/services/conflict-resume.ts";
import { PrWatcher } from "../src/services/pr-watcher.ts";
import { needsYouFor } from "../src/services/needs-you.ts";
import type { PrWatch, TaskCard } from "../src/core/types.ts";

// The conflict card closes itself once its work has landed
// (docs/SDD-first-users.md §3.5, item 1).

const ENV = { GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@x", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@x" };
function git(args: string[], cwd: string): string {
  const r = Bun.spawnSync(["git", ...args], { cwd, env: { ...process.env, ...ENV } });
  if (r.exitCode !== 0) throw new Error(`git ${args.join(" ")}: ${r.stderr.toString()}`);
  return r.stdout.toString().trim();
}

const merged: PrWatch = {
  lifecycle: "merged",
  checks: { state: "passing", headSha: "a".repeat(40), failing: [] },
  mergeable: "unknown",
  armed: false,
  draft: false,
  base: "main",
  armBlockedBy: "the PR is merged",
  observedAt: "2026-12-05T10:00:00.000Z",
};

let dir: string, repo: string, wt: string;
let board: SqliteBoard;
let source: TaskCard;
let conflict: TaskCard;
let logs: string[];

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), "wissel-conflict-close-"));
  repo = join(dir, "repo");
  git(["init", "-q", "-b", "main", repo], dir);
  writeFileSync(join(repo, "a.txt"), "a\n");
  git(["add", "--", "a.txt"], repo);
  git(["commit", "-q", "-m", "base"], repo);
  const base = git(["rev-parse", "HEAD"], repo);
  // The conflict card's own worktree, as its write-tier run made it. Its
  // work went into the source card's worktree, so this one is empty.
  wt = join(dir, "wt-conflict");
  git(["worktree", "add", "-q", "-b", "wissel/conflict", wt, "HEAD"], repo);

  board = new SqliteBoard();
  source = await board.create({ title: "Add a greeting", body: "Greet.", labels: ["code"], repo });
  conflict = await board.create({ title: `Resolve merge conflict: ${source.id}`, body: "Resolve it.", labels: ["conflict"], repo });
  await board.recordResult({ taskId: conflict.id, agentId: "integrator", ok: true, summary: "resolved", worktree: { path: wt, branch: "wissel/conflict", base } });
  await board.move(conflict.id, "review");
  logs = [];
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

function closer(): ConflictClose {
  return new ConflictClose({ board, runner: runViaBun, log: (l) => logs.push(l) });
}

/** The source card done, delivered as PR #89, and that PR merged. */
async function landWithPr(card: TaskCard) {
  await board.move(card.id, "done");
  await board.setPullRequest(card.id, { number: 89, url: "https://github.com/o/r/pull/89", head: "a".repeat(40), watch: merged });
}

describe("conflict close", () => {
  test("reads the source card id off a conflict card's title", () => {
    expect(conflictSourceId(conflict)).toBe(source.id);
    expect(conflictSourceId({ ...conflict, labels: [] })).toBeUndefined();
    expect(conflictSourceId(source)).toBeUndefined();
  });

  test("the source card landed: closes to done, removes its empty worktree, logs why", async () => {
    await landWithPr(source);
    const out = await closer().tick();
    expect(out).toEqual([{ taskId: conflict.id, outcome: "closed", reason: "its resolution landed with PR #89" }]);
    expect((await board.get(conflict.id))!.status).toBe("done");
    expect(existsSync(wt)).toBe(false);
    expect(git(["branch", "--list", "wissel/conflict"], repo)).toBe("");
    expect(logs.join("\n")).toContain("closed to done: its resolution landed with PR #89");
  });

  test("its replacement landed: a superseded source counts through the card that replaced it", async () => {
    const replacement = await board.create({ title: "Add a greeting (round 2)", body: "Greet.", labels: ["code"], repo });
    await board.setSupersededBy(source.id, replacement.id);
    await board.move(replacement.id, "done"); // landed locally, no PR
    const out = await closer().tick();
    expect(out.map((o) => o.outcome)).toEqual(["closed"]);
    expect(out[0]!.reason).toContain(`replaced by ${replacement.id.slice(0, 8)}`);
    expect((await board.get(conflict.id))!.status).toBe("done");
    expect(existsSync(wt)).toBe(false);
  });

  test("the card has commits of its own: left in review with a Needs-you line", async () => {
    writeFileSync(join(wt, "b.txt"), "b\n");
    git(["add", "--", "b.txt"], wt);
    git(["commit", "-q", "-m", "own work"], wt);
    await landWithPr(source);
    const c = closer();
    const out = await c.tick();
    expect(out.map((o) => o.outcome)).toEqual(["left"]);
    expect((await board.get(conflict.id))!.status).toBe("review");
    expect(existsSync(wt)).toBe(true);
    // Once in the log, not on every look.
    await c.tick();
    expect(logs.filter((l) => l.includes("left in review")).length).toBe(1);

    const ny = await needsYouFor(board, await board.list(), { raised: (id) => c.raised.get(id) });
    expect(ny.get(conflict.id)).toMatchObject({ kind: "conflict-landed", lane: "human", value: "conflict-landed:own-work" });
    expect(ny.get(conflict.id)!.why).toContain("its resolution landed with PR #89");

    // Discarded by hand: the line clears.
    await board.move(conflict.id, "failed");
    await c.tick();
    expect(c.raised.get(conflict.id)).toBeUndefined();
  });

  test("the source isn't landed yet: nothing happens", async () => {
    await board.move(source.id, "review");
    expect(await closer().tick()).toEqual([]);
    // Done but its PR still open: not landed either.
    await board.move(source.id, "done");
    await board.setPullRequest(source.id, { number: 89, url: "https://github.com/o/r/pull/89", head: "a".repeat(40), watch: { ...merged, lifecycle: "landed" } });
    expect(await closer().tick()).toEqual([]);
    expect((await board.get(conflict.id))!.status).toBe("review");
    expect(existsSync(wt)).toBe(true);
  });

  test("ConflictResume.tick closes it too", async () => {
    await landWithPr(source);
    const registry = await Registry.load();
    await new ConflictResume({ board, registry, merge: { runner: runViaBun }, log: (l) => logs.push(l) }).tick();
    expect((await board.get(conflict.id))!.status).toBe("done");
  });

  test("the PR watcher's tick closes it too", async () => {
    await landWithPr(source);
    const c = closer();
    const quiet: CommandRunner = async () => ({ stdout: "", stderr: "", exitCode: 1 });
    const watcher = new PrWatcher({ cards: () => board.list(), setPullRequest: (id, pr) => board.setPullRequest(id, pr), runner: quiet, mainBranchFor: async () => "main", log: () => {}, closeConflicts: () => c.tick() });
    await watcher.tick();
    expect((await board.get(conflict.id))!.status).toBe("done");
  });
});
