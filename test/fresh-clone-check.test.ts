import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { boardEnv, exitedCleanly, installCommand, judgeSetupChecks, readTierCard, STUCK_STATES } from "../scripts/fresh-clone-check.ts";

// `bun run fresh-clone:check` (docs/SDD-first-users.md §3.1). The end-to-end
// run is the CI job itself; these cover its decisions.

const root = join(import.meta.dir, "..");

test("installs with bun run setup until the installer exists, then with install.sh --no-service", () => {
  expect(installCommand(false)).toEqual(["bun", "run", "setup"]);
  expect(installCommand(true)).toEqual(["sh", "scripts/install.sh", "--no-service"]);
});

test("the board env: temp HOME, stand-in first on PATH, orchestrator on, no ambient WISSEL_* or keys", () => {
  const env = boardEnv(
    {
      PATH: "/usr/bin:/bin",
      HOME: "/home/real",
      LANG: "C.UTF-8",
      WISSEL_AUTH: "tokens",
      WISSEL_DB_PATH: "/home/real/.wissel/board.sqlite",
      ANTHROPIC_API_KEY: "sk-real",
      ANTHROPIC_API_KEY_WORK: "sk-work",
      ANTHROPIC_AUTH_TOKEN: "tok",
      CLAUDE_CONFIG_DIR: "/home/real/.claude",
      UNSET: undefined,
    },
    { home: "/tmp/h", port: 4321, standInBin: "/tmp/clone/e2e/fixtures/bin" },
  );
  expect(env.HOME).toBe("/tmp/h");
  expect(env.PATH).toBe("/tmp/clone/e2e/fixtures/bin:/usr/bin:/bin");
  expect(env.LANG).toBe("C.UTF-8");
  expect(env.WISSEL_PORT).toBe("4321");
  expect(env.WISSEL_ORCHESTRATOR).toBe("1");
  expect(env.WISSEL_PR_WATCH).toBe("0");
  expect(env.WISSEL_EXECUTE_WRITE_TIER).toBe("0");
  for (const gone of ["WISSEL_AUTH", "WISSEL_DB_PATH", "ANTHROPIC_API_KEY", "ANTHROPIC_API_KEY_WORK", "ANTHROPIC_AUTH_TOKEN", "CLAUDE_CONFIG_DIR", "UNSET"]) {
    expect(env[gone]).toBeUndefined();
  }
});

test("the board env with no PATH is just the stand-in", () => {
  expect(boardEnv({}, { home: "/h", port: 1, standInBin: "/bin-standin" }).PATH).toBe("/bin-standin");
});

test("setup checks: all ok passes; any Missing fails", () => {
  expect(judgeSetupChecks([{ id: "bun", state: "ok" }, { id: "gh", state: "warning", fix: ["gh auth login"] }])).toEqual([]);
  expect(judgeSetupChecks([{ id: "git", state: "missing", detail: "git not found" }])).toEqual(["git is Missing: git not found"]);
});

test("setup checks: the sandbox may be a Warning only with a fix, never Missing", () => {
  expect(judgeSetupChecks([{ id: "sandbox", state: "warning", fix: ["sudo apt install bubblewrap"] }])).toEqual([]);
  expect(judgeSetupChecks([{ id: "sandbox", state: "warning" }])).toEqual(["sandbox is a Warning with no fix"]);
  expect(judgeSetupChecks([{ id: "sandbox", state: "warning", fix: [] }])).toEqual(["sandbox is a Warning with no fix"]);
  expect(judgeSetupChecks([{ id: "sandbox", state: "missing", detail: "no bwrap" }])).toEqual(["sandbox is Missing: no bwrap"]);
});

test("setup checks: a body that is not a list fails", () => {
  expect(judgeSetupChecks({ error: "nope" })).toEqual(["GET /setup/checks did not return a list"]);
});

test("a clean exit is 0 or 143 (SIGTERM handled), never killed by a signal", () => {
  expect(exitedCleanly(143, null)).toBe(true);
  expect(exitedCleanly(0, null)).toBe(true);
  expect(exitedCleanly(1, null)).toBe(false);
  expect(exitedCleanly(null, "SIGTERM")).toBe(false);
  expect(exitedCleanly(null, "SIGKILL")).toBe(false);
});

test("the card routes to the readonly triager by its labels", () => {
  const manifest = readFileSync(join(root, "agents", "manifest.yaml"), "utf8");
  const triager = manifest.slice(manifest.indexOf("- id: triager"), manifest.indexOf("- id: planner"));
  expect(triager).toContain("tier: readonly");
  expect(triager).toContain("tags: [intake, unstructured]");
  const card = readTierCard("/tmp/repo");
  expect(card.labels).toEqual(["intake", "unstructured"]);
  expect(card.repo).toBe("/tmp/repo");
  expect(STUCK_STATES.has("done")).toBe(false);
  expect(STUCK_STATES.has("failed")).toBe(true);
});

test("package.json: setup installs three folders then builds both front ends; fresh-clone:check runs the script", () => {
  const scripts = JSON.parse(readFileSync(join(root, "package.json"), "utf8")).scripts as Record<string, string>;
  expect(scripts.setup).toBe(
    "bun install && (cd app && bun install) && (cd pipeline-editor && bun install) && bun run build:editor && bun run build:app",
  );
  expect(scripts["fresh-clone:check"]).toBe("bun run scripts/fresh-clone-check.ts");
});

test("ci.yml: fresh-clone runs on ubuntu and macos, continue-on-error on macOS only, no cache", () => {
  const ci = readFileSync(join(root, ".github", "workflows", "ci.yml"), "utf8");
  const job = ci.slice(ci.indexOf("  fresh-clone:"));
  expect(job).toContain("os: [ubuntu-latest, macos-latest]");
  expect(job).toContain("continue-on-error: ${{ matrix.os == 'macos-latest' }}");
  expect(job).toContain("no-cache: true");
  expect(job).toContain("run: bun run fresh-clone:check");
  expect(job).not.toContain("bun install");
});
