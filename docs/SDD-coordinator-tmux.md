# SDD: The coordinator session in tmux, with a browser terminal

The workstream's coordinator session runs as an interactive `claude`
inside a tmux session that Wissel owns. You attach to it from a terminal
(`tmux attach`) or from the coordinator window's new Terminal tab, a
real terminal in the browser. Wissel still feeds it events and your
messages, the chat view still shows its transcript, and every action
still goes through the policy gate.

Status: approved by the owner on 2026-12-04 (tmux host and the browser
terminal). It builds on `docs/SDD-coordinator-session.md` (C1 to C6,
merged) and changes its §4.1, §4.4 and §4.5 (see §8). Wissel's own
coordinator builds it as a workstream on the Wissel project.

## 1. Why, and the outcome

Today the session is a headless `claude -p --input-format stream-json`
process held on pipes (`src/services/coordinator-session.ts`). Nothing
can attach to it: you see it only through the chat view or the Remote
Control link. The owner wants the session as a live terminal, the way
they run Claude Code themselves in tmux, and wants that terminal in the
GUI.

Outcome:
- A workstream's session can use the **tmux host**: the full
  interactive `claude` in a detached tmux session, one per workstream.
- **Attach from a terminal:** `bun run coordinator:attach <workstream>`
  (or the `tmux attach` line the window shows). You type to it as to
  any Claude Code session.
- **Attach from the browser:** a Terminal tab in the coordinator window,
  xterm.js over a websocket, connected to the same tmux session.
- **Wissel still drives it:** events and owner messages arrive while it
  is idle; the transcript, chat view, spend cap and fallback to decision
  cards work as they do for the stream host.
- **It outlives board restarts:** the tmux server runs outside
  `wissel.service`, and a restarted board reconnects by name.

## 2. Scope

In:
- the tmux host beside the stream host, chosen per workstream;
- hooks that tell Wissel when a turn starts and ends, and that send
  unlisted tools to the policy gate;
- input to the session only while idle, and the inbox tool it pulls
  details from;
- the transcript read from claude's own session file;
- `bun run coordinator:attach` and the window's attach line;
- the browser terminal: a websocket bridge over tmux control mode and
  the Terminal tab.

Out:
- more than one session per workstream (unchanged);
- the session writing code (unchanged: implementation stays on cards);
- terminals for card runs. Only the coordinator session gets one.

## 3. Data model

```ts
// Workstream.coordinator gains:
coordinator?: { mode: "session" | "cards"; dailySpendUsd?: number; host?: "stream" | "tmux" };   // host default "stream"

// CoordinatorSessionRow gains:
host: "stream" | "tmux";
tmuxSession?: string;        // "wissel-coord-<first 8 of workstreamId>"
transcriptPath?: string;     // claude's session JSONL, read by the tailer
transcriptOffset?: number;   // bytes already read from it
busy?: boolean;              // a turn is running (from the hooks)
```

`TranscriptEntry` gains one kind, `"terminal"`: someone attached or
detached (who, from where). Tables stay as they are, with the new
columns append-healed.

## 4. Design

### 4.1 The tmux host

`src/services/coordinator-tmux.ts`: `TmuxSessionHost`, with the same
interface the stream host has (start, send, stop, restart, state), so
the dispatcher stage, the routes, the mode and the limits from C2 to C6
don't change. `CoordinatorSessionHost` picks the host per workstream
from `coordinator.host`.

- **The tmux server:** its own socket, `tmux -L wissel`, so it never
  touches the owner's tmux. It is started outside the service's control
  group (`systemd-run --user --scope --unit wissel-tmux tmux -L wissel
  start-server` when systemd is there, plain `tmux -L wissel` when not),
  because `wissel.service`'s default KillMode kills everything it
  started on each restart. Card 1's spike confirms it survives.
- **The session:**
  ```
  tmux -L wissel new-session -d -s wissel-coord-<ws8> -x 200 -y 50 \
    -c ~/.wissel/coordinator/<workstreamId> \
    claude --session-id <uuid> -n "wissel coordinator: <name>" \
      --settings <hooks file> --mcp-config <wissel tools> --strict-mcp-config \
      --allowedTools <COORDINATOR_ALLOWED_TOOLS> \
      --append-system-prompt-file <briefing file>
  ```
  The harness env (as for card runs) and the coordinator token are set
  with `-e` on `new-session`, never written into the command line.
  `window-size latest` and `remain-on-exit on` are set on the session.
- **The briefing** is the same one C1 builds, written to a file in the
  workspace and passed with `--append-system-prompt-file`, followed by
  one first turn: "Read the briefing and say you are ready."
- **Trust:** the workspace needs claude's one-time trust, as today.
  Start refuses with the same owner task when it's missing.
