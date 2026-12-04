// The spike for docs/SDD-coordinator-tmux.md §7 card 1: does the
// interactive claude, in a tmux session on Wissel's own server, do what
// the tmux host (src/services/coordinator-tmux.ts) relies on?
//
//   bun scripts/spike-coordinator-tmux.ts             # the real CLI (spends a little)
//   bun scripts/spike-coordinator-tmux.ts --stand-in  # test/fixtures/claude-stream/claude
//
// Options:
//   --socket <name>      the tmux -L socket (default wissel-spike; the
//                        live board's is "wissel", so use that only with
//                        the board stopped or no session of its own)
//   --restart-service    also run `systemctl --user restart wissel.service`
//                        and check the tmux server outlives it (real runs)
//
// Run it from a folder claude trusts. It prints the CLI version and PASS,
// FAIL, SKIP or a finding per check:
//   1. --session-id gives the transcript path (SessionStart's
//      transcript_path ends in <id>.jsonl, and the file is there)
//   2. the four hooks (SessionStart, UserPromptSubmit, PreToolUse, Stop)
//      fire with a per-session --settings file
//   3. a bracketed paste (load-buffer, paste-buffer -p) plus Enter submits
//      exactly one turn, newlines and all
//   4. /remote-control works or not (a finding: the URL, or what it said)
//   5. the tmux server, started with systemd-run --user --scope, runs
//      outside this process's cgroup, and (with --restart-service)
//      outlives `systemctl --user restart wissel.service`
//
// ===========================================================================
// NOT YET CHECKED on the real CLI. Card runs can't call the live CLI, so
// this was run with --stand-in only. The owner's operator runs
// `bun scripts/spike-coordinator-tmux.ts --restart-service` by hand before
// card 1 merges, and records here and beside the version note in
// src/services/coordinator-tmux.ts:
//
//   claude version: ____________ (claude --version)
//   date:           ____________
//   [ ] 1. --session-id gives the transcript path
//   [ ] 2. SessionStart, UserPromptSubmit, PreToolUse and Stop fire with
//          the --settings file
//   [ ] 3. bracketed paste plus Enter submits exactly one turn
//   [ ] 4. /remote-control: works / doesn't (what it printed: ________)
//   [ ] 5. the wissel tmux server outlives
//          `systemctl --user restart wissel.service`
// ===========================================================================
import { randomUUID } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Tmux } from "../src/services/coordinator-tmux.ts";

const argv = process.argv.slice(2);
const standIn = argv.includes("--stand-in");
const restartService = argv.includes("--restart-service");
const socket = argv.includes("--socket") ? argv[argv.indexOf("--socket") + 1]! : "wissel-spike";
const claude = standIn ? [process.execPath, join(import.meta.dir, "..", "test", "fixtures", "claude-stream", "claude")] : ["claude"];
const NAME = "wissel-spike";
const HOOKS = ["SessionStart", "UserPromptSubmit", "PreToolUse", "Stop"];

if (!Tmux.available()) {
  console.log("SKIP tmux is not installed");
  process.exit(1);
}

async function version(): Promise<string> {
  if (standIn) return "stand-in";
  const p = Bun.spawn(["claude", "--version"], { stdout: "pipe", stderr: "pipe" });
  return (await new Response(p.stdout).text()).trim();
}

const dir = mkdtempSync(join(tmpdir(), "wissel-spike-tmux-"));
const hooksLog = join(dir, "hooks.jsonl");
const settings = join(dir, "settings.json");
const note = join(dir, "note.txt");
writeFileSync(note, "The note says PELICAN.\n");
writeFileSync(settings, JSON.stringify({ hooks: Object.fromEntries(HOOKS.map((e) => [e, [{ ...(e === "PreToolUse" ? { matcher: "*" } : {}), hooks: [{ type: "command", command: `cat >> '${hooksLog}'; echo >> '${hooksLog}'` }] }]])) }, null, 2));
// The stand-in's script: the pasted turn makes one tool call (PreToolUse).
const script = join(dir, "script.json");
writeFileSync(script, JSON.stringify({ turns: [{ toolCall: { name: "Read", input: { file_path: note } }, text: "OK" }] }));

type Hook = { hook_event_name: string; transcript_path?: string; prompt?: string; tool_name?: string };
const hooks = (): Hook[] => (existsSync(hooksLog) ? readFileSync(hooksLog, "utf8").split("\n").filter((l) => l.trim()).map((l) => JSON.parse(l) as Hook) : []);
async function until(cond: () => boolean | Promise<boolean>, ms: number): Promise<boolean> {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (await cond()) return true;
    await Bun.sleep(200);
  }
  return false;
}

const results: [string, "PASS" | "FAIL" | "SKIP" | "INFO", string?][] = [];
const tmux = new Tmux({ socket, log: (l) => console.log(l) });
console.log(`claude version: ${await version()}`);
console.log(`tmux socket: ${socket}; workspace: ${process.cwd()}; scratch: ${dir}`);

