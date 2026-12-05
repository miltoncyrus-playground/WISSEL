# SDD: Ready for first users (install, setup checks, macOS, no silent stalls)

Someone who has never seen Wissel can install it on Linux or macOS with
one command and read a short list of what's missing on their machine. They
then run their first card and never find a card that has sat waiting for
hours with nothing saying why.

Status: approved by the owner on 2026-12-05. The owner chose on 2026-12-04:
- Linux and macOS;
- the GitHub App (card 10) stays deferred, so PRs keep going through each
  user's own `gh` login.

Wissel's own coordinator builds it as a workstream on the Wissel project,
after the tmux terminal (T1 to T6).

## 1. Why, and the outcome

Today a new user must:
- clone the repo and run `bun install` in three folders (root, `app/`,
  `pipeline-editor/`);
- read `docs/guide/getting-started.md` to find the `sudo` steps for
  bubblewrap, socat and AppArmor;
- find out on their own whether `claude` and `gh` are signed in.

On macOS it doesn't work at all:
- the sandbox probe answers "the sandbox doesn't run on darwin"
  (`src/executors/sandbox.ts:208`);
- crash recovery and the host guard read `/proc`;
- restart-when-idle knows only systemd;
- the tmux host relies on `systemd-run`.

Also:
- The README opens with "Personal research project".
- Nothing tests a fresh clone, so the first-run path breaks without
  anyone noticing.