- **Lifecycle:**
  - **starting → live** on the first `Stop` hook (§4.2).
  - **No idle exit:** an idle interactive session costs nothing, so the
    tmux host stays up. `IDLE_MS` does not apply.
  - **Crash:** a dead pane (`pane-died` hook, plus a 30 s poll of
    `#{pane_dead}` as the backstop). The same 1, 5, 15 minute backoff,
    then `failed` with an owner task. A restart runs `claude --resume
    <sessionId>` in a fresh pane.
  - **Board start:** `tmux -L wissel has-session -t <name>`. Found:
    reconnect (state from the hooks file and the transcript, no new
    process). Not found: start as usual on the next event.
  - **Board shutdown:** leaves the tmux session running. Stop (the
    button or the spend cap) sends `/exit`, waits 10 s, then
    `kill-session`.
  - **Context refresh** (§4.1 of the session SDD) is a Stop and a fresh
    start, as now.
- **Remote Control:** sent as `/remote-control` once the session is
  live, if card 1's spike shows the interactive CLI accepts it that way;
  the `session_url` is read from the pane or the transcript. If not,
  the tmux host has no Remote Control link and the header says so.

### 4.2 Hooks

`<hooks file>` is a settings JSON Wissel writes per session, with
command hooks that post to the board with the coordinator token
(`curl` to `http://127.0.0.1:<port>/workstreams/:id/session/hook`):

- `UserPromptSubmit`: a turn started (`busy = true`).
- `Stop`: the turn ended (`busy = false`); queued input may go in.
- `PreToolUse`: a tool outside `COORDINATOR_ALLOWED_TOOLS` is sent to
  the policy gate as a proposal and denied in the session with the
  gate's verdict as the reason. Nothing waits at a permission prompt
  with nobody attached.
- `SessionStart`: records the session id and transcript path the hook
  input gives, which must match `--session-id`.

`POST /workstreams/:id/session/hook` accepts only the coordinator
token for that workstream (in `WRITE_ROUTES`, `service` principal).

### 4.3 Input while idle

Input no longer goes on stdin. The host types it into the pane:

- **Only while idle:** `busy` is false and the last `Stop` came after
  the last `UserPromptSubmit`. While busy, input queues, as now.
- **Only when the prompt is empty:** `capture-pane` shows the prompt
  line empty. When someone attached is half-way through typing, Wissel
  waits (checked again every 5 s, up to 2 minutes, then it posts the
  nudge to the chat view and tries again on the next `Stop`).
- **A short nudge, not the payload:** the text pasted is one line such
  as "3 new events and 1 owner message. Call wissel_inbox." with
  `load-buffer` and `paste-buffer -p` (bracketed paste) and then
  `send-keys Enter`. The session reads the events, fenced as today,
  through a new MCP tool `wissel_inbox` (§4.6) that returns and marks
  them delivered. Untrusted text never passes through the keyboard.
- **Owner messages typed in the terminal** go straight to claude: they
  are the owner's own turns and are recorded from the transcript as
  `owner`. Messages sent from the chat view's box go through the
  queue above.

### 4.4 The transcript

`src/services/coordinator-transcript-tail.ts` reads claude's session
JSONL (`transcriptPath`) from `transcriptOffset` on each change
(`fs.watch`, plus a 2 s poll as the backstop) and appends
`TranscriptEntry` rows, so the chat view, `GET .../session` and the
SSE stream work unchanged:
- `user` lines: `owner` (typed or sent by the owner) or `event` (a
  Wissel nudge);
- `assistant` text, `tool_use` and `tool_result` as today;
- usage per assistant message feeds `spendTodayUsd` (priced with
  `src/core/model-catalog.ts`) and `contextTokens`.

A partial last line is left for the next read. A line that doesn't
parse is skipped and logged once.

### 4.5 Attach from a terminal

