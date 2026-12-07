// Setup checks (docs/SDD-first-users.md §3.2): what this machine has and
// lacks for Wissel to run, as one list. `bun run doctor`
// (scripts/doctor.ts), GET /setup/checks (Setup > Checks on the board)
// and the start-up log all read it.
//
// Each line is OK, Warning or Missing, says what was found, and gives
// the commands that fix it for this OS. Missing means Wissel can't do
// its job (no card can run, or the board is open to anyone); Warning
// means one part of it can't (PR delivery, the sandbox, the coordinator's
// tmux host, restarts).
//
// Every probe is injectable, as in SandboxProbes, so tests run the
// Linux and macOS paths on any host without touching the real one.
import { readdir, readFile, stat } from "node:fs/promises";
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { openBindTask } from "./open-bind-task.ts";
import type { OwnerTask, OwnerTaskStore } from "./owner-tasks.ts";
import { detectSupervisor } from "./restart-when-idle.ts";
import { resolveBind } from "../core/bind.ts";
import { HarnessPool } from "../core/harness-pool.ts";
import { Registry } from "../core/registry.ts";
import { probeSandbox, realProbes, type SandboxProblemCode, type SandboxStatus } from "../executors/sandbox.ts";

export type SetupCheckState = "ok" | "warning" | "missing";

export type SetupCheck = {
  id: string;
  label: string;
  state: SetupCheckState;
  /** What was found. */
  detail: string;
  /** Commands or steps that fix it, for this OS. */
  fix?: string[];
  /** What it's for: "every card", "PR delivery", ... */
  needs?: string;
};

/** The checks, in the order every view lists them. */
export const SETUP_CHECK_IDS = ["bun", "git", "claude-cli", "claude-account", "manifest-harnesses", "gh", "sandbox", "tmux", "front-end", "supervisor", "exposure"] as const;

/** Missing checks that stop every card: each raises the one owner task. */
export const BLOCKING_CHECKS = ["claude-account", "manifest-harnesses"];

/** Git's worktree features Wissel uses need this. */
export const MIN_GIT = "2.38.0";

export interface CommandOutput {
  code: number;
  stdout: string;
  stderr: string;
}

export interface SetupProbes {
  platform: NodeJS.Platform;
  /** The environment the board runs (or would run) with. */
  env: Record<string, string | undefined>;
  home: string;
  /** The Wissel checkout. */
  root: string;
  /** Absolute path of a binary on PATH, or null. */
  which: (bin: string) => string | null;
  /** A short command's output (no shell), or null when it can't start. */
  output: (cmd: string[]) => Promise<CommandOutput | null>;
  /** The Bun version package.json asks for (its engines.bun), or null. */
  bunPinned: () => Promise<string | null>;
  /** Every harness the board would load (discovered accounts and
   *  harnesses.yaml), or why it can't load them. */
  harnesses: () => Promise<{ list: { id: string; tool: string; enabled: boolean }[] } | { error: string }>;
  /** The agents in agents/manifest.yaml, or why it doesn't load. */
  agents: () => Promise<{ list: { id: string; harnesses?: string[] }[] } | { error: string }>;
  /** The write-tier sandbox verdict (probeSandbox). */
  sandbox: () => Promise<SandboxStatus>;
  /** Newest modification time (ms) of any file under these paths, or
   *  null when none of them exists. */
  newestMtime: (paths: string[]) => Promise<number | null>;
  exists: (path: string) => boolean;
}

/** "git version 2.43.0" or "1.4.3" -> [2, 43, 0]; null when no version. */
export function parseVersion(text: string | null | undefined): number[] | null {
  const m = /(\d+)\.(\d+)(?:\.(\d+))?/.exec(text ?? "");
  return m ? [Number(m[1]), Number(m[2]), Number(m[3] ?? 0)] : null;
}

