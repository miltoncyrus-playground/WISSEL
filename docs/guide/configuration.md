# Configuration

## Settings and start-up variables

The board's behaviour switches live in **Setup > Settings**, where the
owner changes them while the board runs. The variables that guard the
front door, the protections and where things live stay as start-up
environment variables. See `docs/SDD-settings-tab.md`.

### How a setting gets its value

Each setting in Setup > Settings takes its value from the first of:

1. **Its `WISSEL_*` variable, if set when the board started.** The
   variable still wins. The setting shows "set by `WISSEL_*` at start"
   and is read-only on the page. The variable is read once at start, so
   a running board never changes because its environment changed.
2. **The value saved on the page** ("changed by <who> on <date>").
3. **The default.**

So a systemd unit with `Environment=WISSEL_*` lines keeps working as
before. To hand a switch to the page, remove its line from the unit and
restart once; from then on the page sets it, with no further restarts.

Changing a setting needs `host.admin`. The page shows what will change
(from, to, and when it applies) and waits for **Confirm**; **Cancel**
changes nothing. Each change is recorded in the audit as a policy
revision. **Use default** (`DELETE /settings/:key`, with the same
confirm step) goes back to the default.
The same calls are open to scripts: `GET /settings`,
`POST /settings/:key {value}` (answers 409 with the confirm message
until sent again with `"confirm": true`).

When the variable is set, a flag that defaults to off turns on with
exactly `1` or `true` (lower case); anything else is off, and the page
then shows it locked off. Three flags differ:

- `WISSEL_HOST_GUARD` turns on only with exactly `1`. `true` reads as off.
- `WISSEL_REVIEW_GUARD` also accepts `on` and `yes`, in any case.
- `WISSEL_PARALLEL_HINT` also accepts `on`, in any case.

The switches that default to on are turned off like this:

- `WISSEL_AUTO_MERGE`: `0`, `off`, `false` or `no`, in any case.
- `WISSEL_REMOTE_CONTROL`: `0` or `false`, in any case.
- `WISSEL_PR_WATCH` and `WISSEL_OWNER_COMMENTS`: only exactly `0`.

"Applies" says when a change takes effect: the next sweep of the
orchestrator, the next card run, the next result or verdict, the next
request, or "timer restarts" (the job's timer is cleared and re-armed
straight away; turning it off stops it, turning it on starts it).

### Moved to Settings

#### Running work

