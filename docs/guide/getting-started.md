# Getting started

Install Wissel, check the machine with the doctor, run a first card, and
fix what the doctor reports. The commands Wissel comes with and how to
restart it safely are at the end.

## Install

Wissel needs Bun 1.3 or newer first. If `bun` isn't on PATH, install it
and open a new terminal:

```bash
curl -fsSL https://bun.sh/install | bash
```

Then install Wissel. With nothing checked out, this clones it to
`~/wissel`:

```bash
curl -fsSL https://raw.githubusercontent.com/miltoncyrus-playground/WISSEL/main/scripts/install.sh | sh
```

From a checkout it does the same thing:

```bash
git clone https://github.com/miltoncyrus-playground/WISSEL.git wissel
cd wissel
sh scripts/install.sh
```

`scripts/install.sh [--dir D] [--service] [--no-service]`:

| Option | What it does |
|---|---|
| `--dir D` | The Wissel folder. Used if it's already a checkout, cloned into if it doesn't exist. Default: this checkout, or `~/wissel` through curl. |
| `--service` | Install and start a user service that starts Wissel at login and restarts it. Through curl: `curl -fsSL ... \| sh -s -- --service`. |
| `--no-service` | The default: no service; print how to start the board by hand. |

What it does, in order:
1. Stops with the bun.sh install line if `bun` is missing.
2. Runs `bun run setup`: `bun install` in the root, `app/` and
   `pipeline-editor/`, then builds both front ends (`build:editor`,
   `build:app`).
3. Runs `bun run doctor` and shows the list. It goes on even when some
   lines are Missing.
4. With `--service`:
   - **Linux:** writes a systemd user unit to
     `~/.config/systemd/user/wissel.service` from
     `ops/systemd/wissel.service`, and enables and starts it. Status:
     `systemctl --user status wissel`; logs:
     `journalctl --user -u wissel -f`. To keep it running while you're
     logged out: `loginctl enable-linger "$USER"`.
   - **macOS:** writes a launchd agent to
     `~/Library/LaunchAgents/dev.wissel.board.plist` from
     `ops/launchd/dev.wissel.board.plist`, and loads it. Logs:
     `~/Library/Logs/wissel-board.log`.

   Without it, it prints how to start the board by hand and how to add
   the service later.
5. Prints the board URL.

The installer never uses `sudo`. What needs root (system packages, the
AppArmor profile) comes out as the doctor's fix lines, for you to run.

## Run the doctor

```bash
bun run doctor
```

It works with the board stopped. It prints every check grouped by state
(Missing, Warning, OK), what it found, and the commands that fix it for
your OS, and exits 1 when any line is Missing. On the board, **Setup >
Checks** shows the same list, with a **Run again** button. At start-up
the board also logs one `setup:` line per Missing or Warning check.

| Check | Missing or Warning when | Needed for |
|---|---|---|
| `bun` | Missing: not on PATH, or older than `package.json` asks for | everything |
| `git` | Missing: not on PATH, or older than 2.38 | every card (worktrees) |
| `claude-cli` | Missing: `claude` not on PATH | every card |
| `claude-account` | Missing: no signed-in Claude profile and no `ANTHROPIC_API_KEY` | every card |
| `manifest-harnesses` | Missing: an agent in `agents/manifest.yaml` names an account that doesn't exist | every card (the board won't start) |
| `gh` | Warning: not on PATH, or not signed in | projects with pull-request delivery |
| `sandbox` | Warning: the write-tier Bash sandbox can't start | write-tier cards (they fall back to the allowlist) |
| `tmux` | Warning: not on PATH | the coordinator's tmux host |
| `front-end` | Missing or Warning: a front-end build is missing or older than its sources | the `/app` and pipeline editor pages |
| `supervisor` | Warning: nothing restarts Wissel | restart when idle, coming back after a crash |
| `exposure` | Missing: listening beyond this machine with no sign-in | keeping the board private |