/** a >= b, part by part. */
export function versionAtLeast(a: number[], b: number[]): boolean {
  for (let i = 0; i < 3; i++) {
    if ((a[i] ?? 0) !== (b[i] ?? 0)) return (a[i] ?? 0) > (b[i] ?? 0);
  }
  return true;
}

/** The system-package install line(s) for this OS. */
export function packageFix(platform: NodeJS.Platform, pkg: string, brewPkg = pkg): string[] {
  if (platform === "darwin") return [`brew install ${brewPkg}`];
  return [`sudo apt-get install ${pkg}   (Debian, Ubuntu)`, `sudo dnf install ${pkg}   (Fedora)`];
}

const APPARMOR_PROFILE =
  "printf 'abi <abi/4.0>,\\ninclude <tunables/global>\\n\\nprofile bwrap /usr/bin/bwrap flags=(unconfined) {\\n  userns,\\n  include if exists <local/bwrap>\\n}\\n' | sudo tee /etc/apparmor.d/bwrap > /dev/null";

/** The fix for each sandbox problem (they used to sit in brackets after
 *  the problem in probeSandbox's lines). */
export function sandboxFixes(platform: NodeJS.Platform, codes: SandboxProblemCode[]): string[] {
  const out: string[] = [];
  const offInstead = "Or set WISSEL_WRITE_SANDBOX=off to use the allowlist on purpose";
  for (const code of codes) {
    if (code === "off") out.push("Unset WISSEL_WRITE_SANDBOX and restart the board to turn the sandbox back on");
    else if (code === "platform") out.push(`Nothing to install: the sandbox runs on Linux and macOS only, so write-tier Bash uses the allowlist on ${platform}`);
    else if (code === "no-bwrap") out.push(...packageFix(platform, "bubblewrap"));
    else if (code === "no-socat") out.push(...packageFix(platform, "socat"));
    else if (code === "apparmor-userns") out.push(APPARMOR_PROFILE, "sudo systemctl reload apparmor");
    else if (code === "bwrap-failed") out.push("Allow unprivileged user namespaces on this host (sysctl kernel.unprivileged_userns_clone=1 where that setting exists)", offInstead);
    else if (code === "nested-stock-profile") out.push("Change /etc/apparmor.d/bwrap-userns-restrict so bwrap's children keep their capabilities, then sudo systemctl reload apparmor (docs/SDD-write-tier-sandbox.md)", offInstead);
    else if (code === "nested") out.push("Allow nested user namespaces on this host", offInstead);
    else if (code === "no-sandbox-exec") out.push("sandbox-exec ships with macOS: check that /usr/bin/sandbox-exec is there (ls -l /usr/bin/sandbox-exec); a missing one means the macOS install needs repair", offInstead);
    else if (code === "seatbelt-failed") out.push("Run sandbox-exec -p '(version 1)(allow default)' /usr/bin/true in a terminal to see why it fails; start the board outside any other sandbox (an app sandbox, a container, another sandbox-exec)", offInstead);
  }
  if (out.length > 0 && codes.some((c) => c !== "off" && c !== "platform")) out.push("Then restart the board");
  return [...new Set(out)];
}

/** The board's two front-end builds: where they land, and what they're
 *  built from. */
export const FRONT_END_BUILDS = [
  { name: "app", script: "build:app", dist: "app/dist", sources: ["app/src", "app/index.html", "app/vite.config.ts", "app/package.json"] },
  { name: "pipeline editor", script: "build:editor", dist: "pipeline-editor/dist", sources: ["pipeline-editor/src", "pipeline-editor/index.html", "pipeline-editor/vite.config.ts", "pipeline-editor/package.json"] },
];

/** Where an installed service would live (docs/SDD-first-users.md §3.3). */
export function serviceFile(platform: NodeJS.Platform, home: string): string {
  return platform === "darwin" ? join(home, "Library", "LaunchAgents", "dev.wissel.board.plist") : join(home, ".config", "systemd", "user", "wissel.service");
}

