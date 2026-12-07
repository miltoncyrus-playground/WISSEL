# wissel

Wissel is a board that runs Claude Code agents on your cards.
Each card goes to an agent that works in its own git worktree; another
agent reviews the work, Wissel merges it when the checks are green, and
it asks you only when it matters: a failed review, a conflict, a risky
action. It's for developers who already use Claude Code and want to hand
it a queue of work, not one prompt at a time.

Wissel is early and changes often, and changes may break things between versions.

Named after the railway switch point: the thing that decides which track
the work goes down.

## Requirements

| | Linux (Ubuntu, Debian, Fedora) | macOS |
|---|---|---|
| Bun 1.3 or newer | needed | needed |
| Git 2.38 or newer | needed | needed |
| Claude Code (`claude`) and an account (below) | needed | needed |
| Write-tier Bash sandbox | bubblewrap and socat, plus an AppArmor profile on Ubuntu 24.04 and newer | nothing to install (Seatbelt is part of macOS) |
| GitHub CLI (`gh`), signed in | for pull-request delivery only | same |
| tmux | for the coordinator's terminal only | same |
| A user service (optional) | systemd | launchd |

**Accounts.** Wissel runs every card through Claude Code on your
machine, with either a Claude account signed in to `claude` (run
`claude`, then `/login`) or an Anthropic API key in `ANTHROPIC_API_KEY`.
Nothing else is supported, and there is no hosted version.

Windows isn't supported; WSL counts as Linux and is untested. You don't
have to check the table by hand: `bun run doctor` prints each line as
OK, Warning or Missing, with the command that fixes it.

## Install

Install Bun first if you don't have it
(`curl -fsSL https://bun.sh/install | bash`), then:

```bash
curl -fsSL https://raw.githubusercontent.com/miltoncyrus-playground/WISSEL/main/scripts/install.sh | sh
```

That clones to `~/wissel`. From a checkout, `sh scripts/install.sh` does
the same. It runs `bun run setup` (packages and front-end builds), then
`bun run doctor`, and prints the board URL. It never runs `sudo`: what
needs root comes out as a fix line for you to run. `--service` installs a
user service that starts Wissel at login and restarts it (through curl:
`| sh -s -- --service`), and `--dir D` installs somewhere else. Without
the service, start the board with `bun run serve:supervised` in the
Wissel folder.

The board is at `http://localhost:8787/board`, and the app (phone and
desktop) at `http://localhost:8787/app`.

## Your first card

1. In Setup > Projects, add a git repo (**Add local folder** or **Clone
   from GitHub**).
2. Press **+ New**, pick the repo, write a title and a description with
   clear acceptance criteria, and add the label `code`. The Routing
   preview shows the agent it goes to (the implementer).
3. Press **Run** on the card. To have Wissel run every new card itself,
   turn on **Orchestrator** and **Run write-tier cards** in Setup >
   Settings.
4. The implementer works in a worktree, the reviewer checks it, and a
   clean approve merges. Anything that needs you shows under "Needs a
   human", with the reason.

[Getting started](docs/guide/getting-started.md) has each step in full,
and what to do for each line the doctor reports.

## In short

**Cards and agents.** A card is routed by its labels and text to an
agent (planner, implementer, reviewer, triager and so on) and runs on an
account from `harnesses.yaml`. Write-tier work is reviewed and sent back
until it passes or hits the cap, then lands.
[How cards run](docs/guide/how-cards-run.md) ·
[Review and delivery](docs/guide/review-and-delivery.md)

**The board and the app.** Lanes, a "Needs you" strip, pipelines,
tickets, CI and setup at `/board`; a phone-first feed, Ask, the board and
Listen at `/app`. [The board](docs/guide/board.md) ·
[The app](docs/guide/app.md)

**Pipelines, schedules, git and tickets.** Saved graphs of steps that
run as linked cards, on a cron if you like; each project's branches and
PRs, and every ticket with its work (Jira optional).
[Pipelines and schedules](docs/guide/pipelines-and-schedules.md) ·
[Git and tickets](docs/guide/git-and-tickets.md)

**The coordinator.** Groups cards across projects into a workstream,
watches cards and PRs, plans the next cards, and asks the right person,
all through one policy gate. Start it in Shadow and hand over one duty
at a time. [The coordinator](docs/guide/coordinator.md)

**Sign-in and permissions.** Off by default (one owner, every write
audited). `WISSEL_AUTH=tokens` turns on tokens, per-scope permissions and
approvals for risky actions.
[Sign-in and permissions](docs/guide/sign-in-and-permissions.md)

**Running it.** [Getting started](docs/guide/getting-started.md) ·
[Operations](docs/guide/operations.md) ·
[Configuration](docs/guide/configuration.md) ·
[Design docs](docs/guide/design-docs.md)

## Built with itself

Wissel's own coordinator builds Wissel. Each workstream below began as a
design doc split into cards; each card ran on the board as an
implementer and reviewer pair and landed as one pull request.
- **S, the Settings tab** (`docs/SDD-settings-tab.md`): the settings
  store and API, live switches, and Setup > Settings.
  [#66](https://github.com/miltoncyrus-playground/WISSEL/pull/66) [#68](https://github.com/miltoncyrus-playground/WISSEL/pull/68) [#69](https://github.com/miltoncyrus-playground/WISSEL/pull/69) [#70](https://github.com/miltoncyrus-playground/WISSEL/pull/70) [#71](https://github.com/miltoncyrus-playground/WISSEL/pull/71) [#72](https://github.com/miltoncyrus-playground/WISSEL/pull/72) [#73](https://github.com/miltoncyrus-playground/WISSEL/pull/73)
- **C, the coordinator session** (`docs/SDD-coordinator-session.md`): a
  long-running coordinator with Wissel's MCP tools, a transcript and a
  chat view.
  [#75](https://github.com/miltoncyrus-playground/WISSEL/pull/75) [#76](https://github.com/miltoncyrus-playground/WISSEL/pull/76) [#77](https://github.com/miltoncyrus-playground/WISSEL/pull/77) [#78](https://github.com/miltoncyrus-playground/WISSEL/pull/78) [#80](https://github.com/miltoncyrus-playground/WISSEL/pull/80) [#81](https://github.com/miltoncyrus-playground/WISSEL/pull/81)
- **T, the coordinator in tmux** (`docs/SDD-coordinator-tmux.md`): the
  coordinator as an interactive `claude` in tmux, with a terminal tab on
  the board.
  [#87](https://github.com/miltoncyrus-playground/WISSEL/pull/87) [#88](https://github.com/miltoncyrus-playground/WISSEL/pull/88) [#89](https://github.com/miltoncyrus-playground/WISSEL/pull/89) [#90](https://github.com/miltoncyrus-playground/WISSEL/pull/90) [#91](https://github.com/miltoncyrus-playground/WISSEL/pull/91) [#93](https://github.com/miltoncyrus-playground/WISSEL/pull/93)

Not every card went cleanly. The stall fixes in
`docs/SDD-first-users.md` §3.5 came from watching these runs.

## Known gaps

- Only write-tier Bash is sandboxed (`docs/SDD-write-tier-sandbox.md`).
  Claude's own file tools, readonly runs and codex runs are not.
- Deleting a task does not remove its worktree. It stays under
  `~/.wissel/worktrees/` until cleaned up by hand.
- The coordinator acts on the code host through `gh` as whoever is
  signed in there. A GitHub App of its own is planned.

## License

MIT. Copyright (c) 2026 Milton Cyrus. See [LICENSE](LICENSE).