- The window's header, for a tmux session, shows `tmux -L wissel attach
  -t wissel-coord-<ws8>` with a copy button.
- `bun run coordinator:attach <workstream name or id>` runs that
  command: a new `scripts/coordinator-attach.ts`, which looks the
  workstream up on the board and execs `tmux attach`.
- Attaching and detaching show in the transcript as `terminal` entries
  (from the tmux `client-attached` and `client-detached` hooks).

### 4.6 The tools

`src/mcp/wissel-coordinator.ts` gains `wissel_inbox`: the queued events
and messages for this workstream, fenced as today, marked delivered on
read. The stream host keeps sending them as turns; both hosts can call
the tool.

### 4.7 The browser terminal

- **Bridge:** `src/services/terminal-bridge.ts` keeps one tmux control
  mode client per open browser terminal: `tmux -L wissel -C attach -t
  <name>` on pipes, so no PTY is needed. It turns `%output` lines into
  bytes for the browser and browser keys into `send-keys -H <hex>`.
  On connect it sends the current screen (`capture-pane -p -e -J`), then
  follows. A browser resize sends `refresh-client -C <cols>x<rows>`.
- **Websocket:** `GET /workstreams/:id/session/terminal` upgrades to a
  websocket (Bun.serve's `websocket` handler; the server has none yet,
  so card 5 adds it to `Bun.serve` beside `fetch`).
- **Who may connect:**
  - only with sign-in on (`WISSEL_AUTH=tokens`), as the session itself
    (§4.6 of the session SDD). Without sign-in the route answers 403
    with that reason and the tab says so;
  - typing needs `policy.edit` on the workstream; `board.read` gets a
    read-only terminal (output only, keys dropped);
  - the token travels in the first websocket message, never the URL,
    and the `Origin` must be the board's own;
  - at most 3 browser terminals per session.
- **Audit:** connect and disconnect are in the audit log and the
  transcript (who, read-only or not). Keystrokes are not logged; the
  transcript records what was submitted.
- **The Terminal tab** in `app/src/screens/CoordinatorScreen.tsx`, shown
  for a tmux session: xterm.js with the fit addon, the state dot, a
  read-only badge when that applies, Reconnect, and the attach line.
  xterm.js comes from the app's own dependencies (`app/package.json`),
  not a CDN.

## 5. API summary

- `PATCH /workstreams/:id {coordinator: {host}}`: `policy.edit`, a
  policy revision. Changing the host restarts a live session.
- `POST /workstreams/:id/session/hook`: the workstream's coordinator
  token only, in `WRITE_ROUTES`.
- `GET /workstreams/:id/session/terminal` (websocket): sign-in on;
  `policy.edit` to type, `board.read` to watch.

## 6. Tests

Gate lane, with no model calls:
- **A tmux stand-in:** the multi-turn stand-in `claude` from C1 gets an
  interactive mode (reads lines from its TTY, prints a prompt, writes a
  session JSONL, runs the hooks file's commands). Tests run it in a
  real `tmux -L wissel-test-<random>` server and kill that server after.
  Tests skip with a reason when tmux is missing.
- **The host:** start, briefing, first `Stop` to live; crash to backoff
  to `failed`; restart with `--resume`; a board restart reconnecting to
  a running session; Stop sending `/exit`.
- **Hooks:** busy and idle; `PreToolUse` sending an unlisted tool to the
  gate; the hook route refusing any other token.
- **Input:** nothing pasted while busy or while the prompt has text;
  the nudge pasted when idle; `wissel_inbox` returning fenced events
  once.
- **Transcript:** entries from a scripted JSONL, a partial last line,
  usage to spend.
- **Bridge:** screen on connect, output following, keys as hex,
  read-only dropping keys, refusal without sign-in, a wrong Origin,
  the fourth terminal refused.

End-to-end (`e2e/coordinator-terminal.spec.ts`), with the stand-in on
the e2e PATH and sign-in on:
- switch a workstream to the tmux host and start it;
- the Terminal tab shows the stand-in's prompt; type a line and see
  the answer;
- the chat view shows the same turn;
- a `board.read` member gets the read-only badge.

## 7. Build plan (cards)

Each card is one PR, with typecheck, unit tests, app tests, the
front-end builds and affected e2e green.

1. **Spike, then the tmux host.** By hand on the real CLI, record:
   `--session-id` gives the transcript path; the four hooks fire with
   that settings file; a bracketed paste plus Enter submits one turn;
   `/remote-control` works or not; the `wissel` tmux server outlives
   `systemctl --user restart wissel.service`. Then build
   `TmuxSessionHost` (§4.1), the `host` setting and columns, and the
   interactive stand-in. Files: `src/services/coordinator-tmux.ts`,
   `src/services/coordinator-session.ts`, `test/fixtures/`.
2. **Hooks.** The hooks file, `POST .../session/hook`, busy and idle,
   `PreToolUse` to the gate (§4.2).
3. **Input and the inbox tool.** Idle-only paste, the empty-prompt
   check, the nudge, `wissel_inbox` (§4.3, §4.6).
4. **Transcript tailer.** §4.4, feeding the existing transcript store.
5. **Attach and the bridge.** The attach line and command (§4.5), the
   websocket on `Bun.serve`, `terminal-bridge.ts`, the access rules and
   audit (§4.7 minus the tab).
6. **The Terminal tab and docs.** xterm.js in the window, app tests,
   `e2e/coordinator-terminal.spec.ts` and the e2e map, and the docs
   (`docs/guide/coordinator.md`, §8 below).

Card 1 comes first. Cards 2 and 4 depend on 1, card 3 on 2, card 5 on
3 and 4, and card 6 goes last.

## 8. Changes to the coordinator session SDD

- **§4.1:** the session host has two kinds: the stream host (as
  written) and the tmux host (`docs/SDD-coordinator-tmux.md`).
- **§4.4:** for the tmux host the transcript comes from claude's own
  session file.
- **§4.5:** a tmux session adds the Terminal tab beside the chat.

## 9. Where it breaks

- **Typing into a live terminal can collide with a person.** The
  empty-prompt check and idle-only paste make it rare, not impossible:
  a key pressed between the check and the paste lands in the same
  line. The nudge is short and harmless if it merges, and the payload
  never goes through the keyboard.
- **The interactive CLI is not a stable API.** The transcript format,
  hook inputs and the prompt line can change. The stand-in pins what
  the host relies on, and card 1 records the CLI version it was
  checked on.
- **A terminal in the browser is a powerful surface.** It's a Claude
  session with Wissel's tools. Sign-in, `policy.edit`, the Origin check
  and the audit log bound it; the tools and the gate bound what the
  session can do, whoever types.
- **One terminal size for all viewers.** `window-size latest` sizes to
  whoever typed last; other viewers may see it cropped or padded.