const ok = (id: string, label: string, detail: string, needs?: string): SetupCheck => ({ id, label, state: "ok", detail, ...(needs ? { needs } : {}) });

async function checkBun(p: SetupProbes): Promise<SetupCheck> {
  const pinned = await p.bunPinned();
  const min = parseVersion(pinned);
  const label = min ? `Bun ${min[0]}.${min[1]} or newer` : "Bun";
  const fix = ["curl -fsSL https://bun.sh/install | bash"];
  const out = await p.output(["bun", "--version"]);
  const have = out && out.code === 0 ? parseVersion(out.stdout) : null;
  if (!have) return { id: "bun", label, state: "missing", detail: "bun is not on PATH", fix, needs: "everything" };
  const version = have.join(".");
  if (min && !versionAtLeast(have, min)) return { id: "bun", label, state: "missing", detail: `bun ${version} is older than package.json asks for (${pinned})`, fix: ["bun upgrade", ...fix], needs: "everything" };
  return ok("bun", label, `bun ${version}`, "everything");
}

async function checkGit(p: SetupProbes): Promise<SetupCheck> {
  const label = "Git 2.38 or newer";
  const fix = packageFix(p.platform, "git");
  const out = await p.output(["git", "--version"]);
  const have = out && out.code === 0 ? parseVersion(out.stdout) : null;
  if (!have) return { id: "git", label, state: "missing", detail: "git is not on PATH", fix, needs: "every card (worktrees)" };
  if (!versionAtLeast(have, parseVersion(MIN_GIT)!)) return { id: "git", label, state: "missing", detail: `git ${have.join(".")} is older than ${MIN_GIT}, and Wissel uses its worktree features`, fix, needs: "every card (worktrees)" };
  return ok("git", label, `git ${have.join(".")}`, "every card (worktrees)");
}

async function checkClaudeCli(p: SetupProbes): Promise<SetupCheck> {
  const label = "Claude Code (claude) on PATH";
  const path = p.which("claude");
  if (!path) {
    return { id: "claude-cli", label, state: "missing", detail: "claude is not on PATH", fix: ["curl -fsSL https://claude.ai/install.sh | bash", "Or: npm install -g @anthropic-ai/claude-code"], needs: "every card" };
  }
  const out = await p.output(["claude", "--version"]);
  const version = out && out.code === 0 ? out.stdout.trim().split("\n")[0] : "";
  return ok("claude-cli", label, version ? `${path} (${version})` : path, "every card");
}

type Harnesses = Awaited<ReturnType<SetupProbes["harnesses"]>>;

function checkClaudeAccount(p: SetupProbes, harnesses: Harnesses): SetupCheck {
  const label = "A Claude account or API key";
  const needs = "every card";
  const fix = ["Run claude, then /login inside it (or claude auth login), and restart the board", "Or set ANTHROPIC_API_KEY in the board's environment"];
  const key = (p.env.ANTHROPIC_API_KEY ?? "").trim() !== "";
  if ("error" in harnesses) {
    if (key) return ok("claude-account", label, "ANTHROPIC_API_KEY is set", needs);
    return { id: "claude-account", label, state: "missing", detail: `harnesses.yaml doesn't load: ${harnesses.error}`, fix: ["Fix harnesses.yaml (see harnesses.example.yaml)", ...fix], needs };
  }
  const signedIn = harnesses.list.filter((h) => h.enabled && (h.tool === "claude-cli" || h.tool === "anthropic-api")).map((h) => h.id);
  if (signedIn.length > 0) return ok("claude-account", label, `signed in: ${signedIn.join(", ")}`, needs);
  if (key) return ok("claude-account", label, "ANTHROPIC_API_KEY is set", needs);
  return { id: "claude-account", label, state: "missing", detail: "no signed-in Claude account found (no ~/.claude* profile that claude reports as signed in) and no ANTHROPIC_API_KEY", fix, needs };
}

