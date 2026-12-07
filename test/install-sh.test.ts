import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// scripts/install.sh (docs/SDD-first-users.md §3.3). Its end-to-end test is
// the fresh-clone CI job; these run it against a fake checkout with a temp
// HOME and stand-ins for bun, git, systemctl, launchctl, uname and id on a
// PATH that holds nothing else, so they never touch the real home folder,
// the real services or the network. macOS is the same run with uname
// answering Darwin.

const root = join(import.meta.dir, "..");
const INSTALLER = join(root, "scripts", "install.sh");
const UNIT = join(root, "ops", "systemd", "wissel.service");
const PLIST = join(root, "ops", "launchd", "dev.wissel.board.plist");

let work: string;
let home: string;
let checkout: string;
let bin: string;
let callLog: string;

/** A stand-in that logs `name args` (and where it ran) to the call log. */
function stub(name: string, body = ""): void {
  const file = join(bin, name);
  writeFileSync(file, `#!/bin/sh\nprintf '%s\\n' "${name} $* @ $(pwd)" >> "$STUB_LOG"\n${body}\n`);
  chmodSync(file, 0o755);
}

/** A fake Wissel checkout: package.json, the installer and both templates. */
function makeCheckout(dir: string): void {
  mkdirSync(join(dir, "scripts"), { recursive: true });
  mkdirSync(join(dir, "ops", "systemd"), { recursive: true });
  mkdirSync(join(dir, "ops", "launchd"), { recursive: true });
  writeFileSync(join(dir, "package.json"), '{\n  "name": "wissel",\n  "private": true\n}\n');
  cpSync(INSTALLER, join(dir, "scripts", "install.sh"));
  cpSync(UNIT, join(dir, "ops", "systemd", "wissel.service"));
  cpSync(PLIST, join(dir, "ops", "launchd", "dev.wissel.board.plist"));
}

beforeEach(() => {
  work = realpathSync(mkdtempSync(join(tmpdir(), "wissel-install-test-")));
  home = join(work, "home");
  checkout = join(work, "wissel");
  bin = join(work, "bin");
  callLog = join(work, "calls.log");
  mkdirSync(home);
  mkdirSync(bin);
  writeFileSync(callLog, "");
  makeCheckout(checkout);
  // The real tools the script uses, and nothing else.
  for (const tool of ["sh", "sed", "grep", "mkdir", "ls", "dirname", "rmdir", "cat", "cp"]) {
    const real = Bun.which(tool);
    if (!real) throw new Error(`${tool} not found`);
    symlinkSync(real, join(bin, tool));
  }
  stub("bun", 'if [ "$1 $2" = "run doctor" ]; then echo "[x] claude-cli: claude is not on PATH"; exit "${STUB_DOCTOR_EXIT:-0}"; fi');
  stub("uname", 'echo "${STUB_UNAME:-Linux}"');
  stub("id", "echo 501");
  stub("systemctl");
  stub("launchctl");
  stub("git", 'if [ "$1" = clone ]; then cp -R "$STUB_CLONE_SRC" "$3"; fi');
});

afterEach(() => {
  rmSync(work, { recursive: true, force: true });
});

function runInstaller(
  args: string[],
  opts: { env?: Record<string, string>; noBun?: boolean; piped?: boolean; cwd?: string } = {},
) {
  if (opts.noBun) rmSync(join(bin, "bun"));
  const env = { PATH: bin, HOME: home, STUB_LOG: callLog, ...opts.env };
  const proc = opts.piped
    ? Bun.spawnSync([join(bin, "sh"), "-s", "--", ...args], { cwd: opts.cwd ?? work, env, stdin: readFileSync(INSTALLER) })
    : Bun.spawnSync([join(bin, "sh"), "scripts/install.sh", ...args], { cwd: opts.cwd ?? checkout, env });
  return {
    code: proc.exitCode,
    out: proc.stdout.toString() + proc.stderr.toString(),
    calls: readFileSync(callLog, "utf8").trim().split("\n").filter(Boolean),
  };
}

