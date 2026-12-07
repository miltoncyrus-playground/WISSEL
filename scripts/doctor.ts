/**
 * `bun run doctor`: the setup checks (docs/SDD-first-users.md §3.2) on
 * the command line. It prints the list grouped by state (Missing, then
 * Warning, then OK), each line with what was found and the commands that
 * fix it, and exits 1 when any line is Missing.
 *
 * It needs no running board: it reads this checkout and this machine
 * directly, with the environment it is run with (so run it with the
 * same WISSEL_* settings the board uses).
 */
import { resolve } from "node:path";
import { realSetupProbes, runSetupChecks, type SetupCheck, type SetupCheckState, type SetupProbes } from "../src/services/setup-checks.ts";

const GROUPS: { state: SetupCheckState; title: string; mark: string }[] = [
  { state: "missing", title: "Missing", mark: "x" },
  { state: "warning", title: "Warning", mark: "!" },
  { state: "ok", title: "OK", mark: "ok" },
];

/** The doctor's report, grouped by state. */
export function formatDoctor(checks: SetupCheck[]): string {
  const out: string[] = [];
  for (const g of GROUPS) {
    const lines = checks.filter((c) => c.state === g.state);
    if (lines.length === 0) continue;
    out.push(`${g.title} (${lines.length})`);
    for (const c of lines) {
      out.push(`  [${g.mark}] ${c.id}: ${c.label}`);
      out.push(`      ${c.detail}`);
      if (c.state !== "ok" && c.needs) out.push(`      needed for: ${c.needs}`);
      if (c.state !== "ok") for (const [i, f] of (c.fix ?? []).entries()) out.push(`      ${i === 0 ? "fix: " : "     "}${f}`);
    }
    out.push("");
  }
  const missing = checks.filter((c) => c.state === "missing").length;
  out.push(missing ? `${missing} missing: Wissel can't do its job until ${missing === 1 ? "it is" : "they are"} fixed.` : "Nothing missing.");
  return out.join("\n");
}

/** 1 when any line is Missing, else 0. */
export function doctorExitCode(checks: SetupCheck[]): number {
  return checks.some((c) => c.state === "missing") ? 1 : 0;
}

/** Runs the checks, prints the report, returns the exit code. */
export async function runDoctor(probes: SetupProbes, write: (text: string) => void = (t) => console.log(t)): Promise<number> {
  const checks = await runSetupChecks(probes);
  write(formatDoctor(checks));
  return doctorExitCode(checks);
}

if (import.meta.main) {
  process.exit(await runDoctor(realSetupProbes({ root: resolve(import.meta.dir, "..") })));
}
