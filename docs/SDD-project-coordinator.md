# SDD: One coordinator per project, in a simple chat pane

You click **Coordinator** on a project, a chat opens, and you tell the
board what to do. The coordinator behind it is a background Claude
session for that project. Wissel starts it, keeps it up, and reconnects
to it; you never manage it.

Status: approved by the owner on 2026-12-08. The owner chose:
- **chat only**;
- **one coordinator per project**;
- **running from first open**.

It builds on `docs/SDD-coordinator-session.md` and
`docs/SDD-coordinator-tmux.md` (both merged) and reuses their session
host. Wissel's own coordinator builds it as a workstream on the Wissel
project.

## 1. Why, and the outcome

Today the coordinator window asks a lot before you can give an
instruction:
- **Prerequisites:** a workstream has to exist, and the session has to
  be switched on (decision cards or session, stream or tmux) and started
  by hand.
- **One-time setup:** the first start needs a hand-run `claude` trust
  step.
- **The Conversation tab** stacks seven blocks:
  - the header, with roles, channel and quiet hours;
  - five tabs;
  - the judgment bar;
  - the session header, with Stop, Restart, the attach line and spend;
  - the chat;
  - planned cards and owner tasks;
  - quick actions ("Status now", "Restart when idle", "Cancel
    restart").

Outcome:
- **One button:** every project row (board and app) has **Coordinator**.
  It opens that project's coordinator pane. No workstream setup.
- **Chat only:** the pane is a title line (project name, a status dot,
  ⋯), the conversation, and one box, "Tell the board what to do". That
  is all.
- **Actions in the chat:** a planned card or a question for the owner
  arrives as a chat message with its buttons ([Start] [Hold], [Done]
  [Dismiss], [Close] [Run]).
- **Everything else behind ⋯:**
  - Terminal, Decisions, Log and Settings;
  - Stop and Restart;
  - spend today against the cap;
  - the `tmux attach` line.
- **Background, from first open:** the first open starts the session.
  After that it stays up:
  - it reconnects after a board restart;
  - it restarts after a crash;
  - it pauses at the daily spend cap;
  - it stops only from ⋯ Stop, until the pane is opened again.

  Idle costs nothing (§4.2).
- **No setup step:** the trust step happens without the owner running
  `claude` by hand (§4.6), or, failing that, the pane shows it once as
  a single card.

## 2. Scope

In:
- project coordinators;
- their lifecycle;
- the pane;
- actions in the chat;
- the Coordinator button;
- the first-run trust.

Out:
- **Multi-project workstreams stay as they are:** their window stays
  reachable from the Workstreams list for cross-repo work. Changing them
  is not part of this.
- **No new model calls:** the session's turns, tools, gate and spend
  cap are unchanged.

## 3. Data model

- **A project coordinator** is a workstream with `projectHome:
  <projectId>`. It has exactly that one project, and its name is the
  project's name.
  - It is created on first open, never shown in the Workstreams list,
    and at most one exists per project.
  - Everything keyed by workstream (session row, transcript, tokens,
    gate log, decisions, inbox) works unchanged.
- **Its policy:** when the project already has exactly one workstream
  with only that project, its role, decider and lists carry over. For
  WISSEL that is "Ready for first users". Otherwise it starts as role
  `decide` with empty `decideAlone`, so it asks before it acts. The
  owner widens it in ⋯ Settings.
- **`coordinator`:** `{ mode: "session", host: "tmux", wanted: boolean
  }`. `wanted` is set by the first open and cleared by ⋯ Stop. It is
  what keeps the session up.

## 4. Design

### 4.1 The Coordinator button and route

- **Where:** project rows on `/board` and in the app's board get a
  **Coordinator** button with the status dot:
  - ● live;
  - ○ off;
  - ◐ starting, or paused at the cap.
- **The route:** `#/project/<projectId>/coordinator`. It opens
  `POST /projects/:id/coordinator/open`, which creates the project's
  workstream if needed, sets `wanted`, starts the session if it isn't
  up, and returns the workstream id and the session row. The pane then
  shows that workstream's chat.

### 4.2 The lifecycle

- **First open** starts the session (the tmux host).
- **Keep-alive** (the session host's tick): for every workstream with
  `wanted` and no live session, start it.
  - The tick skips a workstream that is paused at the cap or refused
    (sign-in off, untrusted, no harness). Those show in the pane.
  - It backs off after a crash: 1, 5, then 30 minutes.
  - A board restart reconnects to the running tmux session, as today.
- **⋯ Stop** clears `wanted` and stops the session. Decision cards
  cover judgment until the pane is opened again.
- **Spend:** only turns spend (board events, your messages, the 04:00
  fresh start), under the workstream's daily cap ($5 by default).
  Nothing polls the model.

### 4.3 The pane

```
┌ Coordinator · WISSEL                     ● live  ⋯ ┐
│ you    Plan the README rewrite as one card        │
│ coord  Planned F8: README rewrite  [Start] [Hold] │
│ coord  F5's integration card needs you.           │
│        Close it, or run it?        [Close] [Run]  │
├───────────────────────────────────────────────────┤
│ Tell the board what to do…                 [Send] │
└───────────────────────────────────────────────────┘
```

- **The title line:** project name, the status dot and its word ("live",
  "starting", "paused until tomorrow: spend cap", "stopped"), and ⋯.
- **The chat:** today's `SessionChat`, which reads the transcript.
- **One input.** Enter sends. When the session isn't up yet, the message
  is queued and sent once it is, as today's inbox does.
- **A problem** (refused start, crash backoff) is one line under the
  title with one button ("Try again"). It never fills the pane.
- **Mobile:** the same pane, full width. ⋯ opens a sheet.

### 4.4 Actions in the chat

These items join the transcript at the time they happen. Their buttons
call the existing routes. A done item shows its outcome ("Started by
you", "Held") instead of buttons.
- **A planned card:** "Planned F8: README rewrite", with [Start] [Hold].
- **An owner task or gate question:** its title and first line, with
  [Done] [Dismiss], or the decision's own choices.
- **A card that needs the owner:** "F5's integration card needs you",
  with [Open], plus [Close] or [Run] where the board offers them.

The separate "Planned cards" and "Owner tasks" lists, and the quick
actions, go.

### 4.5 ⋯ menu

These are today's components, each moved behind the menu:
- **Terminal:** the xterm view, plus the attach line.
- **Decisions.**
- **Log:** channel and gate.
- **Settings:**
  - role, lists and decider;
  - daily spend cap;
  - Shadow;
  - duties;
  - and, under "Advanced", mode (session or decision cards) and host
    (tmux or stream).
- **Stop / Restart.**
- **Spend today.**

### 4.6 First run: trust

Claude Code must trust the coordinator's working folder
(`~/.wissel/coordinator/<id>`), and it trusts folders by exact path. A
card first checks, as a spike, whether a supported way exists to trust a
folder for a session without the interactive prompt (for example, a
flag or setting for non-interactive trust). If one exists, Wissel uses
it. If none does, the pane shows one card the first time:

> One-time setup: let Claude Code trust Wissel's coordinator folder.
> Run `<command>` in a terminal on this host, then press Check again.

The card shows a copy button and the exact command. Wissel never edits
Claude Code's own config files.

**Spike finding (card P6, 2026-12-08):** none exists. Claude Code 2.1.x
and its docs (security, settings, CLI reference, permissions, permission
modes) name no flag, setting or environment variable that trusts a
folder for an interactive session without the prompt. `claude -p` skips
the prompt, but the tmux host runs claude interactively; bypass
permissions mode is not documented to skip it. The only other way named
is setting `hasTrustDialogAccepted` in `~/.claude.json` by hand, which
Wissel must not do. So the pane shows the one-time card: keep-alive's
untrusted skip carries `trust: { folder, command }`, the command being
`cd <folder> && [CLAUDE_CONFIG_DIR=<dir> ]claude`, and Check again opens
the coordinator again, which checks the trust again. A project's
coordinator gets the card instead of the owner task.

### 4.7 Migration

- **Existing workstreams:** they keep working.
- **WISSEL:** its first open makes the project's coordinator with
  "Ready for first users"' policy (§3).
- **The old workstream:** its session is stopped, since the project
  coordinator takes over, and the workstream stays in the Workstreams
  list. Nothing is deleted.

## 5. API

| Method | Path | Who | What |
|---|---|---|---|
| POST | `/projects/:id/coordinator/open` | `policy.edit` on the project (owner when sign-in is off) | Ensure the project's workstream, set `wanted`, start if not up; returns `{ workstreamId, row }` |
| POST | `/projects/:id/coordinator/stop` | same | Clear `wanted`, stop the session |
| GET | `/projects/:id/coordinator` | `board.read` | `{ workstreamId?, row? }`, for the button's dot |

The chat, terminal, settings and transcript use the existing
`/workstreams/:id/...` routes.

## 6. Tests

- **Project coordinator:** one per project; policy carried over from a
  single-project workstream, or the defaults; hidden from the
  Workstreams list.
- **Lifecycle:**
  - the open starts the session, and a second open doesn't start
    another;
  - keep-alive restarts after a crash, with backoff;
  - it skips refused starts and a capped session;
  - Stop clears `wanted`, so nothing restarts it.
- **Pane** (app vitest):
  - only the title line, the chat and the input;
  - ⋯ holds the rest;
  - a planned card or owner task renders with its buttons;
  - a done one renders with its outcome.
- **e2e:** project row → Coordinator → pane → type an instruction → the
  stand-in answers. ⋯ → Terminal connects.

## 7. Build plan (cards)

| Key | Card | Waits for |
|---|---|---|
| P1 | Project coordinators: `projectHome` workstreams, policy carry-over, hidden from the list, the three routes (§3, §5) | none |
| P2 | Lifecycle: `wanted`, keep-alive with backoff, Stop (§4.2) | P1 |
| P3 | The pane: title line, chat, one input, the ⋯ menu with today's parts moved in (§4.3, §4.5) | P1 |
| P4 | Actions in the chat (§4.4) | P3 |
| P5 | The Coordinator button and route on board and app; e2e (§4.1, §6) | P2, P3 |
| P6 | First-run trust: the spike, then the automatic path or the setup card; docs (§4.6, §4.7) | P2 |

Stages: P1, then P2 + P3, then P4 + P5 + P6.

## 8. Where it breaks

- **Many projects running at once** each take a daily briefing turn.
  First open only (not every project at board start) keeps that to the
  projects you use.
- **A project in several workstreams** keeps those windows for
  cross-repo work, so two coordinators can watch the same repo. The
  project's one handles single-repo instructions.
- **Trust** may stay a one-time manual step if Claude Code has no
  supported non-interactive way (§4.6).
