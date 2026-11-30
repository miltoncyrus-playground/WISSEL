import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runViaBun } from "../src/executors/claude-cli.ts";
import { SqliteBoard } from "../src/services/board.ts";
import { Registry } from "../src/core/registry.ts";
import { mergeTask } from "../src/services/board-actions.ts";
import { ConflictResume } from "../src/services/conflict-resume.ts";
import { conflictIntegratorCards } from "../src/core/orchestrator.ts";
import type { MergeContext } from "../src/services/worktree.ts";
import type { TaskCard } from "../src/core/types.ts";

// An approved auto-merge card whose merge conflicted waits in review
// while its conflict integrator resolves the worktree. Once that card
// has finished, the sweep merges again; before, it leaves it alone.

const ENV = { GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@x", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@x" };
function git(args: string[], cwd: string): string {
  const r = Bun.spawnSync(["git", ...args], { cwd, env: { ...process.env, ...ENV } });
  if (r.exitCode !== 0) throw new Error(`git ${args.join(" ")}: ${r.stderr.toString()}`);
  return r.stdout.toString().trim();
}
const registry = await Registry.load();

let dir: string, repo: string, wt: string;
let board: SqliteBoard;
let card: TaskCard;
let ctx: MergeContext;
let logs: string[];

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), "wissel-conflict-resume-"));
  repo = join(dir, "repo");
  git(["init", "-q", "-b", "main", repo], dir);
  git(["config", "user.email", "t@x"], repo);
  git(["config", "user.name", "t"], repo);
  writeFileSync(join(repo, "hello.txt"), "base\n");
  git(["add", "--", "hello.txt"], repo);
  git(["commit", "-q", "-m", "base"], repo);
  wt = join(dir, "wt");
  git(["worktree", "add", "-q", "-b", "wissel/t1", wt, "HEAD"], repo);
  writeFileSync(join(wt, "hello.txt"), "hello from the card\n");
  // Main moves on and changes the same line: the card's merge conflicts.
  writeFileSync(join(repo, "hello.txt"), "hello from main\n");
  git(["commit", "-q", "-am", "main moves on"], repo);

  board = new SqliteBoard();
  card = await board.create({ title: "Add a greeting", body: "Greet.", labels: ["code"], repo, routedTo: "implementer" });
  await board.recordResult({ taskId: card.id, agentId: "implementer", ok: true, summary: "done", worktree: { path: wt, branch: "wissel/t1" } });
  await board.move(card.id, "review");
  ctx = { runner: runViaBun };
  logs = [];
  // The approval's auto-merge: it conflicts, and an integrator card is spawned.
  const first = await mergeTask(board, card.id, ctx, registry);
  expect(first.ok).toBe(false);
  expect((await conflictIntegratorCards(board, card)).length).toBe(1);
  expect((await board.get(card.id))!.status).toBe("review");
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

function sweep(): ConflictResume {
  return new ConflictResume({ board, registry, merge: ctx, log: (l) => logs.push(l) });
}

/** The integrator's work: the file resolved in the worktree, its card finished. */
async function integratorFinishes() {
  writeFileSync(join(wt, "hello.txt"), "hello from main and the card\n");
  const [integrator] = await conflictIntegratorCards(board, card);
  await board.move(integrator!.id, "review");
}

describe("conflict resume", () => {
  test("waits while the conflict integrator hasn't finished", async () => {
    expect(await sweep().tick()).toEqual([]);
    expect((await board.get(card.id))!.status).toBe("review");
  });

  test("merges once the integrator has finished, and the card is done", async () => {
    await integratorFinishes();
    const out = await sweep().tick();
    expect(out.map((o) => o.outcome)).toEqual(["merged"]);
    expect((await board.get(card.id))!.status).toBe("done");
    expect(readFileSync(join(repo, "hello.txt"), "utf8")).toBe("hello from main and the card\n");
    expect(logs.join("\n")).toContain("merged after its conflict integrator finished");
  });

  test("tries one conflict once: a merge that still fails is not retried for the same HEAD", async () => {
    // The integrator says it finished, but markers are still in the file.
    writeFileSync(join(wt, "hello.txt"), "<<<<<<< HEAD\nhello from the card\n=======\nhello from main\n>>>>>>> main\n");
    const [integrator] = await conflictIntegratorCards(board, card);
    await board.move(integrator!.id, "review");
    const s = sweep();
    const out = await s.tick();
    expect(out.map((o) => o.outcome)).toEqual(["failed"]);
    expect(out[0]!.message).toContain("conflict markers");
    expect(await s.tick()).toEqual([]);
    expect((await board.get(card.id))!.status).toBe("review");
  });

  test("leaves a card alone whose agent may not auto-merge", async () => {
    await integratorFinishes();
    const db = board.db;
    db.run("UPDATE tasks SET routedTo = 'reviewer' WHERE id = ?", [card.id]);
    expect((await board.get(card.id))!.routedTo).toBe("reviewer");
    expect(await sweep().tick()).toEqual([]);
    expect((await board.get(card.id))!.status).toBe("review");
  });

  test("leaves a card with a PR to merge-forward", async () => {
    await integratorFinishes();
    await board.setPullRequest(card.id, { number: 9, url: "https://github.com/o/r/pull/9", head: "abc" });
    expect(await sweep().tick()).toEqual([]);
    expect((await board.get(card.id))!.status).toBe("review");
  });
});