describe("install.sh", () => {
  test("parses as POSIX sh and never runs sudo", () => {
    const syntax = Bun.spawnSync(["sh", "-n", INSTALLER]);
    expect(syntax.exitCode).toBe(0);
    const code = readFileSync(INSTALLER, "utf8")
      .split("\n")
      .filter((l) => !l.trim().startsWith("#") && !/^\s*say /.test(l));
    expect(code.filter((l) => /\bsudo\b/.test(l))).toEqual([]);
  });

  test("without bun, prints the bun.sh install line and stops", () => {
    const r = runInstaller([], { noBun: true });
    expect(r.code).toBe(1);
    expect(r.out).toContain("curl -fsSL https://bun.sh/install | bash");
    expect(r.calls).toEqual([]);
  });

  test("finds bun in ~/.bun/bin when the shell's PATH doesn't have it yet", () => {
    mkdirSync(join(home, ".bun", "bin"), { recursive: true });
    cpSync(join(bin, "bun"), join(home, ".bun", "bin", "bun"));
    const r = runInstaller(["--no-service"], { noBun: true });
    expect(r.code).toBe(0);
    expect(r.calls).toContain(`bun run setup @ ${checkout}`);
  });

  test("from a checkout: setup, then doctor, goes on when lines are Missing, no service", () => {
    const r = runInstaller(["--no-service"], { env: { STUB_DOCTOR_EXIT: "1" } });
    expect(r.code).toBe(0);
    expect(r.calls).toEqual([`bun run setup @ ${checkout}`, `bun run doctor @ ${checkout}`]);
    expect(r.out).toContain("[x] claude-cli");
    expect(r.out).toContain("Some lines above are Missing");
    expect(r.out).toContain("bun run serve:supervised");
    expect(r.out).toContain(`sh "${checkout}/scripts/install.sh" --service`);
    expect(r.out).toContain("The board: http://127.0.0.1:8787/");
    expect(existsSync(join(home, ".config"))).toBe(false);
    expect(existsSync(join(home, "Library"))).toBe(false);
  });

  test("no flag means no service", () => {
    const r = runInstaller([]);
    expect(r.code).toBe(0);
    expect(r.calls.some((c) => c.startsWith("systemctl") || c.startsWith("launchctl"))).toBe(false);
  });

  test("the board URL follows WISSEL_PORT", () => {
    const r = runInstaller([], { env: { WISSEL_PORT: "9100" } });
    expect(r.out).toContain("The board: http://127.0.0.1:9100/");
  });

  test("stops when bun run setup fails", () => {
    stub("bun", 'if [ "$2" = setup ]; then exit 3; fi');
    const r = runInstaller([]);
    expect(r.code).toBe(1);
    expect(r.out).toContain("bun run setup failed");
    expect(r.calls).toEqual([`bun run setup @ ${checkout}`]);
  });

  test("--service on Linux: writes the systemd user unit from the template and starts it", () => {
    const r = runInstaller(["--service"]);
    expect(r.code).toBe(0);
    const unit = readFileSync(join(home, ".config", "systemd", "user", "wissel.service"), "utf8");
    expect(unit).toContain(`WorkingDirectory=${checkout}\n`);
    expect(unit).toContain(`ExecStart="${join(bin, "bun")}" run serve\n`);
    expect(unit).toContain(`Environment="PATH=${bin}"\n`);
    expect(unit).not.toContain("__");
    expect(r.calls.filter((c) => c.startsWith("systemctl"))).toEqual([
      `systemctl --user daemon-reload @ ${checkout}`,
      `systemctl --user enable wissel.service @ ${checkout}`,
      `systemctl --user restart wissel.service @ ${checkout}`,
    ]);
    expect(r.out).toContain("Started the wissel user service.");
    expect(r.out).toContain("The board: http://127.0.0.1:8787/");
  });

  test("--service on Linux when systemctl --user fails: the unit stays, and it says how to start by hand", () => {
    stub("systemctl", "exit 1");
    const r = runInstaller(["--service"]);
    expect(r.code).toBe(0);
    expect(existsSync(join(home, ".config", "systemd", "user", "wissel.service"))).toBe(true);
    expect(r.out).toContain("systemctl --user daemon-reload && systemctl --user enable --now wissel");
    expect(r.out).toContain("bun run serve:supervised");
  });

  test("--service on macOS: writes the launchd agent from the template and loads it", () => {
    const r = runInstaller(["--service"], { env: { STUB_UNAME: "Darwin" } });
    expect(r.code).toBe(0);
    const plist = readFileSync(join(home, "Library", "LaunchAgents", "dev.wissel.board.plist"), "utf8");
    expect(plist).toContain(`<string>${join(bin, "bun")}</string>`);
    expect(plist).toContain(`<string>${checkout}</string>`);
    expect(plist).toContain(`<string>${home}/Library/Logs/wissel-board.log</string>`);
    expect(plist).not.toContain("__");
    expect(existsSync(join(home, "Library", "Logs"))).toBe(true);
    expect(r.calls.filter((c) => c.startsWith("launchctl"))).toEqual([
      `launchctl bootout gui/501/dev.wissel.board @ ${checkout}`,
      `launchctl bootstrap gui/501 ${home}/Library/LaunchAgents/dev.wissel.board.plist @ ${checkout}`,
    ]);
    expect(r.calls.some((c) => c.startsWith("systemctl"))).toBe(false);
    expect(existsSync(join(home, ".config"))).toBe(false);
  });

  test("fills in paths with sed and XML special characters intact", () => {
    const odd = join(work, "odd & co|x");
    makeCheckout(odd);
    const r = runInstaller(["--service"], { cwd: odd, env: { STUB_UNAME: "Darwin" } });
    expect(r.code).toBe(0);
    const plist = readFileSync(join(home, "Library", "LaunchAgents", "dev.wissel.board.plist"), "utf8");
    expect(plist).toContain(`<string>${work}/odd &amp; co|x</string>`);
  });

  test("piped (curl | sh): clones to ~/wissel, then installs there", () => {
    const r = runInstaller(["--no-service"], { piped: true, env: { STUB_CLONE_SRC: checkout } });
    expect(r.code).toBe(0);
    const target = join(home, "wissel");
    expect(r.calls[0]).toBe(`git clone https://github.com/miltoncyrus-playground/WISSEL.git ${target} @ ${work}`);
    expect(r.calls.slice(1)).toEqual([`bun run setup @ ${target}`, `bun run doctor @ ${target}`]);
  });

  test("piped with --dir: clones there; an existing checkout is used as it is", () => {
    const target = join(work, "elsewhere");
    let r = runInstaller(["--dir", target], { piped: true, env: { STUB_CLONE_SRC: checkout } });
    expect(r.code).toBe(0);
    expect(r.calls[0]).toStartWith(`git clone https://github.com/miltoncyrus-playground/WISSEL.git ${target}`);
    writeFileSync(callLog, "");
    r = runInstaller([`--dir=${target}`], { piped: true });
    expect(r.code).toBe(0);
    expect(r.calls).toEqual([`bun run setup @ ${target}`, `bun run doctor @ ${target}`]);
  });

  test("refuses a --dir that exists and isn't a checkout", () => {
    const other = join(work, "other");
    mkdirSync(other);
    writeFileSync(join(other, "notes.txt"), "mine\n");
    const r = runInstaller(["--dir", other], { piped: true });
    expect(r.code).toBe(1);
    expect(r.out).toContain("isn't a Wissel checkout");
    expect(r.calls).toEqual([]);
  });

  test("rejects an unknown option", () => {
    const r = runInstaller(["--frobnicate"]);
    expect(r.code).toBe(1);
    expect(r.out).toContain("unknown option: --frobnicate");
  });
});

describe("ops/systemd/wissel.service", () => {
  test("restarts on failure and on exit 75, and kills only the board", () => {
    const unit = readFileSync(UNIT, "utf8");
    for (const line of ["Restart=on-failure", "RestartForceExitStatus=75", "KillMode=process", "Environment=WISSEL_SUPERVISOR=systemd", "WantedBy=default.target"]) {
      expect(unit).toContain(`\n${line}\n`);
    }
    expect(unit).toContain("WorkingDirectory=__WISSEL_DIR__");
    expect(unit).toContain('ExecStart="__BUN__" run serve');
  });
});
