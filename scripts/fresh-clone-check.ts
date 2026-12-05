/**
 * `bun run fresh-clone:check`: the fresh-clone check
 * (docs/SDD-first-users.md §3.1). Run by the `fresh-clone` CI job on
 * Linux and macOS; it also runs on a developer machine without touching
 * the real home folder.
 *
 * 1. Clones this checkout's commit into a temp folder, with HOME set to a
 *    new empty temp folder.
 * 2. Installs (see `installCommand`: `bun run setup` until the installer
 *    lands, then `sh scripts/install.sh --no-service`).
 * 3. Puts the hermetic e2e stand-in `claude` (e2e/fixtures/bin/claude)
 *    first on PATH, and makes a `.claude` profile, which the stand-in
 *    reports as signed in.
 * 4. Starts the board on a free port with WISSEL_ORCHESTRATOR=1 and waits
 *    for /health.
 * 5. Checks GET /setup/checks when the route exists: no line Missing; the
 *    sandbox may be a Warning, with a fix.
 * 6. Creates a read-tier card on a throwaway git repo and waits up to 3
 *    minutes for it to finish.
 * 7. Stops the board and checks that it exited cleanly.
 *
 * It prints the board log on failure. Only Bun and node built-ins are
 * imported: the CI job runs this file before anything is installed.
 */
import { spawn as nodeSpawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, openSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

/** The installer F3 adds (docs/SDD-first-users.md §3.3). */
export const INSTALLER_PATH = "scripts/install.sh";

/**
 * The seam for F3: once `scripts/install.sh` exists in the clone, the
 * check runs it with `--no-service`, as a new user would. Until then it
 * runs `bun run setup`, the installer's step 2.
 */
export function installCommand(hasInstaller: boolean): string[] {
  return hasInstaller ? ["sh", INSTALLER_PATH, "--no-service"] : ["bun", "run", "setup"];
}

/**
 * The board's environment: the caller's, minus every ambient WISSEL_*
 * setting and Anthropic key (so the run is the same on every machine
 * and never spends), with the temp HOME, the stand-in first on PATH, the
 * port and the orchestrator on. The background loops that would call
 * `gh`, a real model or a TTS server are pinned off, as in the hermetic
 * e2e (playwright.config.ts).
 */
export function boardEnv(
  base: Record<string, string | undefined>,
  opts: { home: string; port: number; standInBin: string },
): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(base)) {
    if (value === undefined) continue;
    if (key.startsWith("WISSEL_")) continue;
    if (key.startsWith("ANTHROPIC_API_KEY") || key === "ANTHROPIC_AUTH_TOKEN") continue;
    if (key === "CLAUDE_CONFIG_DIR") continue;
    env[key] = value;
  }
  return {
    ...env,
    HOME: opts.home,
    PATH: base.PATH ? `${opts.standInBin}:${base.PATH}` : opts.standInBin,
    WISSEL_PORT: String(opts.port),
    WISSEL_ORCHESTRATOR: "1",
    WISSEL_PR_WATCH: "0",
    WISSEL_CHANNEL_INTERVAL_MS: "0",
    WISSEL_OWNER_COMMENTS: "0",
    WISSEL_EXECUTE_WRITE_TIER: "0",
    WISSEL_MEMORY_CURATION: "0",
    WISSEL_AUTO_ARCHIVE: "0",
    WISSEL_MODEL_REFRESH: "0",
    WISSEL_MERGE_HEALTH: "0",
    // Port 9 (discard) refuses connections: an audio step fails fast.
    WISSEL_TTS_URL: "http://127.0.0.1:9",
  };
}

/** One line of GET /setup/checks (docs/SDD-first-users.md §3.2). */
export type SetupCheckLine = {
  id: string;
  label?: string;
  state: "ok" | "warning" | "missing";
  detail?: string;
  fix?: string[];
};

/**
 * What GET /setup/checks must say on a fresh clone: no line Missing. The
 * sandbox may be a Warning on a runner that can't set it up, but then it
 * must carry a fix. Returns the problems; empty means it passes.
 */
export function judgeSetupChecks(lines: unknown): string[] {
  if (!Array.isArray(lines)) return ["GET /setup/checks did not return a list"];
  const problems: string[] = [];
  for (const raw of lines as SetupCheckLine[]) {
    const id = raw?.id ?? "(no id)";
    if (raw?.state === "missing") {
      problems.push(`${id} is Missing: ${raw.detail ?? ""}`.trim());
    } else if (id === "sandbox" && raw.state === "warning" && !(Array.isArray(raw.fix) && raw.fix.length > 0)) {
      problems.push("sandbox is a Warning with no fix");
    }
  }
  return problems;
}