async function checkManifestHarnesses(p: SetupProbes, harnesses: Harnesses): Promise<SetupCheck> {
  const label = "Every harness agents/manifest.yaml names exists";
  const needs = "every card (the board won't start without it)";
  const agents = await p.agents();
  if ("error" in agents) return { id: "manifest-harnesses", label, state: "missing", detail: `agents/manifest.yaml doesn't load: ${agents.error}`, fix: ["Fix agents/manifest.yaml, or git checkout agents/manifest.yaml to get the shipped one back"], needs };
  if ("error" in harnesses) return { id: "manifest-harnesses", label, state: "missing", detail: `harnesses.yaml doesn't load: ${harnesses.error}`, fix: ["Fix harnesses.yaml (see harnesses.example.yaml)"], needs };
  const known = new Set(harnesses.list.map((h) => h.id));
  const unknown: { agent: string; id: string }[] = [];
  for (const a of agents.list) for (const id of a.harnesses ?? []) if (!known.has(id)) unknown.push({ agent: a.id, id });
  if (unknown.length === 0) return ok("manifest-harnesses", label, known.size ? `harnesses: ${[...known].join(", ")}` : "no agent names a harness", needs);
  const ids = [...new Set(unknown.map((u) => u.id))];
  return {
    id: "manifest-harnesses",
    label,
    state: "missing",
    detail: unknown.map((u) => `agent "${u.agent}" names harness "${u.id}", which doesn't exist here`).join("; "),
    fix: [
      ...ids.map((id) => `Add to harnesses.yaml, under harnesses:   - { id: ${id}, tool: claude-cli, env: { CLAUDE_CONFIG_DIR: ${join(p.home, `.claude-${id}`)} } }`),
      "Or sign in to that account (CLAUDE_CONFIG_DIR=<its folder> claude, then /login) so it is found on its own",
      "Or take the id out of the agent's harnesses list in agents/manifest.yaml",
    ],
    needs,
  };
}

async function checkGh(p: SetupProbes): Promise<SetupCheck> {
  const label = "GitHub CLI (gh), signed in";
  const needs = "projects with pull-request delivery";
  if (!p.which("gh")) return { id: "gh", label, state: "warning", detail: "gh is not on PATH", fix: [...packageFix(p.platform, "gh"), "gh auth login"], needs };
  const out = await p.output(["gh", "auth", "status"]);
  if (!out || out.code !== 0) return { id: "gh", label, state: "warning", detail: "gh is not signed in", fix: ["gh auth login"], needs };
  return ok("gh", label, "signed in", needs);
}

/** What the sandbox is built from on each OS (docs/SDD-first-users.md §3.4). */
export function sandboxLabel(platform: NodeJS.Platform): string {
  if (platform === "darwin") return "The write-tier Bash sandbox (Seatbelt, part of macOS)";
  if (platform === "linux") return "The write-tier Bash sandbox (bubblewrap, socat, AppArmor)";
  return "The write-tier Bash sandbox";
}

async function checkSandbox(p: SetupProbes): Promise<SetupCheck> {
  const label = sandboxLabel(p.platform);
  const needs = "write-tier cards run Bash in the OS sandbox (otherwise the allowlist, with more permission denials)";
  const status = await p.sandbox();
  if (status.state === "on") return ok("sandbox", label, p.platform === "darwin" ? "on (Seatbelt)" : "on (bubblewrap)", needs);
  const fix = sandboxFixes(p.platform, status.codes ?? []);
  return { id: "sandbox", label, state: "warning", detail: `${status.state}: ${status.problems.join("; ")}`, ...(fix.length ? { fix } : {}), needs };
}

