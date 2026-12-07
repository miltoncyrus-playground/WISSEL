// The interactive mode of the stand-in claude (docs/SDD-coordinator-tmux.md
// §6): what the tmux host runs in a pane, so tests drive a real tmux
// server with no model behind it. `claude` without -p comes here.
//
// - Reads keys from its TTY in raw mode and prints a "> " prompt. It turns
//   on bracketed paste, so a `paste-buffer -p` arrives between ESC[200~
//   and ESC[201~: newlines inside it stay in the prompt, and only an Enter
//   outside it submits. Each submitted prompt is one turn.
// - --session-id <id> starts a session, --resume <id> continues one. The
//   session JSONL goes where claude keeps it:
//   <CLAUDE_CONFIG_DIR or ~/.claude>/projects/<cwd, non-alphanumerics as
//   "-">/<id>.jsonl, a user and an assistant line per turn.
// - Runs the command hooks of the --settings file, with claude's hook
//   input on stdin: SessionStart (source startup or resume),
//   UserPromptSubmit (prompt), PreToolUse (a turn's toolCall), Stop. A
//   PreToolUse hook that exits 2 or answers permissionDecision "deny"
//   keeps the tool from running, as claude does; the reason goes in the
//   tool_result.
// - FAKE_CLAUDE_LOG also gets {event:"hook", hook, status, stdout} per hook
//   command, and {event:"tool-denied", tool, reason} or
//   {event:"tool-ran", tool} per tool call.
// - A prompt given as the last argument is the first turn.
// - /exit exits 0. /remote-control prints a session URL, or that it's not
//   available (script.remoteControl "refuse").
// - FAKE_CLAUDE_LOG gets {event:"spawn", argv}, {event:"env", WISSEL_TOKEN,
//   WISSEL_WORKSTREAM_ID, ANTHROPIC_API_KEY} and one {event:"input", text,
//   pasted} per submitted prompt.
//
// It pins what the tmux host relies on; the real CLI's behaviour is what
// scripts/spike-coordinator-tmux.ts checks.
import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { appendFileSync, mkdirSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";

export interface InteractiveTurn {
  text?: string;
  toolCall?: { name: string; input: unknown; result?: unknown };
  delayMs?: number;
  crash?: boolean;
  costUsd?: number;
  inputTokens?: number;
  outputTokens?: number;
}

export interface InteractiveScript {
  sessionId?: string;
  remoteControl?: "ok" | "refuse" | "silent";
  untrusted?: boolean;
  crashOnStart?: boolean;
  /** The model the session JSONL's assistant lines name. Default "stand-in"
   *  (no price, so no spend). */
  model?: string;
  turns?: InteractiveTurn[];
}

/** claude's flags that take a value; anything else not a flag is the prompt. */
const VALUE_FLAGS = new Set(["--session-id", "--resume", "-r", "-n", "--name", "--settings", "--mcp-config", "--allowedTools", "--allowed-tools", "--append-system-prompt-file", "--append-system-prompt", "--model", "--permission-mode", "--add-dir"]);

export async function runInteractive(argv: string[], script: InteractiveScript, log: (entry: Record<string, unknown>) => void): Promise<never> {
  const valueOf = (flag: string) => {
    const i = argv.indexOf(flag);
    return i >= 0 ? argv[i + 1] : undefined;
  };
  const positional: string[] = [];
  for (let i = 0; i < argv.length; i++) {
    if (VALUE_FLAGS.has(argv[i]!)) i++;
    else if (!argv[i]!.startsWith("-")) positional.push(argv[i]!);
  }
  const resumeId = valueOf("--resume");
  const sessionId = resumeId ?? valueOf("--session-id") ?? script.sessionId ?? randomUUID();
  const settingsPath = valueOf("--settings");
  const hooks = (settingsPath ? ((JSON.parse(readFileSync(settingsPath, "utf8")) as { hooks?: Record<string, { matcher?: string; hooks?: { type: string; command: string }[] }[]> }).hooks ?? {}) : {}) as Record<string, { matcher?: string; hooks?: { type: string; command: string }[] }[]>;
  const cwd = process.cwd();
  const transcriptPath = join(process.env.CLAUDE_CONFIG_DIR ?? join(homedir(), ".claude"), "projects", cwd.replace(/[^a-zA-Z0-9]/g, "-"), `${sessionId}.jsonl`);
  mkdirSync(dirname(transcriptPath), { recursive: true });

  // What the pane's env holds, so a test sees the token came in with -e.
  log({ event: "env", WISSEL_TOKEN: process.env.WISSEL_TOKEN ?? null, WISSEL_WORKSTREAM_ID: process.env.WISSEL_WORKSTREAM_ID ?? null, ANTHROPIC_API_KEY: process.env.ANTHROPIC_API_KEY ?? null, ENABLE_TOOL_SEARCH: process.env.ENABLE_TOOL_SEARCH ?? null });
  const write = (s: string) => process.stdout.write(s);
  const say = (s: string) => write(`${s.replace(/\n/g, "\r\n")}\r\n`);

  if (script.untrusted) {
    say(`Do you trust the files in this folder? ${cwd}\nThis workspace has not been trusted. Run Claude Code interactively here once and accept the trust dialog.`);
    process.exit(1);
  }
  if (script.crashOnStart) {
    say("stand-in: crashing on start");
    process.exit(3);
  }

  /** Runs the event's command hooks. Returns the first denial, as claude
   *  reads one: exit 2 (stderr is the reason) or a PreToolUse
   *  permissionDecision "deny" on stdout. */
  const runHook = (event: string, extra: Record<string, unknown> = {}, tool?: string): { denied: string } | undefined => {
    const input = JSON.stringify({ session_id: sessionId, transcript_path: transcriptPath, cwd, hook_event_name: event, ...extra });
    let denial: { denied: string } | undefined;
    for (const group of hooks[event] ?? []) {
      if (tool && group.matcher && group.matcher !== "*" && !new RegExp(`^(${group.matcher})$`).test(tool)) continue;
      for (const h of group.hooks ?? []) {
        if (h.type !== "command") continue;
        const r = spawnSync("sh", ["-c", h.command], { input, env: process.env, stdio: ["pipe", "pipe", "pipe"], encoding: "utf8" });
        log({ event: "hook", hook: event, status: r.status, stdout: r.stdout });
        if (r.status === 2) denial ??= { denied: r.stderr.trim() };
        else if (r.status === 0 && r.stdout.trim().startsWith("{")) {
          try {
            const out = JSON.parse(r.stdout) as { hookSpecificOutput?: { permissionDecision?: string; permissionDecisionReason?: string } };
            if (out.hookSpecificOutput?.permissionDecision === "deny") denial ??= { denied: out.hookSpecificOutput.permissionDecisionReason ?? "" };
          } catch {
            // not JSON: plain output, as claude takes it
          }
        }
      }
    }
    return denial;
  };
  const entry = (e: Record<string, unknown>) => appendFileSync(transcriptPath, `${JSON.stringify({ sessionId, cwd, uuid: randomUUID(), timestamp: new Date().toISOString(), ...e })}\n`);

  let turnIndex = 0;
  let totalCost = 0;
  const prompt = (): void => void write("> ");

  const answer = async (text: string, pasted: boolean) => {
    const trimmed = text.trim();
    if (!trimmed) return prompt();
    log({ event: "input", text, pasted });
    if (trimmed === "/exit") {
      say("Goodbye.");
      process.exit(0);
    }
    if (trimmed === "/remote-control") {
      const mode = script.remoteControl ?? "ok";
      if (mode === "ok") say(`Remote Control active: https://claude.ai/code/${sessionId}`);
      else if (mode === "refuse") say("Remote Control is not available on this account");
      return prompt();
    }
    const n = ++turnIndex;
    const turn = script.turns?.[n - 1] ?? {};
    runHook("UserPromptSubmit", { prompt: text });
    entry({ type: "user", message: { role: "user", content: text } });
    if (turn.delayMs) await Bun.sleep(turn.delayMs);
    if (turn.crash) {
      say(`stand-in: crashing on turn ${n}`);
      process.exit(2);
    }
    if (turn.toolCall) {
      const denial = runHook("PreToolUse", { tool_name: turn.toolCall.name, tool_input: turn.toolCall.input }, turn.toolCall.name);
      const id = `toolu_${n}`;
      entry({ type: "assistant", message: { id: `msg_${n}_tool`, role: "assistant", model: script.model ?? "stand-in", content: [{ type: "tool_use", id, name: turn.toolCall.name, input: turn.toolCall.input }] } });
      if (denial) {
        // Denied by a hook: the tool doesn't run, the model sees the reason.
        log({ event: "tool-denied", tool: turn.toolCall.name, reason: denial.denied });
        say(`  ⎿ ${turn.toolCall.name} denied: ${denial.denied}`);
        entry({ type: "user", message: { role: "user", content: [{ type: "tool_result", tool_use_id: id, is_error: true, content: denial.denied }] } });
      } else {
        log({ event: "tool-ran", tool: turn.toolCall.name });
        const r = turn.toolCall.result ?? "ok";
        entry({ type: "user", message: { role: "user", content: [{ type: "tool_result", tool_use_id: id, content: typeof r === "string" ? r : JSON.stringify(r) }] } });
      }
    }
    const reply = turn.text ?? `reply ${n}: ${text.replace(/\s+/g, " ").slice(0, 80)}`;
    totalCost += turn.costUsd ?? 0.01;
    entry({ type: "assistant", message: { id: `msg_${n}`, role: "assistant", model: script.model ?? "stand-in", content: [{ type: "text", text: reply }], usage: { input_tokens: turn.inputTokens ?? 1000 * n, cache_read_input_tokens: 0, cache_creation_input_tokens: 0, output_tokens: turn.outputTokens ?? 50 } } });
    say(`● ${reply}`);
    runHook("Stop", { stop_hook_active: false });
    prompt();
  };

  let chain: Promise<void> = Promise.resolve();
  const submit = (text: string, pasted: boolean) => {
    chain = chain.then(() => answer(text, pasted));
  };

  runHook("SessionStart", { source: resumeId ? "resume" : "startup" });
  // Bracketed paste on, as claude's TUI does.
  write("\x1b[?2004h");
  say(`stand-in claude (interactive), session ${sessionId}`);
  if (positional.length > 0) {
    write(`> ${positional.at(-1)}\r\n`);
    submit(positional.at(-1)!, false);
  } else prompt();

  // The key reader: ESC[200~ ... ESC[201~ is a paste; Enter outside one
  // submits the line.
  const PASTE_START = "\x1b[200~";
  const PASTE_END = "\x1b[201~";
  let line = "";
  let pasted = false;
  let inPaste = false;
  let pending = "";
  const onData = (chunk: Buffer | string) => {
    pending += chunk.toString();
    while (pending.length > 0) {
      if (inPaste) {
        const end = pending.indexOf(PASTE_END);
        if (end === -1) {
          // Keep a possible partial end marker for the next chunk.
          const keep = Math.min(pending.length, PASTE_END.length - 1);
          const take = pending.slice(0, pending.length - keep);
          line += take.replace(/\r\n?/g, "\n");
          write(take.replace(/\r?\n|\r/g, "\r\n"));
          pending = pending.slice(take.length);
          return;
        }
        const take = pending.slice(0, end);
        line += take.replace(/\r\n?/g, "\n");
        write(take.replace(/\r?\n|\r/g, "\r\n"));
        pending = pending.slice(end + PASTE_END.length);
        inPaste = false;
        continue;
      }
      if (pending.startsWith(PASTE_START)) {
        inPaste = true;
        pasted = true;
        pending = pending.slice(PASTE_START.length);
        continue;
      }
      if (pending.startsWith("\x1b") && PASTE_START.startsWith(pending)) return; // a partial marker
      const c = pending[0]!;
      pending = pending.slice(1);
      if (c === "\r" || c === "\n") {
        write("\r\n");
        const text = line;
        const wasPaste = pasted;
        line = "";
        pasted = false;
        submit(text, wasPaste);
      } else if (c === "\x7f" || c === "\b") {
        if (line.length > 0) {
          line = line.slice(0, -1);
          write("\b \b");
        }
      } else if (c === "\x03") {
        line = "";
        pasted = false;
        write("^C\r\n");
        prompt();
      } else if (c === "\x1b") {
        // another escape sequence: ignored
      } else {
        line += c;
        write(c);
      }
    }
  };
  if (process.stdin.isTTY) process.stdin.setRawMode(true);
  process.stdin.on("data", onData);
  process.stdin.on("end", () => void chain.then(() => process.exit(0)));
  return new Promise<never>(() => {});
}
