import { expect, test } from "bun:test";
import { probeSandbox, SANDBOX_EXEC, SEATBELT_CHECK, type SandboxProbes } from "../src/executors/sandbox.ts";

// docs/SDD-first-users.md §3.4, §5, card F4: the macOS (Seatbelt) probe,
// run on any host with platform "darwin" and every probe faked. The
// Linux (bubblewrap) probe's tests are in test/write-sandbox.test.ts.

function darwin(opts: { exists?: boolean; exit?: number } = {}): SandboxProbes & { ran: string[][]; looked: string[] } {
  const ran: string[][] = [];
  const looked: string[] = [];
  return {
    platform: "darwin",
    // macOS needs none of these: a Mac without them is still on.
    which: () => null,
    readFile: async () => null,
    exists: (path) => {
      looked.push(path);
      return opts.exists ?? true;
    },
    run: async (cmd) => {
      ran.push(cmd);
      return opts.exit ?? 0;
    },
    ran,
    looked,
  };
}

test("darwin: available when /usr/bin/sandbox-exec exists and a one-line profile runs, with no bubblewrap, socat or AppArmor", async () => {
  const p = darwin();
  expect(await probeSandbox(p)).toEqual({ state: "on", problems: [] });
  expect(p.looked).toEqual(["/usr/bin/sandbox-exec"]);
  expect(p.ran).toEqual([["/usr/bin/sandbox-exec", "-p", "(version 1)(allow default)", "/usr/bin/true"]]);
  expect(SEATBELT_CHECK[0]).toBe(SANDBOX_EXEC);
});

test("darwin: unavailable when /usr/bin/sandbox-exec is missing, and nothing is run", async () => {
  const p = darwin({ exists: false });
  const status = await probeSandbox(p);
  expect(status.state).toBe("unavailable");
  expect(status.codes).toEqual(["no-sandbox-exec"]);
  expect(status.problems).toHaveLength(1);
  expect(status.problems[0]).toContain("/usr/bin/sandbox-exec is missing");
  expect(p.ran).toEqual([]);
});

test("darwin: unavailable when the profile doesn't run, with its exit code", async () => {
  expect(await probeSandbox(darwin({ exit: 71 }))).toEqual({ state: "unavailable", problems: ["sandbox-exec can't apply a profile here (exit 71)"], codes: ["seatbelt-failed"] });
  // A spawn that fails outright (realProbes.run returns -1).
  expect((await probeSandbox(darwin({ exit: -1 }))).codes).toEqual(["seatbelt-failed"]);
});

test("darwin: WISSEL_WRITE_SANDBOX=off skips the probe", async () => {
  const p = darwin();
  expect((await probeSandbox(p, true)).state).toBe("off");
  expect(p.looked).toEqual([]);
  expect(p.ran).toEqual([]);
});