function checkTmux(p: SetupProbes): SetupCheck {
  const label = "tmux";
  const needs = "the coordinator's tmux host";
  const path = p.which("tmux");
  if (!path) return { id: "tmux", label, state: "warning", detail: "tmux is not on PATH", fix: packageFix(p.platform, "tmux"), needs };
  return ok("tmux", label, path, needs);
}

async function checkFrontEnd(p: SetupProbes): Promise<SetupCheck> {
  const label = "The board's front-end builds";
  const needs = "the /app and pipeline editor pages";
  const missing: string[] = [];
  const stale: string[] = [];
  const fix: string[] = [];
  for (const b of FRONT_END_BUILDS) {
    const built = await p.newestMtime([join(p.root, b.dist)]);
    if (built === null) {
      missing.push(`the ${b.name} isn't built (${b.dist} is missing)`);
      fix.push(`bun run ${b.script}`);
      continue;
    }
    const source = await p.newestMtime(b.sources.map((s) => join(p.root, s)));
    if (source !== null && source > built) {
      stale.push(`the ${b.name} build is older than its sources`);
      fix.push(`bun run ${b.script}`);
    }
  }
  if (missing.length) return { id: "front-end", label, state: "missing", detail: [...missing, ...stale].join("; "), fix, needs };
  if (stale.length) return { id: "front-end", label, state: "warning", detail: stale.join("; "), fix, needs };
  return ok("front-end", label, "app and pipeline editor built", needs);
}

function checkSupervisor(p: SetupProbes): SetupCheck {
  const label = "Something restarts Wissel";
  const needs = "restart when idle, and coming back after a crash";
  const running = detectSupervisor(p.env) ?? (p.env.WISSEL_SUPERVISOR === "launchd" ? "launchd" : undefined);
  if (running) return ok("supervisor", label, `running under ${running}`, needs);
  const file = serviceFile(p.platform, p.home);
  if (p.exists(file)) return ok("supervisor", label, `service installed: ${file}`, needs);
  // The installer's --service writes the unit or agent (docs/SDD-first-users.md §3.3).
  const fix =
    p.platform === "darwin"
      ? [
          `sh ${join(p.root, "scripts", "install.sh")} --service`,
          `Or by hand: a launchd agent at ${file} from ops/launchd/dev.wissel.board.plist (KeepAlive.SuccessfulExit=false, AbandonProcessGroup=true)`,
          "Or start the board with: bun run serve:supervised",
        ]
      : [
          `sh ${join(p.root, "scripts", "install.sh")} --service`,
          `Or by hand: a systemd user unit at ${file} from ops/systemd/wissel.service (Restart=on-failure, RestartForceExitStatus=75, KillMode=process), then systemctl --user enable --now wissel`,
          "Or start the board with: bun run serve:supervised",
        ];
  return { id: "supervisor", label, state: "warning", detail: "nothing restarts Wissel, so restart when idle is off", fix, needs };
}

function checkExposure(p: SetupProbes): SetupCheck {
  const label = "The board isn't open to the network without sign-in";
  const needs = "keeping the board to the people meant to use it";
  const bind = resolveBind(p.env);
  if (!bind.ok) {
    return { id: "exposure", label, state: "missing", detail: `WISSEL_BIND=${bind.hostname} with no sign-in: the board refuses to start`, fix: ["Set WISSEL_AUTH=tokens to turn sign-in on", "Or unset WISSEL_BIND to listen on this machine only"], needs };
  }
  if (bind.open) {
    const port = Number(p.env.WISSEL_PORT ?? 8787);
    return { id: "exposure", label, state: "missing", detail: `listening on ${bind.hostname} with no sign-in (WISSEL_ALLOW_OPEN_BIND=1)`, fix: openBindTask(bind.hostname, port).steps, needs };
  }
  const signIn = p.env.WISSEL_AUTH?.trim() === "tokens";
  return ok("exposure", label, signIn ? `listening on ${bind.hostname}, sign-in on` : `listening on ${bind.hostname} only`, needs);
}

