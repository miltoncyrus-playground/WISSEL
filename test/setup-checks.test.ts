import { describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, rm, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { createApp } from "../src/api/server.ts";
import { HarnessPool } from "../src/core/harness-pool.ts";
import { Registry } from "../src/core/registry.ts";
import { SqliteBoard } from "../src/services/board.ts";
import { OwnerTaskStore } from "../src/services/owner-tasks.ts";
import { requirementFor } from "../src/services/permissions.ts";
import {
  newestMtimeOnDisk,
  parseVersion,
  realSetupProbes,
  runSetupChecks,
  SETUP_CHECK_IDS,
  SETUP_TASK_TITLE,
  setupStartupLines,
  syncSetupOwnerTask,
  versionAtLeast,
  writeSandboxTurnedOff,
  type SetupCheck,
  type SetupProbes,
} from "../src/services/setup-checks.ts";
import { doctorExitCode, formatDoctor, runDoctor } from "../scripts/doctor.ts";
import { checksHtml, checksSummary, checkRowHtml } from "../src/api/public/board-checks.js";

// docs/SDD-first-users.md §3.2, §5, card F2: every check's ok, warning
// and missing states with probes injected (Linux and darwin), the
// doctor's grouping and exit code, the start-up lines, the owner task,
// GET /setup/checks and Setup > Checks' renderers. Nothing here touches
// the real host: every probe is a fake, and HOME is a made-up folder.

const ROOT = "/wissel";
const HOME = "/home/someone";

type Over = Partial<SetupProbes> & {
  bins?: string[];
  outputs?: Record<string, { code: number; stdout: string } | null>;
  mtimes?: Record<string, number>;
  files?: string[];
};

/** A host where every check passes; override per test. */
function probes(over: Over = {}): SetupProbes {
  const bins = over.bins ?? ["bun", "git", "claude", "gh", "tmux"];
  const outputs: Record<string, { code: number; stdout: string } | null> = {
    "bun --version": { code: 0, stdout: "1.4.3\n" },
    "git --version": { code: 0, stdout: "git version 2.43.0\n" },
    "claude --version": { code: 0, stdout: "2.1.0 (Claude Code)\n" },
    "gh auth status": { code: 0, stdout: "Logged in to github.com\n" },
    ...over.outputs,
  };
  const mtimes: Record<string, number> = {
    [`${ROOT}/app/dist`]: 2000,
    [`${ROOT}/pipeline-editor/dist`]: 2000,
    [`${ROOT}/app/src`]: 1000,
    [`${ROOT}/pipeline-editor/src`]: 1000,
    ...over.mtimes,
  };
  const files = over.files ?? [];
  return {
    platform: "linux",
    env: {},
    home: HOME,
    root: ROOT,
    which: (b) => (bins.includes(b) ? `/usr/bin/${b}` : null),
    output: async (cmd) => {
      const o = outputs[cmd.join(" ")];
      return o ? { ...o, stderr: "" } : null;
    },
    bunPinned: async () => ">=1.3.0",
    harnesses: async () => ({ list: [{ id: "claude", tool: "claude-cli", enabled: true }] }),
    agents: async () => ({ list: [{ id: "triager" }, { id: "asker", harnesses: ["claude"] }] }),
    sandbox: async () => ({ state: "on", problems: [] }),
    newestMtime: async (paths) => {
      const found = paths.map((p) => mtimes[p]).filter((m): m is number => m !== undefined);
      return found.length ? Math.max(...found) : null;
    },
    exists: (p) => files.includes(p),
    ...over,
  };
}

const supervised = { env: { WISSEL_SUPERVISOR: "script" } };

async function check(id: string, over: Over = {}): Promise<SetupCheck> {
  const all = await runSetupChecks(probes(over));
  return all.find((c) => c.id === id)!;
}

describe("the list", () => {
  test("every check, in order, OK on a ready Linux host and a ready darwin host", async () => {
    for (const platform of ["linux", "darwin"] as const) {
      const all = await runSetupChecks(probes({ platform, ...supervised }));
      expect(all.map((c) => c.id)).toEqual([...SETUP_CHECK_IDS]);
      expect(all.filter((c) => c.state !== "ok")).toEqual([]);
      for (const c of all) {
        expect(c.label.length).toBeGreaterThan(0);
        expect(c.detail.length).toBeGreaterThan(0);
      }
    }
  });

  test("a probe that throws is a warning line, not a crash", async () => {
    const c = await check("gh", { output: async () => { throw new Error("boom"); } });
    expect(c.state).toBe("warning");
    expect(c.detail).toContain("boom");
  });

  test("versions", () => {
    expect(parseVersion("git version 2.39.5 (Apple Git-154)")).toEqual([2, 39, 5]);
    expect(parseVersion(">=1.3")).toEqual([1, 3, 0]);
    expect(parseVersion("nothing")).toBeNull();
    expect(versionAtLeast([2, 38, 0], [2, 38, 0])).toBe(true);
    expect(versionAtLeast([2, 37, 9], [2, 38, 0])).toBe(false);
    expect(versionAtLeast([3, 0, 0], [2, 38, 0])).toBe(true);
  });
});

describe("each check", () => {
  test("bun: ok, missing when not on PATH, missing when older than package.json's engines.bun", async () => {
    expect(await check("bun")).toMatchObject({ state: "ok", label: "Bun 1.3 or newer", detail: "bun 1.4.3" });
    const gone = await check("bun", { outputs: { "bun --version": null } });
    expect(gone.state).toBe("missing");
    expect(gone.fix).toEqual(["curl -fsSL https://bun.sh/install | bash"]);
    const old = await check("bun", { outputs: { "bun --version": { code: 0, stdout: "1.1.30" } } });
    expect(old.state).toBe("missing");
    expect(old.detail).toContain("older than package.json asks for (>=1.3.0)");
  });

  test("git: ok, missing below 2.38, apt and dnf on Linux, brew on darwin", async () => {
    expect((await check("git")).state).toBe("ok");
    const old = await check("git", { outputs: { "git --version": { code: 0, stdout: "git version 2.34.1" } } });
    expect(old.state).toBe("missing");
    expect(old.detail).toContain("older than 2.38.0");
    expect(old.fix).toEqual(["sudo apt-get install git   (Debian, Ubuntu)", "sudo dnf install git   (Fedora)"]);
    const mac = await check("git", { platform: "darwin", outputs: { "git --version": null } });
    expect(mac).toMatchObject({ state: "missing", detail: "git is not on PATH", fix: ["brew install git"] });
  });

  test("claude-cli: ok with its version, missing when not on PATH", async () => {
    expect((await check("claude-cli")).detail).toBe("/usr/bin/claude (2.1.0 (Claude Code))");
    const gone = await check("claude-cli", { bins: ["bun", "git"] });
    expect(gone.state).toBe("missing");
    expect(gone.fix![0]).toContain("claude.ai/install.sh");
  });

  test("claude-account: ok with a signed-in harness or ANTHROPIC_API_KEY, missing with neither", async () => {
    expect(await check("claude-account")).toMatchObject({ state: "ok", detail: "signed in: claude" });
    const none = { harnesses: async () => ({ list: [{ id: "claude", tool: "claude-cli", enabled: false }] }) };
    const missing = await check("claude-account", none);
    expect(missing.state).toBe("missing");
    expect(missing.fix!.join(" ")).toContain("/login");
    expect(missing.fix!.join(" ")).toContain("ANTHROPIC_API_KEY");
    expect(await check("claude-account", { ...none, env: { ANTHROPIC_API_KEY: "sk-x" } })).toMatchObject({ state: "ok", detail: "ANTHROPIC_API_KEY is set" });
    // A codex account isn't a Claude one.
    expect((await check("claude-account", { harnesses: async () => ({ list: [{ id: "codex", tool: "codex-cli", enabled: true }] }) })).state).toBe("missing");
    // harnesses.yaml that doesn't load.
    const broken = await check("claude-account", { harnesses: async () => ({ error: "duplicate harness id: claude" }) });
    expect(broken.state).toBe("missing");
    expect(broken.detail).toContain("duplicate harness id");
  });

  test("manifest-harnesses: ok, missing on an unknown id with the harnesses.yaml line, missing when the manifest doesn't load", async () => {
    expect((await check("manifest-harnesses")).state).toBe("ok");
    const unknown = await check("manifest-harnesses", { agents: async () => ({ list: [{ id: "asker", harnesses: ["claude", "work"] }] }) });
    expect(unknown.state).toBe("missing");
    expect(unknown.detail).toBe('agent "asker" names harness "work", which doesn\'t exist here');
    expect(unknown.fix![0]).toContain("- { id: work, tool: claude-cli");
    expect(unknown.fix![0]).toContain(join(HOME, ".claude-work"));
    const bad = await check("manifest-harnesses", { agents: async () => ({ error: "duplicate agent id: x" }) });
    expect(bad.state).toBe("missing");
    expect(bad.detail).toContain("duplicate agent id");
  });

  test("gh: ok, a warning when missing or signed out", async () => {
    expect((await check("gh")).state).toBe("ok");
    const gone = await check("gh", { bins: ["bun", "git", "claude"] });
    expect(gone).toMatchObject({ state: "warning", detail: "gh is not on PATH" });
    expect(gone.fix).toContain("gh auth login");
    expect((await check("gh", { platform: "darwin", bins: [] })).fix).toEqual(["brew install gh", "gh auth login"]);
    const out = await check("gh", { outputs: { "gh auth status": { code: 1, stdout: "" } } });
    expect(out).toMatchObject({ state: "warning", detail: "gh is not signed in", fix: ["gh auth login"] });
  });

  test("sandbox: ok when on; a warning with each problem's fix when unavailable or off", async () => {
    expect(await check("sandbox")).toMatchObject({ state: "ok", detail: "on (bubblewrap)" });
    expect((await check("sandbox", { platform: "darwin" })).detail).toBe("on (Seatbelt)");
    const missing = await check("sandbox", { sandbox: async () => ({ state: "unavailable", problems: ["bubblewrap is not installed", "socat is not installed"], codes: ["no-bwrap", "no-socat"] }) });
    expect(missing.state).toBe("warning");
    expect(missing.detail).toBe("unavailable: bubblewrap is not installed; socat is not installed");
    expect(missing.fix).toEqual([
      "sudo apt-get install bubblewrap   (Debian, Ubuntu)",
      "sudo dnf install bubblewrap   (Fedora)",
      "sudo apt-get install socat   (Debian, Ubuntu)",
      "sudo dnf install socat   (Fedora)",
      "Then restart the board",
    ]);
    const apparmor = await check("sandbox", { sandbox: async () => ({ state: "unavailable", problems: ["x"], codes: ["apparmor-userns"] }) });
    expect(apparmor.fix![0]).toContain("sudo tee /etc/apparmor.d/bwrap");
    expect(apparmor.fix![0]).toContain("userns,");
    expect(apparmor.fix![1]).toBe("sudo systemctl reload apparmor");
    const nested = await check("sandbox", { sandbox: async () => ({ state: "unavailable", problems: ["x"], codes: ["nested-stock-profile"] }) });
    expect(nested.fix!.join(" ")).toContain("WISSEL_WRITE_SANDBOX=off");
    const off = await check("sandbox", { sandbox: async () => ({ state: "off", problems: ["turned off with WISSEL_WRITE_SANDBOX=off"], codes: ["off"] }) });
    expect(off.state).toBe("warning");
    expect(off.fix![0]).toContain("Unset WISSEL_WRITE_SANDBOX");
    // Every non-ok sandbox line carries a fix: the fresh-clone check requires it.
    for (const code of ["platform", "bwrap-failed", "nested", "no-sandbox-exec", "seatbelt-failed"] as const) {
      expect((await check("sandbox", { sandbox: async () => ({ state: "unavailable", problems: ["x"], codes: [code] }) })).fix!.length).toBeGreaterThan(0);
    }
  });

  test("sandbox, per OS: Seatbelt on macOS, bubblewrap, socat and AppArmor on Linux, each with its own fix lines", async () => {
    const linux = await check("sandbox");
    expect(linux.label).toBe("The write-tier Bash sandbox (bubblewrap, socat, AppArmor)");
    const mac = await check("sandbox", { platform: "darwin" });
    expect(mac).toMatchObject({ state: "ok", label: "The write-tier Bash sandbox (Seatbelt, part of macOS)", detail: "on (Seatbelt)" });

    const noExec = await check("sandbox", { platform: "darwin", sandbox: async () => ({ state: "unavailable", problems: ["/usr/bin/sandbox-exec is missing"], codes: ["no-sandbox-exec"] }) });
    expect(noExec.state).toBe("warning");
    expect(noExec.detail).toBe("unavailable: /usr/bin/sandbox-exec is missing");
    expect(noExec.fix![0]).toContain("ls -l /usr/bin/sandbox-exec");
    expect(noExec.fix).toContain("Or set WISSEL_WRITE_SANDBOX=off to use the allowlist on purpose");
    expect(noExec.fix!.at(-1)).toBe("Then restart the board");
    const failed = await check("sandbox", { platform: "darwin", sandbox: async () => ({ state: "unavailable", problems: ["sandbox-exec can't apply a profile here (exit 71)"], codes: ["seatbelt-failed"] }) });
    expect(failed.fix![0]).toContain("sandbox-exec -p '(version 1)(allow default)' /usr/bin/true");
    // No Linux package or AppArmor line on a Mac.
    for (const f of [...noExec.fix!, ...failed.fix!]) {
      expect(f).not.toMatch(/bubblewrap|socat|apparmor|apt-get|brew/i);
    }
    // ...and no Seatbelt line on Linux.
    const linuxFix = (await check("sandbox", { sandbox: async () => ({ state: "unavailable", problems: ["x"], codes: ["no-bwrap", "no-socat", "apparmor-userns"] }) })).fix!;
    expect(linuxFix.join(" ")).toContain("apt-get install bubblewrap");
    expect(linuxFix.join(" ")).toContain("apt-get install socat");
    expect(linuxFix.join(" ")).toContain("/etc/apparmor.d/bwrap");
    expect(linuxFix.join(" ")).not.toContain("sandbox-exec");
    expect((await check("sandbox", { platform: "win32" })).label).toBe("The write-tier Bash sandbox");
  });

  test("tmux: ok, a warning when missing, with the package line per OS", async () => {
    expect((await check("tmux")).state).toBe("ok");
    expect(await check("tmux", { bins: [] })).toMatchObject({ state: "warning", fix: ["sudo apt-get install tmux   (Debian, Ubuntu)", "sudo dnf install tmux   (Fedora)"] });
    expect((await check("tmux", { platform: "darwin", bins: [] })).fix).toEqual(["brew install tmux"]);
  });

  test("front-end: ok when built after its sources, a warning when older, missing when not built", async () => {
    expect((await check("front-end")).state).toBe("ok");
    const stale = await check("front-end", { mtimes: { [`${ROOT}/app/src`]: 3000 } });
    expect(stale).toMatchObject({ state: "warning", detail: "the app build is older than its sources", fix: ["bun run build:app"] });
    const missing = await check("front-end", { newestMtime: async (paths) => (paths.some((p) => p.endsWith("pipeline-editor/dist")) ? null : 1000) });
    expect(missing.state).toBe("missing");
    expect(missing.detail).toContain("pipeline-editor/dist is missing");
    expect(missing.fix).toEqual(["bun run build:editor"]);
  });

  test("supervisor: ok under a supervisor or with the service installed, a warning otherwise, per OS", async () => {
    expect(await check("supervisor", { env: { INVOCATION_ID: "abc" } })).toMatchObject({ state: "ok", detail: "running under systemd" });
    expect(await check("supervisor", { env: { WISSEL_SUPERVISOR: "launchd" }, platform: "darwin" })).toMatchObject({ state: "ok", detail: "running under launchd" });
    const unit = join(HOME, ".config/systemd/user/wissel.service");
    expect(await check("supervisor", { files: [unit] })).toMatchObject({ state: "ok", detail: `service installed: ${unit}` });
    const plist = join(HOME, "Library/LaunchAgents/dev.wissel.board.plist");
    expect((await check("supervisor", { platform: "darwin", files: [plist] })).state).toBe("ok");
    const linux = await check("supervisor");
    expect(linux.state).toBe("warning");
    // The fix leads with the installer's --service (§3.3).
    expect(linux.fix![0]).toMatch(/^sh .*scripts\/install\.sh --service$/);
    expect(linux.fix![1]).toContain("ops/systemd/wissel.service");
    expect(linux.fix![1]).toContain("RestartForceExitStatus=75");
    expect(linux.fix![2]).toContain("bun run serve:supervised");
    const mac = await check("supervisor", { platform: "darwin" });
    expect(mac.fix![0]).toMatch(/^sh .*scripts\/install\.sh --service$/);
    expect(mac.fix![1]).toContain("KeepAlive.SuccessfulExit=false");
  });

  test("exposure: ok on loopback or with sign-in, missing when open with no sign-in", async () => {
    expect(await check("exposure")).toMatchObject({ state: "ok", detail: "listening on 127.0.0.1 only" });
    expect((await check("exposure", { env: { WISSEL_BIND: "0.0.0.0", WISSEL_AUTH: "tokens" } })).state).toBe("ok");
    const open = await check("exposure", { env: { WISSEL_BIND: "0.0.0.0", WISSEL_ALLOW_OPEN_BIND: "1", WISSEL_PORT: "9000" } });
    expect(open.state).toBe("missing");
    expect(open.detail).toContain("0.0.0.0");
    expect(open.fix![0]).toContain("WISSEL_AUTH=tokens");
    const refused = await check("exposure", { env: { WISSEL_BIND: "0.0.0.0" } });
    expect(refused.state).toBe("missing");
    expect(refused.detail).toContain("refuses to start");
  });
});

describe("bun run doctor", () => {
  test("groups by state, Missing first, and exits 1 only when a line is Missing", async () => {
    const lines: string[] = [];
    const code = await runDoctor(probes({ bins: ["bun", "git", "gh", "tmux"] }), (t) => lines.push(t));
    expect(code).toBe(1);
    const text = lines.join("\n");
    expect(text.indexOf("Missing (1)")).toBeLessThan(text.indexOf("Warning (1)"));
    expect(text.indexOf("Warning (1)")).toBeLessThan(text.indexOf("OK (9)"));
    expect(text).toContain("[x] claude-cli");
    expect(text).toContain("fix: curl -fsSL https://claude.ai/install.sh | bash");
    expect(text).toContain("[!] supervisor");
    expect(text).toContain("1 missing");

    expect(await runDoctor(probes(), () => {})).toBe(0);
    expect(await runDoctor(probes(supervised), () => {})).toBe(0);
    expect(formatDoctor(await runSetupChecks(probes(supervised)))).toContain("Nothing missing.");
  });

  test("the exit code is 1 for any Missing line and 0 for warnings alone", () => {
    const line = (state: SetupCheck["state"]): SetupCheck => ({ id: state, label: state, state, detail: "d" });
    expect(doctorExitCode([line("ok"), line("warning")])).toBe(0);
    expect(doctorExitCode([line("ok"), line("missing")])).toBe(1);
    expect(doctorExitCode([])).toBe(0);
  });

  test("on a temp HOME and a temp checkout it runs on the real probes and never throws", async () => {
    const dir = await mkdtemp(join(tmpdir(), "wissel-doctor-"));
    try {
      await mkdir(join(dir, "home"));
      await mkdir(join(dir, "root", "agents"), { recursive: true });
      await writeFile(join(dir, "root", "package.json"), JSON.stringify({ engines: { bun: ">=1.3.0" } }));
      await writeFile(join(dir, "root", "agents", "manifest.yaml"), "agents:\n  - id: a\n    harnesses: [nope]\n");
      // PATH empty: no command runs, so nothing on this host is touched.
      const p = realSetupProbes({ root: join(dir, "root"), home: join(dir, "home"), env: { HOME: join(dir, "home"), PATH: "" }, sandbox: async () => ({ state: "on", problems: [] }) });
      expect(await p.bunPinned()).toBe(">=1.3.0");
      const lines: string[] = [];
      expect(await runDoctor(p, (t) => lines.push(t))).toBe(1);
      const checks = await runSetupChecks(p);
      expect(checks.find((c) => c.id === "manifest-harnesses")).toMatchObject({ state: "missing" });
      expect(checks.find((c) => c.id === "front-end")).toMatchObject({ state: "missing" });
      expect(checks.find((c) => c.id === "claude-account")).toMatchObject({ state: "missing" });
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("package.json pins the Bun version the bun check reads, and has the doctor script", async () => {
    const p = realSetupProbes({ root: resolve(import.meta.dir, ".."), env: {} });
    expect(parseVersion(await p.bunPinned())).not.toBeNull();
    const pkg = (await Bun.file(resolve(import.meta.dir, "..", "package.json")).json()) as { scripts: Record<string, string> };
    expect(pkg.scripts.doctor).toBe("bun run scripts/doctor.ts");
  });
});

describe("newestMtimeOnDisk", () => {
  test("the newest file under the paths, skipping node_modules; null when none exists", async () => {
    const dir = await mkdtemp(join(tmpdir(), "wissel-mtime-"));
    try {
      await mkdir(join(dir, "src", "deep"), { recursive: true });
      await mkdir(join(dir, "node_modules"));
      await writeFile(join(dir, "src", "a.ts"), "a");
      await writeFile(join(dir, "src", "deep", "b.ts"), "b");
      await writeFile(join(dir, "node_modules", "c.js"), "c");
      await utimes(join(dir, "src", "a.ts"), 1000, 1000);
      await utimes(join(dir, "src", "deep", "b.ts"), 2000, 2000);
      await utimes(join(dir, "node_modules", "c.js"), 9000, 9000);
      expect(await newestMtimeOnDisk([dir])).toBe(2_000_000);
      expect(await newestMtimeOnDisk([join(dir, "nothing")])).toBeNull();
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});

describe("start-up lines", () => {
  test("one line per Missing or Warning check, none for OK", async () => {
    const checks = await runSetupChecks(probes({ bins: ["bun", "git", "gh", "tmux"] }));
    const lines = setupStartupLines(checks);
    expect(lines.map((l) => l.missing)).toEqual([true, false]);
    expect(lines[0]!.line).toStartWith("setup: MISSING claude-cli: claude is not on PATH (fix: curl -fsSL https://claude.ai/install.sh | bash;");
    expect(lines[1]!.line).toStartWith("setup: warning supervisor:");
    expect(setupStartupLines(await runSetupChecks(probes(supervised)))).toEqual([]);
  });
});

describe("the owner task", () => {
  const signedOut = probes({ harnesses: async () => ({ list: [] }) });

  test("a blocking Missing check raises one owner task; the next pass keeps it; a passing one clears it", async () => {
    const board = new SqliteBoard();
    const store = new OwnerTaskStore(board.db, board);
    const first = await syncSetupOwnerTask(store, await runSetupChecks(signedOut));
    expect(first.action).toBe("raised");
    expect(first.task!.title).toBe(SETUP_TASK_TITLE);
    expect(first.task!.why).toContain("A Claude account or API key");
    expect(first.task!.steps.join(" ")).toContain("/login");
    expect((await board.get(first.task!.cardId))!.status).toBe("review");
    expect((await syncSetupOwnerTask(store, await runSetupChecks(signedOut))).action).toBe("kept");
    expect(store.list("open")).toHaveLength(1);

    const cleared = await syncSetupOwnerTask(store, await runSetupChecks(probes()));
    expect(cleared.action).toBe("cleared");
    expect(store.list("open")).toHaveLength(0);
    expect((await board.get(first.task!.cardId))!.status).toBe("done");
    expect((await syncSetupOwnerTask(store, await runSetupChecks(probes()))).action).toBe("none");
  });

  test("a Missing check that doesn't block every card raises nothing", async () => {
    const board = new SqliteBoard();
    const store = new OwnerTaskStore(board.db, board);
    const checks = await runSetupChecks(probes({ bins: ["bun", "git", "gh", "tmux"] }));
    expect(checks.some((c) => c.state === "missing")).toBe(true);
    expect((await syncSetupOwnerTask(store, checks)).action).toBe("none");
  });
});

describe("GET /setup/checks", () => {
  test("needs board.read, like every read; no write route", () => {
    expect(requirementFor("GET", "/setup/checks").needs).toEqual(["board.read"]);
  });

  test("returns the list from the injected probes, a fresh pass per call, and syncs the owner task", async () => {
    const board = new SqliteBoard();
    let signedIn = false;
    let passes = 0;
    const p = probes({
      harnesses: async () => {
        passes++;
        return { list: signedIn ? [{ id: "claude", tool: "claude-cli", enabled: true }] : [] };
      },
      agents: async () => ({ list: [] }),
    });
    const app = createApp(board, Registry.from([]), undefined, { harnesses: HarnessPool.from([]), setupProbes: p });
    const get = () => app(new Request("http://x/setup/checks"));
    const r = await get();
    expect(r.status).toBe(200);
    const list = (await r.json()) as SetupCheck[];
    expect(list.map((c) => c.id)).toEqual([...SETUP_CHECK_IDS]);
    expect(list.find((c) => c.id === "claude-account")!.state).toBe("missing");
    const store = new OwnerTaskStore(board.db, board);
    expect(store.list("open").map((t) => t.title)).toEqual([SETUP_TASK_TITLE]);

    signedIn = true;
    const again = (await (await get()).json()) as SetupCheck[];
    expect(again.find((c) => c.id === "claude-account")!.state).toBe("ok");
    expect(passes).toBe(2);
    expect(store.list("open")).toHaveLength(0);
  });

  test("the sandbox line is the verdict write-tier Bash runs under, not a fresh probe", async () => {
    const board = new SqliteBoard();
    let probed = 0;
    // A fresh probe would say "on" (socat installed since start-up); the
    // board still runs with the start-up verdict until a restart.
    const p = probes({
      sandbox: async () => {
        probed++;
        return { state: "on", problems: [] };
      },
    });
    const writeSandbox = { state: "unavailable" as const, problems: ["socat is not installed"], codes: ["no-socat" as const] };
    const app = createApp(board, Registry.from([]), undefined, { harnesses: HarnessPool.from([]), setupProbes: p, writeSandbox });
    for (let i = 0; i < 2; i++) {
      const list = (await (await app(new Request("http://x/setup/checks"))).json()) as SetupCheck[];
      expect(list.find((c) => c.id === "sandbox")).toMatchObject({ state: "warning", detail: "unavailable: socat is not installed" });
    }
    expect(probed).toBe(0);
    // With no start-up verdict (tests, tools), the given probe is used.
    const plain = createApp(new SqliteBoard(), Registry.from([]), undefined, { harnesses: HarnessPool.from([]), setupProbes: p });
    const list = (await (await plain(new Request("http://x/setup/checks"))).json()) as SetupCheck[];
    expect(list.find((c) => c.id === "sandbox")!.state).toBe("ok");
  });

  test("two passes at once raise one owner task", async () => {
    const board = new SqliteBoard();
    const store = new OwnerTaskStore(board.db, board);
    const checks = await runSetupChecks(probes({ harnesses: async () => ({ list: [] }) }));
    const [a, b] = await Promise.all([syncSetupOwnerTask(store, checks), syncSetupOwnerTask(new OwnerTaskStore(board.db, board), checks)]);
    expect([a.action, b.action].sort()).toEqual(["kept", "raised"]);
    expect(store.list("open").filter((t) => t.title === SETUP_TASK_TITLE)).toHaveLength(1);
  });
});

describe("WISSEL_WRITE_SANDBOX", () => {
  test("0, false and off turn the sandbox off; anything else leaves it on", async () => {
    for (const v of ["0", "false", "off"]) expect(writeSandboxTurnedOff({ WISSEL_WRITE_SANDBOX: v })).toBe(true);
    for (const v of [undefined, "", "1", "on", "true"]) expect(writeSandboxTurnedOff({ WISSEL_WRITE_SANDBOX: v })).toBe(false);
    // realSetupProbes' fresh probe reads it from the given env, not this process's.
    const p = realSetupProbes({ root: "/nonexistent", env: { WISSEL_WRITE_SANDBOX: "off", PATH: "" }, home: "/nonexistent-home" });
    expect((await p.sandbox()).state).toBe("off");
  });
});

describe("Setup > Checks renderers", () => {
  const list: SetupCheck[] = [
    { id: "gh", label: "GitHub CLI", state: "warning", detail: "gh is not on PATH", fix: ["gh auth login"], needs: "PR delivery" },
    { id: "bun", label: "Bun", state: "ok", detail: "bun 1.4.3" },
    { id: "claude-cli", label: "Claude Code", state: "missing", detail: "claude is not on PATH", fix: ["curl x | bash"] },
  ];

  test("groups Missing, Warning, OK, each row with its id, state and fix", () => {
    const html = checksHtml(list);
    expect(html.indexOf('data-check-group="missing"')).toBeLessThan(html.indexOf('data-check-group="warning"'));
    expect(html.indexOf('data-check-group="warning"')).toBeLessThan(html.indexOf('data-check-group="ok"'));
    expect(html).toContain('data-check-id="gh" data-state="warning"');
    expect(html).toContain("<code>gh auth login</code>");
    expect(html).toContain("Needed for: PR delivery");
    // An OK line shows no fix.
    expect(checkRowHtml({ ...list[1]!, fix: ["nope"] })).not.toContain("nope");
    expect(checksHtml([])).toBe("");
  });

  test("every value is escaped", () => {
    const html = checkRowHtml({ id: '"x', label: "<img src=x onerror=alert(1)>", state: "missing", detail: "<script>d</script>", fix: ["<b>f</b>"], needs: "<i>n</i>" });
    expect(html).not.toContain("<img");
    expect(html).not.toContain("<script>");
    expect(html).not.toContain("<b>");
    expect(html).not.toContain("<i>");
    expect(html).toContain('data-check-id="&quot;x"');
  });

  test("the summary line", () => {
    expect(checksSummary(list)).toBe("1 missing, 1 warning: Wissel can't do its job until the missing ones are fixed.");
    expect(checksSummary([list[1]!])).toBe("Every check is OK.");
    expect(checksSummary([list[0]!, list[0]!])).toBe("2 warnings.");
  });
});