/** The server exits 128+15 after SIGTERM once its agents are stopped
 *  (src/executors/child-processes.ts). 0 is clean too. Anything else, or
 *  a process the signal itself killed, is not. */
export function exitedCleanly(exitCode: number | null, signalCode: string | null): boolean {
  if (signalCode !== null) return false;
  return exitCode === 0 || exitCode === 143;
}

/** Card states that mean it will not finish by itself. */
export const STUCK_STATES = new Set(["failed", "no-match", "escalated", "review", "pending-review"]);

/** The read-tier card: the labels route it to the triager
 *  (agents/manifest.yaml), a readonly agent that runs `claude -p`. */
export function readTierCard(repo: string) {
  return {
    title: "Fresh-clone check: triage this note",
    body: "A note from the fresh-clone check. Turn it into a task card.",
    labels: ["intake", "unstructured"],
    repo,
  };
}

const HEALTH_TIMEOUT_MS = 120_000;
const CARD_TIMEOUT_MS = 180_000;
const STOP_TIMEOUT_MS = 30_000;

class CheckFailed extends Error {}

function log(line: string): void {
  console.log(`fresh-clone: ${line}`);
}

async function run(cmd: string[], opts: { cwd?: string; env?: Record<string, string> } = {}): Promise<void> {
  log(`$ ${cmd.join(" ")}${opts.cwd ? `  (in ${opts.cwd})` : ""}`);
  const proc = Bun.spawn(cmd, { cwd: opts.cwd, env: opts.env, stdout: "inherit", stderr: "inherit", stdin: "ignore" });
  const code = await proc.exited;
  if (code !== 0) throw new CheckFailed(`${cmd.join(" ")} exited ${code}`);
}

async function output(cmd: string[], cwd?: string): Promise<string> {
  const proc = Bun.spawn(cmd, { cwd, stdout: "pipe", stderr: "pipe", stdin: "ignore" });
  const [out, err, code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
  if (code !== 0) throw new CheckFailed(`${cmd.join(" ")} exited ${code}: ${err.trim()}`);
  return out.trim();
}

/** A port nothing is listening on right now. */
function freePort(): number {
  const server = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: () => new Response("") });
  const port = server.port;
  server.stop(true);
  if (port === undefined) throw new CheckFailed("could not find a free port");
  return port;
}

async function waitFor<T>(what: string, timeoutMs: number, poll: () => Promise<T | undefined>, alive: () => boolean): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (!alive()) throw new CheckFailed(`the board exited while waiting for ${what}`);
    // A refused connection while the board starts is "not yet"; a
    // CheckFailed from the poll itself ends the wait.
    const value = await poll().catch((e) => {
      if (e instanceof CheckFailed) throw e;
      return undefined;
    });
    if (value !== undefined) return value;
    await Bun.sleep(1000);
  }
  throw new CheckFailed(`timed out after ${Math.round(timeoutMs / 1000)}s waiting for ${what}`);
}

/** Git with an identity on the command line, so the temp HOME needs no
 *  ~/.gitconfig. */
const git = (...args: string[]) => ["git", "-c", "user.name=wissel-fresh-clone", "-c", "user.email=fresh-clone@example.invalid", ...args];