/** Runs every check. Never throws: a probe that fails is a line. */
export async function runSetupChecks(probes: SetupProbes): Promise<SetupCheck[]> {
  const harnesses = await probes.harnesses().catch((e) => ({ error: (e as Error).message }));
  const guard = async (id: string, f: () => SetupCheck | Promise<SetupCheck>): Promise<SetupCheck> => {
    try {
      return await f();
    } catch (e) {
      return { id, label: id, state: "warning", detail: `the check itself failed: ${(e as Error).message}` };
    }
  };
  return Promise.all([
    guard("bun", () => checkBun(probes)),
    guard("git", () => checkGit(probes)),
    guard("claude-cli", () => checkClaudeCli(probes)),
    guard("claude-account", () => checkClaudeAccount(probes, harnesses)),
    guard("manifest-harnesses", () => checkManifestHarnesses(probes, harnesses)),
    guard("gh", () => checkGh(probes)),
    guard("sandbox", () => checkSandbox(probes)),
    guard("tmux", () => checkTmux(probes)),
    guard("front-end", () => checkFrontEnd(probes)),
    guard("supervisor", () => checkSupervisor(probes)),
    guard("exposure", () => checkExposure(probes)),
  ]);
}

/** One start-up log line per Missing or Warning check. */
export function setupStartupLines(checks: SetupCheck[]): { line: string; missing: boolean }[] {
  return checks
    .filter((c) => c.state !== "ok")
    .map((c) => ({
      missing: c.state === "missing",
      line: `setup: ${c.state === "missing" ? "MISSING" : "warning"} ${c.id}: ${c.detail}${c.fix?.length ? ` (fix: ${c.fix[0]}${c.fix.length > 1 ? "; see bun run doctor or Setup > Checks for more" : ""})` : ""}`,
    }));
}

/** The owner task a blocking Missing check raises. One title, so a
 *  later pass finds it again. */
export const SETUP_TASK_TITLE = "Wissel can't run any card on this machine yet";

export function setupOwnerTask(blocking: SetupCheck[]): { title: string; why: string; steps: string[] } {
  return {
    title: SETUP_TASK_TITLE,
    why: `Every card needs this, so none can run: ${blocking.map((c) => `${c.label}: ${c.detail}`).join("; ")}.`,
    steps: [
      ...blocking.flatMap((c) => c.fix ?? []).slice(0, 18),
      "Then open Setup > Checks and press Run again (or restart the board): this task closes itself once the checks pass",
    ],
  };
}

/** After a pass: raises the owner task when a blocking check is Missing
 *  and none is open, and closes the open one once none is. */
export function syncSetupOwnerTask(store: OwnerTaskStore, checks: SetupCheck[]): Promise<{ action: "raised" | "cleared" | "kept" | "none"; task?: OwnerTask }> {
  // One pass at a time: the start-up pass and a first GET /setup/checks
  // could otherwise both see no open task and both raise one.
  const run = syncQueue.then(() => syncSetupOwnerTaskNow(store, checks));
  syncQueue = run.catch(() => undefined);
  return run;
}
let syncQueue: Promise<unknown> = Promise.resolve();

async function syncSetupOwnerTaskNow(store: OwnerTaskStore, checks: SetupCheck[]): Promise<{ action: "raised" | "cleared" | "kept" | "none"; task?: OwnerTask }> {
  const blocking = checks.filter((c) => c.state === "missing" && BLOCKING_CHECKS.includes(c.id));
  const open = store.list("open").find((t) => t.title === SETUP_TASK_TITLE);
  if (blocking.length > 0) {
    if (open) return { action: "kept", task: open };
    const r = await store.create({ ...setupOwnerTask(blocking), blocks: [] });
    if (!r.ok) throw new Error(`setup checks: owner task not raised: ${r.error}`);
    return { action: "raised", task: r.task };
  }
  if (!open) return { action: "none" };
  const r = await store.resolve(open.id);
  return { action: "cleared", ...(r.ok ? { task: r.task } : {}) };
}