Fix the Missing lines before the first card. Warnings only matter for
what their last column says. Each line's fix is under
[If doctor says…](#if-doctor-says) below.

## Start the board

With `--service`, the board is already running. Otherwise:

```bash
cd ~/wissel
bun run serve:supervised
```

`serve:supervised` runs `bun run serve` and starts it again when Wissel
asks to restart (exit 75, restart when idle). Plain `bun run serve` works
too. Either one builds both front ends before starting.

The board is at `http://localhost:8787/board`, and the app at
`http://localhost:8787/app` (see [The app](app.md)). It listens on this
machine only unless you change that (see `exposure` below).

## Your first card

1. **Add a project.** Setup > Projects: **Add local folder** takes an
   absolute path to a git repo (tick **git init if needed** for a new
   folder), and **Clone from GitHub** takes `org/repo` or a URL.
2. **Write the card.** Press **+ New** in the top bar. Pick the project
   under Repo, give it a title and a description with clear acceptance
   criteria, and add the label `code`. The Routing preview shows which
   agent the card goes to: the implementer, for a code change.
3. **Run it.** By default nothing runs until you press **Run** on the
   card. To have Wissel route every new card and run write-tier work by
   itself, turn on **Orchestrator** and **Run write-tier cards** in
   Setup > Settings (or start the board with
   `WISSEL_ORCHESTRATOR=1 WISSEL_EXECUTE_WRITE_TIER=1`; see
   [Configuration](configuration.md)).
4. **Watch it.** The implementer works in its own worktree under
   `~/.wissel/worktrees/`. When it finishes, the reviewer checks the
   work and either sends it back for another round or approves it. A
   clean approve merges into the project, or opens a pull request for a
   project that delivers by PR (see
   [Review and delivery](review-and-delivery.md)). If the card needs a
   decision, it shows in **Needs a human** with the reason and the
   steps.

[How cards run](how-cards-run.md) covers routing, tiers and the review
loop in full.

## If doctor says…

### `claude-cli`: Claude Code isn't on PATH

```bash
curl -fsSL https://claude.ai/install.sh | bash
```

or `npm install -g @anthropic-ai/claude-code`.

### `claude-account`: no Claude account or API key

Wissel supports a Claude account signed in to `claude`, or an Anthropic
API key. Either:
- run `claude`, then `/login` inside it (or `claude auth login`), and
  restart the board. Wissel finds every signed-in `~/.claude*` profile
  on its own; or
- set `ANTHROPIC_API_KEY` in the board's environment.

For more than one account, see `harnesses.yaml` in
[Configuration](configuration.md).

### `manifest-harnesses`: an agent names an account that doesn't exist

The fix line names the id. Add it to `harnesses.yaml`, sign in to that
account (`CLAUDE_CONFIG_DIR=<its folder> claude`, then `/login`), or take
the id out of the agent's `harnesses` list in `agents/manifest.yaml`.

### `gh`: GitHub CLI missing or not signed in

Only projects that deliver by pull request need it. Install `gh`
(`sudo apt-get install gh`, `sudo dnf install gh`, or `brew install gh`),
then `gh auth login`.

### `sandbox`: the write-tier Bash sandbox can't start

Write-tier agents run Bash inside Claude Code's OS sandbox
(`docs/SDD-write-tier-sandbox.md`). Without it, write-tier Bash falls
back to the allowlist: more permission denials, same boundary.

**macOS** uses Seatbelt (`sandbox-exec`), which is part of the OS, so
there's nothing to install. If the line is a Warning, run
`sandbox-exec -p '(version 1)(allow default)' /usr/bin/true` in a
terminal to see why it fails, and start the board outside any other
sandbox (an app sandbox, a container).

**Linux** needs bubblewrap and socat, and on Ubuntu 24.04 and newer
(where `sysctl kernel.apparmor_restrict_unprivileged_userns` prints 1) an
AppArmor profile that lets bwrap create user namespaces:

```bash
sudo apt-get install bubblewrap socat     # Fedora: sudo dnf install bubblewrap socat
sudo tee /etc/apparmor.d/bwrap > /dev/null <<'EOF'
abi <abi/4.0>,
include <tunables/global>

profile bwrap /usr/bin/bwrap flags=(unconfined) {
  userns,
  include if exists <local/bwrap>
}
EOF
sudo systemctl reload apparmor
```

Then restart the board. The doctor and Setup > Checks show the sandbox
line as OK, and `GET /version` shows `writeSandbox.state`.
`bun run live-check:sandbox` proves it end to end. To use the allowlist
on purpose, set `WISSEL_WRITE_SANDBOX=off`.

Sandboxed Bash can reach `registry.npmjs.org` and `github.com`; every
other host is refused. A project that needs more (a Python or Terraform
repo) names its hosts once with `POST /projects/:id/settings
{"sandboxAllowedDomains": ["pypi.org", "files.pythonhosted.org",
"registry.terraform.io", "releases.hashicorp.com"]}`; they are appended
to the fixed two for every write-tier run on that repo, read per run,
no restart. Nothing is hardcoded per language. A project with no setting
gets exactly the fixed two.

### `tmux`: not on PATH

Only the coordinator's tmux host needs it: `sudo apt-get install tmux`,
`sudo dnf install tmux`, or `brew install tmux`.

### `front-end`: a build is missing or out of date

```bash
bun run build:app
bun run build:editor
```

The pipeline editor and the app are separate Vite bundles, built into
`pipeline-editor/dist/` and `app/dist/` (both gitignored).
`bun run setup` installs their packages and builds both; `bun run serve`
and the e2e web server rebuild both before starting. A rebuild while the
board runs is picked up by a browser reload, with no restart.

### `supervisor`: nothing restarts Wissel

Restart when idle and coming back after a crash need something to start
Wissel again. Any one of:
- `sh scripts/install.sh --service` (systemd on Linux, launchd on macOS);
- the unit or agent by hand, from `ops/systemd/README.md` or
  `ops/launchd/README.md`;
- `bun run serve:supervised` in place of `bun run serve`.

### `exposure`: the board is open to the network

The board listens on this machine only by default. If `WISSEL_BIND`
points it elsewhere, turn sign-in on with `WISSEL_AUTH=tokens` (see
[Sign-in and permissions](sign-in-and-permissions.md)), or unset
`WISSEL_BIND`.

## Commands

| Command | What it does |
|---|---|
| `sh scripts/install.sh` | Install or update the packages and builds, run the doctor, optionally install the service (see [Install](#install)). |
| `bun run setup` | `bun install` in all three folders, then build both front ends. |
| `bun run doctor` | The setup checks, with fixes. Exits 1 when a line is Missing. |
| `bun run serve` | Board API and UI on :8787. |
| `bun run serve:supervised` | `serve`, started again each time it asks to restart. Use this one when there's no service. |
| `bun run dev` | `serve` with `--watch`. Restarts whenever a file under `src/` changes, including when Wissel merges its own work into this checkout (see below). |
| `bun run build:app` | Build the app at `/app` into `app/dist/` (`serve` does this for you). |
| `bun run build:editor` | Build the pipeline editor into `pipeline-editor/dist/` (`serve` does this for you). |
| `bun run agents` | List the fleet. |
| `bun run why <task-id>` | Show what the router matched for a task, and why. |
| `bun run team create <prefix>` | Scaffold a coordinator and 3 specialists in `agents/manifest.yaml`. |
| `bun run version` | Commit, branch and dirty state of this checkout. |
| `bun run typecheck` | `tsc --noEmit`. |
| `bun run test` | Gate tests (`bun test test/`). |
| `bun run test:e2e` | Playwright tests against a live server. |
| `bun run test:e2e:affected` | Only the e2e specs affected by your changes. |
| `bun run fresh-clone:check` | What CI's `fresh-clone` job runs: clone into a temp folder with an empty HOME, install, start the board, run a card with the stand-in `claude`, stop. |
| `bun run live-check:shutdown` | Real server, real agent spawn, SIGTERM: asserts no agent process survives. |
| `bun run live-check:sandbox` | Real `claude -p` write-tier run with the Bash sandbox on: piped Bash works; writes outside the worktree, `~/.ssh` reads, off-allowlist hosts and `git commit` don't; a host the project configured (`sandboxAllowedDomains`) is reachable and an unconfigured one is not. Skips when the sandbox can't start. |
| `bun run live-check:sandbox-postgres` | Real `claude -p` write-tier run that starts a vendored PostgreSQL 18 inside the Bash sandbox: `docker ps` and unix sockets fail, the stock config fails, a TCP-only server on 127.0.0.1 starts and passes row-level-security checks (FORCE RLS, transaction-local `set_config`), and is gone in the next Bash call. Downloads the binaries from the npm registry once (60 MB, cached in the OS temp dir). Skips when the sandbox can't start. See `docs/SDD-sandboxed-postgres.md`. |
| `bun run denials:baseline` | Permission denials per implementer run (raw, old keys, new keys); `--telemetry` for the after numbers by sandbox state. |
| `bun run seed:ai-news` | Create or upgrade the stored podcast pipelines (see [Pipelines and schedules](pipelines-and-schedules.md)). |
| `bun run seed:schedules` | Create the two morning podcast schedules, disabled (see [Pipelines and schedules](pipelines-and-schedules.md)). Idempotent. |

Paid evals (real LLM calls), one script each:

```bash
bun run eval:readonly
bun run eval:implementer-reviewer
bun run eval:planner-subtask-plan
bun run eval:pipeline-review-handoff
bun run eval:pipeline-full-lifecycle
bun run eval:pipeline-mcp-integration
bun run eval:live-task-output
bun run eval:conflict-integrator
bun run eval:merge-gate
bun run eval:memory-curation-quality
bun run eval:claude-cli-429-replay
bun run eval:ai-news
bun run eval:world-news
bun run eval:sandbox-denials
```

## Restarting safely

Stop the board with Ctrl-C or `kill <pid>` (SIGINT/SIGTERM), never
`kill -9`; under the service, `systemctl --user stop wissel` or
`launchctl bootout gui/$(id -u)/dev.wissel.board`. The shutdown handler
kills every agent subprocess it started
(`src/executors/child-processes.ts`). On the next start, crash recovery
kills any agent process left behind, requeues tasks stranded at
`running`, moves cards whose merge already landed (their recorded
`mergedSha` is in HEAD) to `done`, and finishes review verdicts a
restart interrupted (`src/core/crash-recovery.ts`,
`docs/SDD-crash-recovery.md` §9, §10, §11).

Use `bun run serve` or `serve:supervised`, not `bun run dev`, when
Wissel works on its own source. An auto-merge into `src/` restarts the
`--watch` process mid-merge. Recovery handles it on the next start, but
the restart is avoidable.

---

[Back to the README](../../README.md)