- Some cards stall without telling anyone:
  - C3 waited 21 hours on a finished conflict (fixed for that case in
    #79);
  - on 2026-12-04 a "Resolve merge conflict" card sat in review after its
    resolution had landed through PR #89, and Close refused it.

Outcome:
- **One command installs it** on Linux and macOS, and says what it
  couldn't do (it never runs `sudo` itself).
- **`bun run doctor`** and **Setup > Checks** on the board show the same
  list. Each line is OK, Warning or Missing, with the exact command that
  fixes it.
- **macOS works**: write-tier runs in Claude Code's macOS sandbox, crash
  recovery, the host guard, restart-when-idle under launchd, and the tmux
  host.
- **A fresh clone is tested in CI** on Linux and macOS: install, start,
  run a card with the stand-in `claude`, see it finish.
- **No silent stalls**:
  - a conflict card closes itself once its card's work has landed;
  - Close works when a card has no merge target;
  - a card that hasn't changed for too long gets a Needs-you line saying
    why it's waiting.
- **The README and Getting started** describe the product, what it needs
  per OS, the install command and the first card.

## 2. Scope

In:
- the fresh-clone CI job;
- doctor and Setup > Checks;
- the installer;
- macOS (sandbox, processes, supervisor, tmux);
- the three stall fixes;
- the README and Getting started.

Out:
- Windows (WSL counts as Linux and is untested);
- the GitHub App;
- a hosted version;
- packaging as a single binary or Homebrew formula (later, once the
  installer has settled);
- changing the bind and sign-in rules: a network bind already needs
  `WISSEL_AUTH=tokens` or an explicit `WISSEL_ALLOW_OPEN_BIND=1`
  (`src/core/bind.ts`), and that stays.

## 3. Design

### 3.1 The fresh-clone check (CI)

There is a new workflow job, `fresh-clone`, with a matrix of
`ubuntu-latest` and `macos-latest`. It doesn't use the repo's
`node_modules` or any cache. It runs `scripts/fresh-clone-check.ts`,
which:

1. Clones the PR's commit into a temp folder, with HOME set to a new
   empty temp folder.
2. Runs the installer with `--no-service` (§3.3).
3. Puts the e2e stand-in `claude` (the one the hermetic e2e uses) first
   on PATH, and makes a `.claude` profile that the stand-in reports as
   signed in.
4. Starts the board on a free port with `WISSEL_ORCHESTRATOR=1` and
   waits for `/health`.
5. Calls `GET /setup/checks` (§3.2). It requires no line to be Missing,
   except the sandbox on a runner that can't set it up, which must be a
   Warning with a fix.
6. Creates a read-tier card through the API on a throwaway git repo and
   waits up to 3 minutes for it to finish.
7. Stops the board and checks that it exited cleanly.

It prints the board log on failure.

Branch protection requires only `test` today. The new job starts as not
required. Card F1 lands it with `continue-on-error: true` on macOS, and
F5 removes that once macOS is green. Making `fresh-clone` a required
check is the owner's call (§8).

### 3.2 Doctor and Setup > Checks

`src/services/setup-checks.ts` exports `runSetupChecks(probes):
Promise<SetupCheck[]>`, where

```ts
type SetupCheck = {
  id: string;                         // "bun", "git", "claude-account", …
  label: string;                      // "Bun 1.3 or newer"
  state: "ok" | "warning" | "missing";
  detail: string;                     // what was found
  fix?: string[];                     // commands or steps, per OS
  needs?: string;                     // what it's for: "write-tier cards", "PR delivery", …
};
```

Every probe can be injected, as in `SandboxProbes`. The checks are:

| id | Missing / Warning when | Fix |
|---|---|---|
| `bun` | missing, or older than the version `package.json` pins | the bun.sh install line |
| `git` | missing, or older than 2.38 (worktree features used) | apt / brew line |
| `claude-cli` | `claude` not on PATH | the Claude Code install line |
| `claude-account` | no harness discovered (`harness-discovery.ts`), and no `ANTHROPIC_API_KEY` | `claude` then `/login`, or set an API key |
| `manifest-harnesses` | an agent in `agents/manifest.yaml` names a harness id that doesn't exist (today that stops start-up with an error) | which id, and the `harnesses.yaml` line to add |
| `gh` | Warning: missing or not signed in (needed only by projects with pull-request delivery) | `gh auth login` |
| `sandbox` | Warning: from `probeSandbox` (Linux: bubblewrap, socat, AppArmor; macOS: §3.4) | the existing per-problem fixes, moved here |
| `tmux` | Warning: missing (needed only by the coordinator's tmux host) | apt / brew line |
| `front-end` | the app or editor build is missing or older than its sources | `bun run build:app` / `build:editor` |
| `supervisor` | Warning: nothing restarts Wissel (restart-when-idle off) | the systemd or launchd install line (§3.3) |
| `exposure` | Missing: listening beyond loopback with no sign-in | the same steps as the "board is open to the network" owner task |

- **The command line:** `bun run doctor` (`scripts/doctor.ts`) prints
  the list grouped by state and exits 1 when any line is Missing. It works
  with the board stopped, which is the point.
- **The board:** `GET /setup/checks` returns the list. It needs
  `board.read`, or nothing when sign-in is off. Setup > Checks shows it,
  with a Run again button.
- **At start-up** the server logs one line per Missing or Warning check,
  in place of today's separate sandbox lines.
- **Needs you:** a Missing check that blocks every card (`claude-account`,
  `manifest-harnesses`) raises one owner task, which clears itself on the
  next pass.

### 3.3 The installer

`scripts/install.sh` is POSIX sh, tested on Ubuntu, Debian, Fedora and
macOS. It runs from a checkout (`sh scripts/install.sh`), or as
`curl -fsSL <raw URL> | sh`, which clones to `~/wissel` (or `--dir`)
first.

1. If `bun` is missing, it prints the bun.sh install line and stops. It
   doesn't pipe a second installer.
2. Runs `bun run setup`, a new root script that does `bun install` in
   root, `app/` and `pipeline-editor/`, then `build:editor` and
   `build:app`.
3. Runs `bun run doctor`, shows the list and goes on even when some lines
   are Missing.
4. With `--service` it installs and starts a user service:
   - **Linux:** a systemd user unit, `~/.config/systemd/user/wissel.service`,
     from `ops/systemd/wissel.service` (a new template). It has
     `Restart=on-failure`, `RestartForceExitStatus=75` and
     `KillMode=process`, so a tmux server started under it survives.
   - **macOS:** a launchd agent,
     `~/Library/LaunchAgents/dev.wissel.board.plist`, from
     `ops/launchd/dev.wissel.board.plist`. It has
     `KeepAlive.SuccessfulExit=false` and `AbandonProcessGroup=true`.
   - Without `--service`, it prints how to start the board by hand and how
     to install the service later.
5. Prints the board URL.

The installer never uses `sudo`. Missing system packages and the AppArmor
profile come out as the doctor's fix lines, and the user runs them.

### 3.4 macOS

- **Sandbox:**
  - On macOS, Claude Code's Bash sandbox uses Seatbelt (`sandbox-exec`,
    part of the OS), so it needs no bubblewrap, socat or AppArmor.
  - `probeSandbox` on `darwin` returns available when
    `/usr/bin/sandbox-exec` exists and a one-line profile runs
    (`sandbox-exec -p '(version 1)(allow default)' /usr/bin/true`).
    Otherwise it returns unavailable, with the problem.
  - `buildSandboxSettings` is unchanged. The bwrap-only worktree paths
    (`worktree.ts:954`) are skipped off Linux.
  - `bun run live-check:sandbox` must pass on a real Mac once. A card
    can't do that (no Mac, no signed-in `claude` on the runner), so F4
    escalates for the owner to run it (§8).
- **Crash recovery** (`crash-recovery.ts`): with no `/proc`, it finds
  orphaned card processes with `ps -axo pid=,ppid=,command=` and each
  process's cwd with `lsof -a -d cwd -p <pid> -Fn`, behind the same
  interface, so the Linux path stays as it is.
- **The host guard** (`host-guard.ts`): with no `/proc/meminfo`, free
  memory comes from `vm_stat` (free, inactive and purgeable pages × page
  size). The free-disk check already uses `statfs`.
- **Restart-when-idle** (`restart-when-idle.ts`): a third supervisor,
  `launchd`, detected from `WISSEL_SUPERVISOR=launchd`, which the plist
  sets. Exit 75 asks for a restart, as it does under systemd.
- **The tmux host** (`coordinator-tmux.ts`): `systemd-run` is already
  skipped off Linux. Under launchd, `AbandonProcessGroup` keeps the tmux
  server alive across board restarts. Under the plain script supervisor,
  the server is started with `setsid` where available, and otherwise
  documented as stopping with the board.
- **Tests:** every probe is injected and tested on Linux with
  `platform: "darwin"`. The macOS `fresh-clone` job runs the real code
  paths, except a signed-in `claude`.

### 3.5 No silent stalls

1. **The conflict card closes itself once its work has landed.** The PR
   watcher's tick and `ConflictResume.tick` both look at a conflict card
   in `review` whose source card (`Resolve merge conflict: <id>`, or the
   `conflict-for` link if F6 adds one) is:
   - `done` and landed (`cardLanded`), or
   - superseded by a card that is done and landed.

   They close it to `done`, remove its worktree when it holds no
   commits of its own, and log the reason ("its resolution landed with
   PR #89"). A conflict card with commits of its own is left alone and
   gets a Needs-you line.
2. **Close works without a merge target.** `worktreeHasChanges` falls
   back to the base the worktree was created from, recorded on the
   result as `worktree.base`, or else the repo's default branch, before
   giving up with "can't tell". The 2026-12-04 card had no `mergeTarget`,
   so `base` was undefined (`worktree.ts:1051`).
3. **The stall watch.** `src/services/stall-watch.ts` runs on the
   PR-watch interval. It raises one Needs-you line per card that has
   been in `review`, `pending-review`, `waiting` or `inbox` (not held)
   for longer than `WISSEL_STALL_AFTER` (default 2h, a board setting),
   with no new event, gate record or PR change. The line says which wait
   it is stuck on: an unmet start condition, a PR check that is red or
   pending, no reviewer, a conflict, or no harness free. It uses the
   same words as `describeCondition` and `needsYou`. It clears itself
   when the card moves. It never acts on its own: it only makes sure
   someone is told.

### 3.6 README and Getting started

- **README:**
  - The top paragraph says what Wissel is and who it's for: a board that
    runs Claude Code agents on cards, merges on green and asks you when it
    matters.
  - It drops "Personal research project", and keeps an honest line that
    it is early and changes often.
  - A "Requirements" table per OS, then the install command, then
    "Your first card".
- **Getting started** leads with install, then doctor, then the first
  card. The sandbox host setup moves under "If doctor says…".
- **The self-build story** (S, C and T workstreams) goes in a short
  "Built with itself" section linking the PRs.

## 4. API summary

| Method | Path | Who | What |
|---|---|---|---|
| GET | `/setup/checks` | `board.read` (anyone when sign-in is off) | The `SetupCheck[]` list (§3.2) |

Scripts:
- `bun run setup`
- `bun run doctor`
- `sh scripts/install.sh [--dir D] [--service] [--no-service]`
- `bun run fresh-clone:check` (CI)

## 5. Tests

- **`test/setup-checks.test.ts`:** each check's ok, warning and missing
  states, with probes injected on Linux and darwin, and the doctor's exit
  code.
- **`test/sandbox.test.ts`:** darwin available and unavailable.
- **`test/crash-recovery.test.ts`:** the `ps`/`lsof` path from fixture
  output.
- **`test/host-guard.test.ts`:** `vm_stat` parsing.
- **`test/restart-when-idle.test.ts`:** launchd detection.
- **`test/conflict-close.test.ts`:**
  - the source card landed;
  - its replacement landed;
  - the card has commits of its own;
  - the source isn't landed yet.
- **`test/worktree.test.ts`:** a `worktreeHasChanges` base fallback.
- **`test/stall-watch.test.ts`:**
  - each wait reason;
  - held cards are skipped;
  - the line clears on a move;
  - one line per card.
- **The installer:** `shellcheck` in CI, plus the fresh-clone job, which
  is its end-to-end test.
- **e2e:** Setup > Checks lists the stand-in's checks, and Run again
  refreshes them.

## 6. Build plan (cards)

Each card is one PR on `work/{key}-{slug}`, delivered and auto-merged as
in the T workstream.

| Key | Card | Waits for |
|---|---|---|
| F1 | Fresh-clone CI job and `scripts/fresh-clone-check.ts` (§3.1), with macOS `continue-on-error`; `bun run setup` (§3.3 step 2) | none |
| F6 | No silent stalls: conflict auto-close, Close without a merge target, the stall watch (§3.5) | none |
| F2 | Setup checks, `bun run doctor`, `GET /setup/checks`, Setup > Checks, start-up lines, the owner task (§3.2) | F1 |
| F5 | macOS processes: crash recovery, host guard, launchd supervisor, tmux under launchd, the launchd plist; removes macOS `continue-on-error` (§3.4) | F1 |
| F4 | The macOS sandbox probe, and the doctor's sandbox line per OS (§3.4). Escalates for the owner's live check on a Mac | F2 |
| F3 | `scripts/install.sh`, the systemd unit template, `--service` (§3.3) | F2, F5 |
| F7 | README and Getting started (§3.6) | F3, F4 |

Stages: F1 + F6, then F2 + F5, then F4 + F3, then F7.

## 7. Where it breaks

- **macOS can't be checked fully here.** The real `claude` sandbox on a
  Mac needs a signed-in account on a Mac. CI covers everything else. F4
  stops and asks for one live run.
- **GitHub's macOS runners** are slower, and their minutes count ten
  times. That is free for a public repo, but it lengthens CI by a few
  minutes. The job runs on PRs and on main.
- **`curl | sh`** is normal for developer tools, but some users won't run
  it. The checkout path (`sh scripts/install.sh`) does the same thing.
- **The stall watch could be noisy** on a busy board. The default of 2h
  and one line per card keep it down. The setting can raise the
  threshold.
- **Anthropic's terms** for products built on Claude Code accounts are
  not a code question. The README states plainly which accounts are
  supported (a Claude account in `claude`, or an API key).

## 8. Owner actions

- Run `bun run live-check:sandbox` on a Mac when F4 asks.
- Decide whether `fresh-clone` becomes a required check once it is
  green.
- Decide about your own board: it is still open to the network with no
  sign-in (the "board is open to the network" owner task).