const sessionId = randomUUID();
const cmd = [...claude, "--session-id", sessionId, "-n", "wissel spike", "--settings", settings, "--allowedTools", "Read"];
// The stand-in keeps its session file in the scratch folder, not ~/.claude.
const env = standIn ? ["-e", `FAKE_CLAUDE_SCRIPT=${script}`, "-e", `CLAUDE_CONFIG_DIR=${join(dir, "cfg")}`] : [];
const started = await tmux.startSession(["new-session", "-d", "-s", NAME, "-x", "200", "-y", "50", "-c", process.cwd(), ...env, ...cmd, ";", "set-option", "-w", "-t", `=${NAME}:`, "remain-on-exit", "on", ";", "set-option", "-w", "-t", `=${NAME}:`, "window-size", "latest"]);
if (started.code !== 0) {
  console.log(`FAIL tmux new-session: ${started.stderr.trim()}`);
  process.exit(1);
}

try {
  // 1. The transcript path.
  await until(() => hooks().some((h) => h.hook_event_name === "SessionStart"), 60_000);
  const start = hooks().find((h) => h.hook_event_name === "SessionStart");
  console.log(`SessionStart transcript_path: ${start?.transcript_path ?? "(none)"}`);

  // 3. The paste: two lines, one turn.
  const pasted = `This is one turn in two lines.\nUse the Read tool on ${note}, then reply with just OK.`;
  await Bun.sleep(standIn ? 200 : 3000); // the TUI draws its prompt
  const ok = await tmux.pasteAndSubmit(NAME, pasted);
  await until(() => hooks().some((h) => h.hook_event_name === "Stop"), 120_000);
  await Bun.sleep(1000);
  const prompts = hooks().filter((h) => h.hook_event_name === "UserPromptSubmit");
  console.log(`UserPromptSubmit prompts: ${JSON.stringify(prompts.map((p) => p.prompt))}`);
  const transcriptThere = !!start?.transcript_path && start.transcript_path.endsWith(`${sessionId}.jsonl`) && existsSync(start.transcript_path);
  results.push(["1. --session-id gives the transcript path", transcriptThere ? "PASS" : "FAIL", start?.transcript_path]);

  // 2. The four hooks.
  const seen = new Set(hooks().map((h) => h.hook_event_name));
  results.push(["2. the four hooks fire with the --settings file", HOOKS.every((h) => seen.has(h)) ? "PASS" : "FAIL", `seen: ${[...seen].join(", ")}`]);
  results.push(["3. a bracketed paste plus Enter submits exactly one turn", ok && prompts.length === 1 && /two lines/.test(prompts[0]?.prompt ?? "") && /reply with just OK/.test(prompts[0]?.prompt ?? "") ? "PASS" : "FAIL", `${prompts.length} turn(s)`]);

  // 4. /remote-control: a finding either way.
  await tmux.typeAndSubmit(NAME, "/remote-control");
  await until(async () => /https:\/\/claude\.ai\/code\/\S+/.test(await tmux.capture(NAME, 200)), 20_000);
  const screen = await tmux.capture(NAME, 200);
  const url = screen.match(/https:\/\/claude\.ai\/code\/\S+/)?.[0];
  const said = screen.split("\n").map((l) => l.trim()).filter((l) => /remote/i.test(l)).slice(-3).join(" | ");
  results.push(["4. /remote-control", "INFO", url ? `works: ${url}` : `no session URL; the pane said: ${said || "(nothing about it)"}`]);
  await tmux.run(["send-keys", "-t", `=${NAME}:`, "Escape"]);

  // 5. The server outside this cgroup, and outliving a service restart.
  const pid = (await tmux.run(["display-message", "-p", "#{pid}"])).stdout.trim();
  const cgroupOf = (p: string) => {
    try {
      return readFileSync(`/proc/${p}/cgroup`, "utf8").trim();
    } catch {
      return "";
    }
  };
  const serverCgroup = cgroupOf(pid);
  const ownCgroup = cgroupOf(String(process.pid));
  console.log(`tmux server pid ${pid}: ${serverCgroup || "(unknown)"}; this process: ${ownCgroup || "(unknown)"}`);
  if (!serverCgroup || !ownCgroup) results.push(["5a. the tmux server has its own cgroup", "SKIP", "no /proc cgroup here"]);
  else results.push(["5a. the tmux server has its own cgroup", serverCgroup !== ownCgroup && /wissel-tmux/.test(serverCgroup) ? "PASS" : "FAIL", serverCgroup]);
  if (restartService) {
    const r = Bun.spawnSync(["systemctl", "--user", "restart", "wissel.service"]);
    await Bun.sleep(3000);
    results.push(["5b. the tmux server outlives systemctl --user restart wissel.service", r.exitCode === 0 && (await tmux.hasSession(NAME)) ? "PASS" : "FAIL", r.exitCode === 0 ? undefined : r.stderr.toString().trim()]);
  } else results.push(["5b. the tmux server outlives systemctl --user restart wissel.service", "SKIP", "run with --restart-service"]);
} finally {
  await tmux.typeAndSubmit(NAME, "/exit");
  await until(async () => !(await tmux.hasSession(NAME)) || (await tmux.pane(NAME))?.dead === true, 10_000);
  await tmux.killSession(NAME);
  // The spike's own server goes; the board's "wissel" one keeps its sessions.
  if (socket !== "wissel") await tmux.killServer();
}

for (const [name, verdict, detail] of results) console.log(`${verdict} ${name}${detail ? ` (${detail})` : ""}`);
process.exit(results.every(([, v]) => v !== "FAIL") ? 0 : 1);