async function main(): Promise<number> {
  const source = resolve(import.meta.dir, "..");
  const commit = process.argv[2] ?? (await output(["git", "rev-parse", "HEAD"], source));
  // realpath: macOS's TMPDIR is a symlink into /private.
  const work = realpathSync(mkdtempSync(join(tmpdir(), "wissel-fresh-clone-")));
  const home = join(work, "home");
  const clone = join(work, "wissel");
  const repo = join(work, "throwaway-repo");
  const boardLog = join(work, "board.log");
  mkdirSync(home);
  log(`commit ${commit}, working in ${work}`);

  let board: ReturnType<typeof nodeSpawn> | undefined;
  let boardExit: { code: number | null; signal: string | null } | undefined;
  try {
    // 1. Clone the commit.
    await run(["git", "clone", "--quiet", "--no-checkout", source, clone]);
    await run(["git", "-C", clone, "checkout", "--quiet", "--detach", commit]);

    // 2. Install, with HOME empty.
    const installEnv: Record<string, string> = {};
    for (const [k, v] of Object.entries(process.env)) if (v !== undefined) installEnv[k] = v;
    installEnv.HOME = home;
    await run(installCommand(existsSync(join(clone, INSTALLER_PATH))), { cwd: clone, env: installEnv });

    // 3. The stand-in `claude` and a profile it reports as signed in.
    const standInBin = join(clone, "e2e", "fixtures", "bin");
    if (!existsSync(join(standInBin, "claude"))) throw new CheckFailed(`no stand-in claude at ${standInBin}`);
    mkdirSync(join(home, ".claude"));

    // The throwaway repo the card runs on.
    mkdirSync(repo);
    await run(git("init", "--quiet", repo));
    writeFileSync(join(repo, "README.md"), "# Throwaway repo for the fresh-clone check\n");
    await run(git("-C", repo, "add", "README.md"));
    await run(git("-C", repo, "commit", "--quiet", "-m", "Initial commit"));

    // 4. Start the board and wait for /health.
    const port = freePort();
    const base = `http://127.0.0.1:${port}`;
    const fd = openSync(boardLog, "a");
    log(`starting the board on ${base} (log: ${boardLog})`);
    board = nodeSpawn("bun", ["run", "src/api/server.ts"], {
      cwd: clone,
      env: boardEnv(process.env, { home, port, standInBin }),
      stdio: ["ignore", fd, fd],
    });
    const exited = new Promise<void>((done) => {
      board!.on("exit", (code, signal) => {
        boardExit = { code, signal };
        done();
      });
    });
    const alive = () => boardExit === undefined;
    await waitFor("/health", HEALTH_TIMEOUT_MS, async () => ((await fetch(`${base}/health`)).ok ? true : undefined), alive);
    log("/health answered");

    // 5. Setup checks, once the route exists (F2).
    const checks = await fetch(`${base}/setup/checks`);
    if (checks.status === 404) {
      log("GET /setup/checks is not there yet; skipped");
    } else {
      if (!checks.ok) throw new CheckFailed(`GET /setup/checks answered ${checks.status}`);
      const lines = await checks.json();
      const problems = judgeSetupChecks(lines);
      if (problems.length) throw new CheckFailed(`setup checks:\n  ${problems.join("\n  ")}`);
      log(`setup checks: ${(lines as SetupCheckLine[]).map((l) => `${l.id}=${l.state}`).join(", ")}`);
    }

    // 6. A read-tier card on the throwaway repo, finished within 3 minutes.
    const created = await fetch(`${base}/tasks`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(readTierCard(repo)),
    });
    if (created.status !== 201) throw new CheckFailed(`POST /tasks answered ${created.status}: ${await created.text()}`);
    const card = (await created.json()) as { id: string };
    log(`created card ${card.id}`);
    let last = "";
    await waitFor(`card ${card.id} to finish`, CARD_TIMEOUT_MS, async () => {
      const task = (await (await fetch(`${base}/tasks/${card.id}`)).json()) as { status: string };
      if (task.status !== last) log(`card ${card.id}: ${(last = task.status)}`);
      if (task.status === "done") return true;
      if (STUCK_STATES.has(task.status)) throw new CheckFailed(`card ${card.id} ended in ${task.status}: ${JSON.stringify(task)}`);
      return undefined;
    }, alive);

    // 7. Stop the board; it must exit cleanly.
    log("stopping the board");
    board.kill("SIGTERM");
    const stopped = await Promise.race([exited.then(() => true), Bun.sleep(STOP_TIMEOUT_MS).then(() => false)]);
    if (!stopped) throw new CheckFailed(`the board did not exit within ${STOP_TIMEOUT_MS / 1000}s of SIGTERM`);
    if (!exitedCleanly(boardExit!.code, boardExit!.signal)) {
      throw new CheckFailed(`the board exited with code ${boardExit!.code}, signal ${boardExit!.signal}`);
    }
    log(`the board exited cleanly (code ${boardExit!.code})`);
    log("PASS");
    rmSync(work, { recursive: true, force: true });
    return 0;
  } catch (e) {
    console.error(`fresh-clone: FAIL: ${(e as Error).message}`);
    if (existsSync(boardLog)) {
      console.error("----- board log -----");
      console.error(readFileSync(boardLog, "utf8"));
      console.error("----- end of board log -----");
    }
    if (board && boardExit === undefined) board.kill("SIGKILL");
    console.error(`fresh-clone: left ${work} for inspection`);
    return 1;
  }
}

if (import.meta.main) process.exit(await main());
