// The spike for docs/SDD-coordinator-session.md §7 card 1: does one
// `claude -p --input-format stream-json --output-format stream-json
// --verbose` process take several turns with stdin held open, and does
// `--resume <sessionId>` bring the conversation back?
//
//   bun scripts/spike-coordinator-session.ts             # the real CLI (spends a little)
//   bun scripts/spike-coordinator-session.ts --stand-in  # test/fixtures/claude-stream/claude
//
// Run it from a folder claude trusts. It prints the CLI version, each
// turn's reply and session id, and PASS or FAIL per check. Record the
// version in the PR and beside the spawn in src/services/coordinator-session.ts.
import { join } from "node:path";
import { spawnSessionProcess, type SessionProcess } from "../src/services/coordinator-session.ts";
import { remoteControlRequestLine, userTurnLine } from "../src/executors/claude-cli.ts";

const standIn = process.argv.includes("--stand-in");
const claude = standIn ? [process.execPath, join(import.meta.dir, "..", "test", "fixtures", "claude-stream", "claude")] : ["claude"];
const FLAGS = ["-p", "--input-format", "stream-json", "--output-format", "stream-json", "--verbose"];

async function version(): Promise<string> {
  if (standIn) return "stand-in";
  const p = Bun.spawn(["claude", "--version"], { stdout: "pipe", stderr: "pipe" });
  return (await new Response(p.stdout).text()).trim();
}

interface Result {
  session_id?: string;
  result?: string;
  is_error?: boolean;
}

function open(extra: string[]): { proc: SessionProcess; next: () => Promise<Result>; remote: Promise<string> } {
  const results: Result[] = [];
  const waiters: ((r: Result) => void)[] = [];
  let remoteResolve: (s: string) => void = () => {};
  const remote = new Promise<string>((r) => (remoteResolve = r));
  const proc = spawnSessionProcess([...claude, ...FLAGS, ...extra], {
    cwd: process.cwd(),
    env: { ANTHROPIC_API_KEY: "", ANTHROPIC_AUTH_TOKEN: "" },
    onLine: (msg) => {
      const m = msg as { type?: string; response?: { subtype?: string; error?: string; response?: { session_url?: string } } } & Result;
      if (m.type === "control_response") remoteResolve(m.response?.response?.session_url ?? `refused: ${m.response?.error ?? "?"}`);
      if (m.type !== "result") return;
      const w = waiters.shift();
      if (w) w(m);
      else results.push(m);
    },
    onStderr: (t) => process.stderr.write(t),
  });
  const next = () => (results.length ? Promise.resolve(results.shift()!) : new Promise<Result>((r) => waiters.push(r)));
  return { proc, next, remote };
}

const checks: [string, boolean][] = [];
console.log(`claude version: ${await version()}`);

const a = open([]);
a.proc.write(remoteControlRequestLine("wissel spike"));
a.proc.write(userTurnLine("Remember the word PELICAN. Reply with just OK."));
const r1 = await a.next();
console.log(`turn 1 (${r1.session_id}): ${r1.result}`);
console.log(`remote control: ${await Promise.race([a.remote, Bun.sleep(15_000).then(() => "no answer in 15s")])}`);
a.proc.write(userTurnLine("What word did I ask you to remember? Reply with just the word."));
const r2 = await a.next();
console.log(`turn 2 (${r2.session_id}): ${r2.result}`);
checks.push(["two turns in one process, stdin open", !r1.is_error && !r2.is_error && r1.session_id === r2.session_id]);
checks.push(["turn 2 remembers turn 1", standIn || /pelican/i.test(r2.result ?? "")]);
a.proc.endInput();
const code = await a.proc.done;
checks.push(["exits when stdin closes", code === 0]);

const b = open(["--resume", r1.session_id ?? ""]);
b.proc.write(userTurnLine("And the word again? Reply with just the word."));
const r3 = await b.next();
console.log(`turn 3, resumed (${r3.session_id}): ${r3.result}`);
checks.push(["--resume continues the conversation", !r3.is_error && (standIn || /pelican/i.test(r3.result ?? ""))]);
b.proc.endInput();
await b.proc.done;

for (const [name, ok] of checks) console.log(`${ok ? "PASS" : "FAIL"} ${name}`);
process.exit(checks.every(([, ok]) => ok) ? 0 : 1);