| Setting key | Variable | Default | Applies | What it does |
|---|---|---|---|---|
| `orchestrator` | `WISSEL_ORCHESTRATOR` | off | next sweep | Route new cards automatically. Turning it off stops new routing; running cards finish. |
| `executeWriteTier` | `WISSEL_EXECUTE_WRITE_TIER` | off | next sweep | Run write-tier agents locally in a worktree instead of handing them off. Only matters with `orchestrator` on. |
| `maxConcurrentTasks` | `WISSEL_MAX_CONCURRENT_TASKS` | unlimited | next sweep | Cap on tasks the automatic sweep runs at once (1 or more; empty for no cap). Manual **Run** ignores it. |
| `sweepSpendCeilingUsd` | `WISSEL_SWEEP_SPEND_CEILING_USD` | unlimited | next sweep | Stop the automatic sweep once recorded spend for the current UTC day reaches this (0 or more; empty for no ceiling). |
| `autoChain` | `WISSEL_AUTO_CHAIN` | off | next sweep | Run only the review and rework loop on its own: a card in a review lineage (a review, or the rework a reviewer asked for) is routed and run, write tier included; every other card waits for a human **Run**. Ignored when `orchestrator` is on. `docs/SDD-auto-chain.md`. |
| `autoMerge` | `WISSEL_AUTO_MERGE` | on | next verdict | Off stops an approved review from landing its card by itself (the reviewer agent's `autoMerge`): the card waits in `review` for a human **Merge**. As a variable, `0`, `off`, `false` or `no` turns it off. `docs/SDD-merge-target.md`. |
| `reviewGuard` | `WISSEL_REVIEW_GUARD` | off | next result | Check what a write-tier card actually changed before handing it to the reviewer: a worktree with no changes goes straight to `review` for a human (no reviewer, so a report-only card can't loop on pushbacks), and a rework whose diff is identical to what the last review saw escalates instead of being reviewed again. Empty sandbox stub files don't count as changes. |
| `parallelHint` | `WISSEL_PARALLEL_HINT` | off | next run | Add a paragraph to every claude-cli run's prompt asking for independent reads and checks in one turn and parallel read-only sub-agents. `docs/SDD-parallel-hint.md`. |
| `remoteControl` | `WISSEL_REMOTE_CONTROL` | on | next run | Every claude-cli card run (board cards and pipeline steps, not Ask) gets a Remote Control session you can follow and steer from claude.ai/code or the Claude app. The live output shows the link. |

#### Background jobs

| Setting key | Variable | Default | Applies | What it does |
|---|---|---|---|---|
| `memoryCuration` | `WISSEL_MEMORY_CURATION` | off | timer restarts | Periodically distill session history into `memory/lessons.md`. |
| `memoryIntervalHours` | `WISSEL_MEMORY_INTERVAL_HOURS` | 24 | timer restarts | How often curation checks if it's due. |
| `memoryInjection` | `WISSEL_MEMORY_INJECTION` | off | next run | Add `memory/lessons.md` to every claude-cli/codex-cli prompt. Curation keeps running either way. |
| `autoArchive` | `WISSEL_AUTO_ARCHIVE` | off | timer restarts | Archive `done` cards 24h after `doneAt`. |
| `archiveCheckIntervalHours` | `WISSEL_ARCHIVE_CHECK_INTERVAL_HOURS` | 1 | timer restarts | Auto-archive check interval. |
| `modelRefresh` | `WISSEL_MODEL_REFRESH` | off | timer restarts | Refresh the model catalog (valid model ids per harness). |
| `modelRefreshIntervalHours` | `WISSEL_MODEL_REFRESH_INTERVAL_HOURS` | 24 | timer restarts | Model catalog refresh interval. |
| `mergeHealth` | `WISSEL_MERGE_HEALTH` | off | timer restarts | Detect repos left mid-merge (`.git/MERGE_HEAD`) and show a banner. Never auto-resolves. |
| `mergeHealthIntervalHours` | `WISSEL_MERGE_HEALTH_INTERVAL_HOURS` | 1 | timer restarts | Merge-health check interval. |
| `prWatch` | `WISSEL_PR_WATCH` | on | timer restarts | The PR watcher, which reads every delivered card's PR once a minute with `gh` (read-only). |
| `stallAfterMinutes` | `WISSEL_STALL_AFTER` | 120 (2h) | next sweep | The stall watch, on the PR watcher's clock: a card that has sat in review, pending review, ready or inbox (not held) this long with no move, result or PR change gets one Needs you line naming what it waits on. It never acts on the card. The variable takes minutes or `2h`, `90m`, `1d`; `0` turns it off. |
| `hostGuard` | `WISSEL_HOST_GUARD` | off | next reading | The host guard: new cards are held while the host is short of room, and an owner task says why. |
| `hostGuardLoadPerCore` | `WISSEL_HOST_GUARD_LOAD_PER_CORE` | 3 | next reading | Hold when the 1-minute load reaches this many per core. |
| `hostGuardMinMemoryPct` | `WISSEL_HOST_GUARD_MIN_MEMORY_PCT` | 20 | next reading | Hold when less than this share of memory is available. |
| `hostGuardMinDiskGb` | `WISSEL_HOST_GUARD_MIN_DISK_GB` | 30 | next reading | Hold when the disk under `~/.wissel` (worktrees) has less free than this. |
| `hostGuardMinTempGb` | `WISSEL_HOST_GUARD_MIN_TEMP_GB` | 2 | next reading | Hold when a project's temp directory (its `env.TMPDIR`, else the system's) has less free than this. |

#### Coordinator

| Setting key | Variable | Default | Applies | What it does |
|---|---|---|---|---|
| `channelIntervalMs` | `WISSEL_CHANNEL_INTERVAL_MS` | `900000` (15 min) | timer restarts | How often each workstream's pending channel messages are posted, as one scribe run per workstream (60000 or more). `0` posts only on `POST /workstreams/:id/channel/flush`. |
| `channelReadMs` | `WISSEL_CHANNEL_READ_MS` | `0` (off) | timer restarts | How often the channel is read back for other people's entries (one scribe run per workstream each time, 60000 or more); they land in the inbox as untrusted `channel.entry` events. |
| `ownerComments` | `WISSEL_OWNER_COMMENTS` | on | next hourly check | The daily read of each workstream's `reviewDoc` for owner comments (checked hourly, one read-only scribe run per doc a day). |
| `planHoldMinutes` | `WISSEL_PLAN_HOLD_MINUTES` | 10 | next plan | How long a plan's cards wait before they run, so the owner can hold them (0 to 1440). See [The coordinator](coordinator.md). |

#### Audio and voice

| Setting key | Variable | Default | Applies | What it does |
|---|---|---|---|---|
| `ttsUrl` | `WISSEL_TTS_URL` | `http://127.0.0.1:8880` | next request | Local Kokoro-FastAPI service the "Make audio" pipeline step calls. |
| `ttsVoice` | `WISSEL_TTS_VOICE` | `af_heart` | next request | Kokoro voice for that step. |
| `sttUrl` | `WISSEL_STT_URL` | `http://127.0.0.1:8000` | next request | Local speaches service (OpenAI-compatible speech to text) Ask's voice notes go to. |
| `sttModel` | `WISSEL_STT_MODEL` | `Systran/faster-whisper-small` | next request | Whisper model speaches uses (`Systran/faster-whisper-base` if small is too slow). |
| `sttLanguage` | `WISSEL_STT_LANGUAGE` | unset | next request | ISO 639-1 code for voice notes; unset lets Whisper detect it. |

### Start-up only

These are read once at start and cannot be changed from the page.
Setup > Settings lists them read-only in its last panel, "Set at
start-up", with each one's value at start. None of them holds a secret.
Change them in the systemd unit (or the shell) and restart.

#### The front door

Authentication is configured at start, never from the database
(`docs/SDD-identity-and-permissions.md` §4.2). Otherwise anyone who
could change a setting could open the board or turn sign-in off.

| Variable | Default | What it does |
|---|---|---|
| `WISSEL_BIND` | `127.0.0.1` | Address the board listens on. Anything outside loopback refuses to start without `WISSEL_ALLOW_OPEN_BIND=1`. |
| `WISSEL_ALLOW_OPEN_BIND` | off | Allow a non-loopback `WISSEL_BIND` without sign-in: start-up warns and raises an owner task. Not needed with `WISSEL_AUTH=tokens`. |
| `WISSEL_PORT` | 8787 | HTTP port. |
| `WISSEL_AUTH` | off (single owner) | `tokens` turns sign-in on: every request but health, version and the sign-in page needs a session or an API token (see [Sign-in and permissions](sign-in-and-permissions.md)). |
| `WISSEL_PUBLIC_URL` | `http://localhost:<port>` | The board's address as people reach it: the base of the bootstrap link, and `https://` makes the session cookie `Secure`. Required behind a proxy or a custom domain (see below). |

The board refuses requests from other websites, with or without sign-in:

- The `Host` header must be `localhost`, an IP address, this machine's
  name (also with `.local`), `WISSEL_BIND`, or the host of
  `WISSEL_PUBLIC_URL`. Any other name gets 403.
- A write that carries an `Origin` must come from the board's own address.
- A write with a body must be `Content-Type: application/json` (`/voice`
  takes multipart, the sign-in form is form-encoded). Anything else gets 415.

#### Protections

No board write may lift a hard limit or the sandbox
(`docs/SDD-identity-and-permissions.md` §6), so these never move to the
page.

| Variable | Default | What it does |
|---|---|---|
| `WISSEL_WRITE_SANDBOX` | on | Run write-tier Bash inside Claude Code's OS sandbox when the startup preflight finds it can start (see "One-time host setup" in [Getting started](getting-started.md)). `off` (or `0`/`false`) forces the allowlist mode. |
| `WISSEL_HARD_LIMITS_PATH` | `hard-limits.yaml` | The coordinator's hard limits, read once at start: `production` (`accounts`, `clusters`, `hosts`, patterns with `*`) and `readOnlyRepos`. Missing means only the built-in limits. |

#### Where things live

The board needs these before it can read anything, settings included:
the settings themselves are stored in `WISSEL_DB_PATH`.

| Variable | Default | What it does |
|---|---|---|
| `WISSEL_DB_PATH` | `~/.wissel/board.sqlite` | Board database, settings included. |
| `WISSEL_TELEMETRY_PATH` | `~/.wissel/telemetry.jsonl` | Per-run cost and outcome log. |
| `WISSEL_HARNESSES_PATH` | `harnesses.yaml` | Harness manifest. |
| `WISSEL_MCP_SERVERS_PATH` | `mcp-servers.yaml` | MCP server registry. |
| `WISSEL_MEMORY_PATH` | `memory/lessons.md` | Lessons file location. |
| `WISSEL_MODELS_CACHE_PATH` | `~/.wissel/models-cache.json` | Model catalog cache. |
| `WISSEL_INTEGRATIONS_PATH` | `integrations.yaml` | Where the ticket tracker config is read from. The env vars it names (`JIRA_EMAIL`, `JIRA_API_TOKEN` in the example) hold the credentials. See "Git and tickets". |
| `WISSEL_AUDIO_DIR` | `~/.wissel/audio` | Where each run's MP3 is written and served from; Ask's spoken replies go in its `ask/` folder. |

#### Set once, or by tools

These are set by a script, read once on the first start, or belong to
the CLI or the tests rather than the running board.

| Variable | Default | What it does |
|---|---|---|
| `WISSEL_OWNER_HANDLE` | the OS user | Handle of the single-owner principal every action is attributed to (`GET /me`, `GET /audit`). Read once, on the first start against a database. |
| `WISSEL_SUPERVISOR` | unset | `script` when `bun run serve:supervised` started Wissel (the script sets it), `launchd` under the macOS launchd agent (`ops/launchd/dev.wissel.board.plist` sets it). With either, or under systemd, `POST /admin/restart-when-idle` is allowed; with none it is refused. |
| `WISSEL_COMMIT` | from git | Commit to report when there's no `.git` (`src/core/version.ts`). |
| `WISSEL_CONCIERGE_SCRIPT` | unset | e2e only: Ask's concierge answers from this JSON script (`e2e/fixtures/concierge-script.json`) instead of `claude -p`. Leave unset in real use. |
| `WISSEL_COORDINATOR_SESSION_SCRIPT` | unset | e2e only: the coordinator session runs on a one-harness stand-in pool, in a workspace under the temp folder, with this JSON script for the stand-in `claude` (`e2e/fixtures/coordinator-session-script.json`). Leave unset in real use. |
| `WISSEL_API_URL` | `http://localhost:8787` | Server the CLI (`src/cli.ts`) talks to. |
| `WISSEL_TOKEN` | unset | The CLI's API token when sign-in is on (sent as `Authorization: Bearer`). |

## `harnesses.yaml`: accounts

A harness is a tool (`claude-cli`, `codex-cli`, `anthropic-api`) plus an
account. At startup wissel auto-detects every authenticated `~/.claude*`
profile, `~/.codex`, and every `ANTHROPIC_API_KEY` / `ANTHROPIC_API_KEY_<NAME>`
in the environment (`src/core/harness-discovery.ts`), then layers
`harnesses.yaml` on top: an entry with the same id overrides the detected
one. Manual entries are re-checked and reported disabled if not
authenticated on this machine.

Per harness: `enabled`, `model` (default model for runs on it), and
`maxConcurrent` (at the cap it counts as busy). Enable, disable and set
the model from Setup > Harnesses (`POST /harnesses/:id/enable`,
`/disable`, `/model`); changes are written back to `harnesses.yaml`.
Disabling stops new work only. See `docs/SDD-execution-harnesses.md`,
`docs/SDD-harness-enable-disable.md`.

Whose account it is: `ownerPrincipalId` names a principal (`owner` is
the instance owner, see `GET /me`), and `shared: true` lets others use
it. A harness with an owner and no `shared` runs only cards its owner
authorized; anyone else's card waits for one it may use. No owner means
anyone's, as before. Each run's telemetry names its harness and
principal, `bun run usage:report` splits spend by both, and a 429, an
exhausted balance or a lapsed sign-in is logged as a `harness.limit`
event naming the owner (`docs/SDD-identity-and-permissions.md` §4.7).

## `agents/manifest.yaml`: the fleet

Each agent declares `tier` (`readonly` or `write`), `executor`, `tags`,
`whenToUse`, `handoffs`, `trustLevel`, `autoMerge`, and
`costProfile.model`. Optional `harnesses: [id, ...]` is an ordered
preference: each run takes the first listed harness that is enabled and
under capacity, otherwise the task waits. It never runs on an unlisted
harness. A card's `harnessOverride` wins over the list. An unknown id, or
a harness of the wrong tool, stops startup
(`docs/SDD-agent-harness-preference.md`).

`toolAccess` takes `read`, `write`, `bash` and `web`. `web` gives a
`tier: readonly`, `executor: readonly` agent WebSearch and WebFetch, still
in plan mode; on any other agent it stops startup
(`docs/SDD-ai-news-podcast.md` §3.1).

Model per run (`src/core/model-resolution.ts`): `task.model`, else the
harness's `model`, else the agent's `costProfile.model`
(`docs/SDD-model-selection.md`).

## `mcp-servers.yaml`: tools agents can reach

Registry of MCP servers (stdio or http) with per-tool `trust`. Managed
from Setup > MCP servers (`/mcp-servers`). A tool call marked
`approval-required` shows up in Needs you for approve/deny
(`docs/SDD-mcp-orchestration.md`, `docs/SDD-mcp-server-registration.md`).
The checked-in file registers none.

## `integrations.yaml`: the ticket tracker

Optional, git-ignored; copy `integrations.example.yaml`. Names a Jira site
and the environment variables holding the email and API token, an optional
project filter, and `writeBack`. Only the first entry is used. Setup is
walked through in [Git and tickets](git-and-tickets.md).

---

[Back to the README](../../README.md)