/** Newest mtime of any file under the given paths (files or folders),
 *  skipping node_modules. */
export async function newestMtimeOnDisk(paths: string[]): Promise<number | null> {
  let newest: number | null = null;
  const visit = async (path: string): Promise<void> => {
    let s;
    try {
      s = await stat(path);
    } catch {
      return;
    }
    if (s.isDirectory()) {
      const entries = await readdir(path).catch(() => [] as string[]);
      await Promise.all(entries.filter((e) => e !== "node_modules").map((e) => visit(join(path, e))));
    } else if (newest === null || s.mtimeMs > newest) {
      newest = s.mtimeMs;
    }
  };
  for (const p of paths) await visit(p);
  return newest;
}

async function runOutput(cmd: string[], env: Record<string, string | undefined>): Promise<CommandOutput | null> {
  try {
    const proc = Bun.spawn(cmd, { stdout: "pipe", stderr: "pipe", stdin: "ignore", env: env as Record<string, string> });
    const timer = setTimeout(() => proc.kill(), 10_000);
    const [stdout, stderr, code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
    clearTimeout(timer);
    return { code, stdout, stderr };
  } catch {
    return null;
  }
}

/** WISSEL_WRITE_SANDBOX=0|false|off turns the write-tier sandbox off;
 *  read here and at start-up (src/api/server.ts main). */
export function writeSandboxTurnedOff(env: Record<string, string | undefined>): boolean {
  return ["0", "false", "off"].includes(env.WISSEL_WRITE_SANDBOX ?? "");
}

/** The real host. `sandbox` defaults to a fresh probeSandbox, turned off
 *  by WISSEL_WRITE_SANDBOX=off as at start-up. */
export function realSetupProbes(opts: {
  root: string;
  harnessesPath?: string;
  manifestPath?: string;
  env?: Record<string, string | undefined>;
  home?: string;
  sandbox?: () => Promise<SandboxStatus>;
}): SetupProbes {
  const env = opts.env ?? process.env;
  const home = opts.home ?? env.HOME ?? homedir();
  const harnessesPath = opts.harnessesPath ?? env.WISSEL_HARNESSES_PATH ?? join(opts.root, "harnesses.yaml");
  const manifestPath = opts.manifestPath ?? join(opts.root, "agents", "manifest.yaml");
  // The given environment's PATH, not this process's: an empty one finds nothing.
  const pathOf = (bin: string) => (env.PATH === undefined ? Bun.which(bin) : env.PATH ? Bun.which(bin, { PATH: env.PATH }) : null);
  return {
    platform: process.platform,
    env,
    home,
    root: opts.root,
    which: pathOf,
    output: (cmd) => {
      const bin = pathOf(cmd[0]!);
      return bin ? runOutput([bin, ...cmd.slice(1)], env) : Promise.resolve(null);
    },
    bunPinned: async () => {
      try {
        const pkg = JSON.parse(await readFile(join(opts.root, "package.json"), "utf8")) as { engines?: { bun?: string } };
        return pkg.engines?.bun ?? null;
      } catch {
        return null;
      }
    },
    harnesses: async () => {
      try {
        const pool = await HarnessPool.autoload(harnessesPath, { env, homeDir: home });
        return { list: pool.all().map((h) => ({ id: h.id, tool: h.tool, enabled: h.enabled !== false })) };
      } catch (e) {
        return { error: (e as Error).message };
      }
    },
    agents: async () => {
      try {
        return { list: (await Registry.load(manifestPath)).all() };
      } catch (e) {
        return { error: (e as Error).message };
      }
    },
    sandbox: opts.sandbox ?? (() => probeSandbox(realProbes, writeSandboxTurnedOff(env))),
    newestMtime: newestMtimeOnDisk,
    exists: existsSync,
  };
}
