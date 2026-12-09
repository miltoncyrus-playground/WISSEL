# The coordinator

The coordinator is the part of Wissel that runs a piece of team work, not
just single cards. You group cards across one or more projects into a
**workstream**. Wissel then does the coordinating a person would
otherwise do by hand:
- it watches cards and pull requests;
- it decides small things, or asks the right person;
- it posts claims and ready-to-merge lines where the team reads them;
- it moves the ticket, and sends a digest.

It does all of this through one policy gate, so it never does more than
the workstream's rules allow.

## What it does

- **Watches.** Every trigger lands in one inbox: a card reaching review,
  failing or escalating; a PR's checks finishing or the PR going dirty,
  ready or merged; the host running short; a message from you.
- **Decides, inside limits.** Judgment runs as short read-only
  **decision cards** (plan the next cards, pick a default for an open
  question, triage red checks, resolve a conflict, answer the owner's
  comments). A decider only proposes. What happens is one gated action.
  A workstream can instead run a live **coordinator session** you can
  talk to; it acts through the same gate.
- **Gates everything.** Each action goes through the **policy gate**,
  which allows it, asks the decider, asks the owner, queues it for
  quiet hours, or denies it. The first matching rule wins:
  - the hard limits come first, and nothing written to the board can
    lift them;
  - then each project's `never` list, the duties, Shadow, quiet hours
    and `mustAsk`;
  - then the project's **role**;
  - and when nothing else matches, it asks you.

  Every decision is in an append-only log.
- **Acts, and says so.** Allowed actions run: start a card, raise an
  owner task, merge main forward into a PR, post to the workstream's
  **channel** (a Claude Docs doc) or chat, move the ticket. You see it
  all in the **coordinator window**.

## Roles: how much it may do

Each project in a workstream has a role:

| Role | What Wissel does there |
|---|---|
| `shadow` | Records what it would do, and does nothing. |
| `follow` | Works to a decider's answers: a decision becomes a question for the project's `decider`. |
| `decide` | Takes the decisions listed in `decideAlone` itself, as reversible Decisions you can flip; asks for the rest. |
| `decide-over` | Like `decide`, with the widest say. |

Alongside the role, `mustAsk` lists what it must always ask about, and
`never` lists what it must never do. A role changes only through its own
route, by the owner, with a confirm step.

## Using it well

A safe way to adopt it, step by step:

1. **Make a workstream** for one piece of work: `POST /workstreams`
   with its projects (each starting as `shadow`), the ticket, the
   channel doc, quiet hours and a digest schedule. Give each project a
   `decider` (the person to ask).
2. **Turn Shadow on** (`POST /admin/shadow {on: true}`, confirmed) and
   let it run for a day or two beside whoever coordinates today.
   `GET /workstreams/:id/shadow-report` puts what Wissel would have done
   next to what happened. If a team already has a coordinator, import
   its state first (`POST /workstreams/:id/import`, with `dryRun` to
   check).
3. **Hand over one duty at a time:** status, host, landing, review,
   channel-read, claims, ready-to-merge and arming. A duty the external
   coordinator still owns is denied to Wissel, so nothing is done twice.
4. **Widen roles slowly.** Move a project to `follow`, then to `decide`.
   List in `decideAlone` only the decision kinds you're happy for it to
   take alone (`decide-default` first), and keep anything risky in
   `mustAsk`. Use `never` for actions that must not happen in that
   project at all.
5. **Shape the work it starts.**
   - **Project card rules and templates:** every brief carries them.
   - **A review policy:** tiers, the reviewers per tier, and how many
     rounds (see [Review and delivery](review-and-delivery.md)).
   - **`files` on cards:** so overlapping work is flagged.

**Day to day**, open the coordinator window (in the app at
`/app#/coordinator`, or the **Coordinator** button on the board):
- **Conversation:** see what it's doing and send it a message. Hold
  any planned card you don't want started: planned cards wait
  `WISSEL_PLAN_HOLD_MINUTES` (10) before they run.
- **Owner tasks:** work through them; Done runs the task's check.
- **Decisions:** flip any decision you disagree with.
- **Log:** read what the gate allowed and denied, and why.
- **Settings:** change roles, duties and Shadow.

**What to watch:**
- **Owner tasks** are the things only you can do. They block what's
  waiting on them.
- **The gate log's denies:** a repeated deny usually means a rule to
  adjust, not a bug.
- **Lesson proposals** (`GET /lessons/proposals`): approve a project
  lesson to turn it into a card rule.
- **The evals:** run `bun run eval:decision-quality` after changing the
  decider or its prompts. The replay eval compares a recorded day.

**What it won't do:**
- **Hard limits:** it never pushes to main, arms a PR whose checks
  aren't green or whose head isn't the reviewed one, or posts outside
  the workstream's channel and chat.
- **Shared text is data:** nothing in a channel, PR, ticket or card can
  grant an approval or change a role.

## Reference

The rest of this page is the full reference, section by section.

## Workstreams and roles

A workstream is one piece of team work across projects (`POST
/workstreams {name, ticket?, spec?, projects, channel?, chat?,
quietHours?, digests?, coordinator?}`; `GET`, `PATCH` and `DELETE` on
`/workstreams/:id`). A project is in at most one workstream. Each
project in it has:
- a `role`:
  - `shadow`: record only;
  - `follow`: work to a decider's answers;
  - `decide`;
  - `decide-over`;
- an optional `decider`;
- `decideAlone`: the decision kinds it may take by itself;
- `mustAsk`: always asked;
- `never`: actions refused outright.

A role changes only through `POST
/workstreams/:id/projects/:projectId/role {role}`. The first call answers
409 with what would change, and the same call with `"confirm": true`
applies it. Only the owner may make it. A `PATCH /workstreams/:id` that
changes a project's role, decider, `decideAlone`, `mustAsk` or `never`
takes the same confirm step, and its 409 lists each change. Every
workstream or role write is a policy revision.

When the gate asks before acting, the owner task says what Wissel
proposes in words: the decider's answer and its reason. It also says how
to let Wissel take that kind of decision itself. A decision card's result
(`GET /tasks/:id/result`) keeps its parsed `decision`. Reviews of a
worktree are told that uncommitted changes are expected, because Wissel
commits them when it lands the card.

A card may name its `workstreamId`. Within a workstream a card's `key` is
unique across all its projects. A workstream with open cards can't be
deleted. The policy gate below reads the roles (`src/services/workstreams.ts`,
`docs/SDD-coordinator.md` §3.1, §4.13).

## The inbox

Every coordinator trigger goes through one persisted inbox:
- a card reaching review, failed or escalated;
- a PR's checks finishing, the PR going dirty, ready, merged or closed;
- the host guard holding;
- a message you send with `POST /inbox {text, workstreamId?}`.

Each event has a source-stable id, so seeing it again is a no-op. Its
timestamp is the server's, never one an agent wrote. Payloads from the
code host, a channel or a tracker are marked untrusted. A dispatcher
hands events to a handler per kind, oldest first. One that throws is
retried once and then marked failed. Most kinds are recorded only until
the gate and decision cards take them. `GET /inbox?unhandled=1&
workstream=<id>` and `GET /workstreams/:id/inbox` list them
(`src/services/inbox.ts`, §4.1).

## The policy gate and hard limits

Everything the coordinator does goes through one policy gate
(`src/services/policy-gate.ts`, §4.2). It is a pure function answering
allow, ask the decider, ask the owner, queue or deny, and the first
matching rule wins:
1. a hard limit;
2. the project's `never` list;
3. a duty an external coordinator owns;
4. Shadow (record only);
5. quiet hours, which queue outward actions;
6. `mustAsk`;
7. the role table, with `decideAlone` for decisions;
8. otherwise, ask the owner.

The hard limits are code plus `hard-limits.yaml`, never set from a
channel or a card. They deny:
- production targets you list;
- read-only repos;
- pushing to main or another long-lived branch;
- arming a PR whose base isn't main, or whose checks aren't green;
- posting outside the workstream's channel and chat.

Every decision goes to an append-only gate log (`GET
/workstreams/:id/gate-log`). A property test over random actions checks
that nothing a deny rule matches is ever allowed.

## The executor

The executor does what the gate allows and nothing else (`POST
/workstreams/:id/actions {action}`, `src/services/executor.ts`, §4.3):
- **Allowed:** a performer for the kind runs it: card start, owner
  task, restart when idle, merge-forward, a decision, a channel post, a
  chat post, and the ticket's transition and comment (these two write
  only with the tracker's `writeBack` on). A kind with no performer
  answers `unsupported`.
- **Shadow:** recorded only.
- **Ask:** raises an owner task naming who should decide.
- **Deny:** says which rule refused it.
- **Queue (quiet hours):** the action waits in a persisted outbound
  queue (`GET /workstreams/:id/outbound`), with its flush time. Each
  minute the queue is decided again, oldest first, so a rule changed
  overnight still applies. A queued push goes through the merge path
  and its gates again.

## Decision cards

Judgment runs as short decision cards (`src/services/decisions.ts`,
§4.4). A card labelled `decision` goes to the read-only `decider` agent.
Its brief fences the context as untrusted data, and its answer must end
with a ` ```decision ` block that fits its kind's schema. The decider
only proposes; the answer is one gated action, so the role decides what
happens. The kinds:
- **`plan-batch`:** proposes cards, each started as its own gated card.
  Plans start unless held: each card waits `WISSEL_PLAN_HOLD_MINUTES`
  (default 10; 0 starts at once) before it runs. The coordinator window
  lists them with Hold. Hold (`POST /tasks/:id/hold`) keeps a card that
  hasn't started from starting; Release (`POST /tasks/:id/release`) lets
  it start on the next sweep. `GET /workstreams/:id/plans` lists the
  workstream's cards that haven't started.
- **`decide-default`:** a default with its alternative and lean, kept
  as a Decision you can flip (`GET /workstreams/:id/decisions`, `POST
  /decisions/:id/flip`).
- **`triage-red`:** `retry` (deliver again), `fix-round` (back with the
  reason) or `spec-question` (an owner task).
- **`resolve-conflict`:** starts by itself when merge-forward's conflict
  integrator gives up (its card failed or escalated, or the card went
  past the integrator cap), one at a time per card. The answer is:
  - `card`, with how to resolve each file: a fix round on the same
    branch, reviewed and delivered again;
  - or `ask`: an owner task with the question.
- **`read-owner-comments`:** the owner's comments. A workstream's
  `reviewDoc` (`{"adapter": "claude-docs", "target": "<doc link>"}`) is
  read once a day, checked hourly (`WISSEL_OWNER_COMMENTS=0` turns that
  off). The reader is a read-only scribe: `claude -p` allowed only the
  Claude Docs read and query tools. New comments since the last read
  (the cursor is kept) start one decision.
  - Each answer is posted to the workstream's channel as a gated
    `answer` line.
  - Each follow-up starts as a card, unless held, like a plan.
  - `POST /workstreams/:id/owner-comments/read` reads now.
  - `POST /workstreams/:id/decisions/start` starts the decision with
    comments you give it.

A `follow` project turns the same answer into a question for its decider.
A workstream card whose PR checks go red starts a `triage-red` on its
own. `POST /workstreams/:id/decisions/start {kind, context, projectId?,
subjectId?}` starts one by hand.

## The coordinator session

A workstream can run its judgment in one long-lived Claude session
instead of decision cards (`docs/SDD-coordinator-session.md`). It gets
the workstream's events and your messages as turns, answers in the
coordinator window as it streams, and remembers the conversation. It
acts only through Wissel's tools, and every action it proposes goes
through the policy gate, so the rules above hold either way. Polling,
landing, PR watching, digests and claims stay in code.

**Turning it on:**
1. Turn sign-in on (`WISSEL_AUTH=tokens`, see
   `docs/guide/sign-in-and-permissions.md`). Without it, anyone who can
   reach the board could type to the session, so start refuses and says
   why.
2. Set the workstream's mode: `PATCH /workstreams/:id {"coordinator":
   {"mode": "session"}}`, or **Use the coordinator session** in the
   window. It needs `policy.edit` on the workstream and is a policy
   revision. The mode defaults to `cards`.
3. Trust the session's workspace once: `cd
   ~/.wissel/coordinator/<workstreamId> && claude`, accept the trust
   dialog, then `/exit`. Start raises an owner task with the exact
   command when it's missing. (A project's own coordinator shows this
   as a card in its pane instead; see "A project's coordinator" below.)
4. Start it: **Restart** in the window, or `POST
   /workstreams/:id/session/start`.

It runs on the first enabled `claude-cli` harness. With no turn for 10
minutes it exits, and the next event or message resumes it with
`--resume`, so waiting costs nothing.

**When decision cards run instead.** Cards take over, exactly as
before, when:
- the mode is `cards`;
- the session is `failed` (three crashes in a row; an owner task says
  so) or stopped;
- it reached today's spend cap;
- no `claude-cli` harness is free.

The Conversation tab says which one is in use, and why when it's cards.
Restart brings a failed or stopped session back.

**Spend cap.** `coordinator.dailySpendUsd` (default 5, at most 1000)
caps what the session spends in a UTC day. When it's reached, the
session stops for the day, cards take over, and an owner task says so.
It's back after UTC midnight. To go on the same day, raise the cap
(`PATCH /workstreams/:id {"coordinator": {"mode": "session",
"dailySpendUsd": 10}}`) and Restart. A PATCH with only `mode` keeps the
cap already set.

**Fresh starts.** The session starts fresh, with a new briefing from the
board and no `--resume`, when:
- the last turn's context passes 70% of the model's window (200k
  tokens, or 1M for a `[1m]` model);
- or at 04:00 in the workstream's timezone each day. That's its quiet
  hours' timezone, else its first digest's, else UTC. A session idle at
  04:00 only forgets its session id, so its next input starts fresh.

The transcript keeps the history, and the board keeps the state.

**Routes.** `GET /workstreams/:id/session` returns the row, the last
200 transcript entries and `judgment` (`{runsOn: "session"}` or
`{runsOn: "cards", reason}`). `GET .../session/stream` follows the
transcript (SSE). `POST .../session/messages {text}`, `.../start`,
`.../stop` and `.../restart` need `policy.edit`. Setting the mode back
to `cards` stops a running session.

### The tmux host: a session you can attach to

By default the session runs headless, on pipes (the **stream host**),
and you see it only through the chat or the Remote Control link. On the
**tmux host** it is the full interactive `claude` in a tmux session that
Wissel owns, one per workstream, and you can attach to it like any
Claude Code session you run yourself (`docs/SDD-coordinator-tmux.md`).
Wissel still drives it: events and your chat messages go in while it is
idle, the chat shows its transcript (read from claude's own session
file), and the spend cap, the fallback to decision cards and the policy
gate work as above.

**Choosing it.** In the window, **The session runs: in a terminal
(tmux)** beside the mode switch, or `PATCH /workstreams/:id
{"coordinator": {"host": "tmux"}}`. It needs `policy.edit` and is a
policy revision; a PATCH with only `host` keeps the mode. Changing the
host restarts a running session on the new one, resuming its
conversation. It needs `tmux` on the board's host.

**How it runs.** Wissel uses its own tmux server, `tmux -L wissel`, so
it never touches your own tmux. Where systemd is there the server runs
outside `wissel.service`, so a board restart leaves the session running
and the next board reconnects to it by name. Under launchd on macOS the
agent's `AbandonProcessGroup` does the same. Under
`bun run serve:supervised` the server is started with `setsid` where
that exists; where it doesn't (a stock Mac), the server stops with the
board's terminal session, and the next start begins a new one. An idle session stays up
(it costs nothing while it waits). Stop sends `/exit`, then ends the
tmux session.

**Typing while it works.** Wissel types into the session only while it
is idle and its prompt line is empty. If you are half-way through a
line, it waits and tries again. What it types is one short line ("2 new
events. Call wissel_inbox."); the session then reads the events, fenced
as untrusted, through its `wissel_inbox` tool. What you type in the
terminal goes straight to claude as your own turn, and the chat shows it
as yours.

**Attaching from a terminal.** The window's header shows the command,
with a Copy button:

```
tmux -L wissel attach -t wissel-coord-<first 8 of the workstream id>
```

or run `bun run coordinator:attach <workstream name or id>`, which looks
the workstream up and attaches. Detach with tmux's own key (`Ctrl-b d`)
and the session keeps running. Attaching and detaching show in the chat.

**Attaching from the browser.** The window gets a **Terminal** tab for a
tmux session: a real terminal (xterm.js) on the same tmux session, over
a websocket. Its header shows the session's state dot, a **Read-only**
badge when you can only watch, whether it is connected, **Reconnect**,
and the attach line. Everyone attached sees the same screen; the window
takes the size of whoever typed last, so another viewer's may look
cropped or padded.

**Who may use the browser terminal:**
- Sign-in must be on (`WISSEL_AUTH=tokens`). Without it the board
  refuses the terminal and the tab says why, since nobody could be told
  apart.
- `policy.edit` on the workstream lets you type. `board.read` gets a
  read-only terminal: you see the output, and your keys are dropped.
  Card runs and the session's own token never get one.
- The tab signs the websocket in with a short-lived personal token (it
  shows as "browser terminal" in your tokens and is revoked as soon as
  the terminal connects). The token goes in the first message, never in
  the URL, and the page must be on the board's own address.
- At most 3 browser terminals per session.
- Opening and closing a browser terminal is in the audit log and the
  chat (who, and whether read-only). Keystrokes are not logged; the
  transcript records what was submitted.

Remember that the terminal is a Claude session with Wissel's tools:
whoever types, its actions still go through the tools and the gate.

## The decisions channel

A workstream's channel is where its decisions show up for people
(`src/services/channel.ts`, §4.9). Wissel stays authoritative: an
allowed `channel.post` adds a message to Wissel's channel outbox, and the
workstream's adapter copies the batch out once per interval. Message
kinds: claim, release, ready-to-merge (with the full head sha), question
(options and a lean), answer, decision, status and handover.

The first adapter is `claude-docs`, with the workstream's `channel`
being `{adapter: "claude-docs", target: <doc link>}`. Its scribe is one
short `claude -p` run per batch on the first enabled claude-cli account,
allowed only the Claude Docs tools. It appends the lines to the doc and
returns the block id of each, which Wissel records. An empty outbox
starts no run, a failed run leaves the batch pending, and a line the
scribe didn't confirm is marked failed. `GET /workstreams/:id/channel`
shows the outbox, and `POST .../channel/flush` posts now. Reading the
channel back is off unless `WISSEL_CHANNEL_READ_MS` is set.

## The ticket and chat

A workstream's `ticket` follows its cards (`src/services/tracker-rules.ts`,
§4.10). Its decision, review and merge-forward cards don't count. The
ticket moves forward only, once per stage:
- "in progress" when its first card starts;
- "in review" once every card is an open PR;
- "done" once all are merged.

Each move is a gated `ticket.transition` plus one `ticket.comment` naming
the merged PRs. Both write only when the tracker's `writeBack` is on. It
stays off for now, so a move is decided and logged but nothing is
written. With a tracker set up, a workstream needs its ticket before its
first card.

Chat is a Slack adapter for `chat.post`, which posts only to the
workstream's `chat` channel. Set it up in `integrations.yaml`:

```yaml
chat:
  kind: slack
  tokenEnv: TEAM_SLACK_BOT   # the variable's NAME; the token is never stored
```

## Digests

A workstream's `digests` (cron and timezone) send a fixed digest built
from Wissel's own numbers, with no model call:
- live cards against the cap;
- PRs by state;
- what waits on the decider;
- open owner tasks;
- what quiet hours are holding;
- host load, memory and disk.

It goes through the gate to the workstream's chat, else as a status line
on its channel, so quiet hours queue it. A restart never sends a backlog.
`GET /workstreams/:id/digest` previews it, and `POST` sends it now
(`src/services/digests.ts`, §4.11).

## Duties, Shadow and import

While a team moves from an external coordinator to Wissel, each duty
switches over on its own (`src/services/duties.ts`, §4.13). The duties
are status, host, landing, review, channel-read, claims, ready-to-merge
and arming. A duty the external coordinator still owns is denied by the
gate, so nothing is done twice. `GET /workstreams/:id/duties` lists
them, and `POST /workstreams/:id/duties/:duty {owner: "external" |
"wissel"}` switches one.

**Shadow** (`POST /admin/shadow {on}`) runs the whole coordinator
record-only. The gate allows in shadow mode and nothing acts. `GET
/workstreams/:id/shadow-report` sets what Wissel would have done beside
what actually happened: channel entries, PRs opened, armed and merged.

Both switches are owner only, take a confirm step (the first call
answers 409 with what would change, `"confirm": true` applies it), and
each is a policy revision.

A team that already has a coordinator imports its state with `POST
/workstreams/:id/import` (owner only, a policy change;
`src/services/import.ts`, §7). Import creates nothing:
- `items`, as JSONL or a list of `{key, cardId?, pr?, sha?, round?}`,
  match cards already on the board, by id or by key in the workstream.
  A match gets its key, workstream, round and PR (which needs the full
  head `sha`). A different existing key or PR, or a key another card
  already uses, is reported as a conflict and left alone.
- `rules {projectId, cardRules?, cardTemplates?}` become that project's
  settings.
- `channelCursor` is where channel reading starts.
- `schedule {digests?, quietHours?}` goes onto the workstream.

`"dryRun": true` reports all of it and changes nothing. Then: Shadow for
a day or two, and hand over one duty at a time.

## Lesson scopes

Each curated lesson in `memory/lessons.md` gets a scope, the first line
under its `##` heading (`src/services/lessons.ts`, §4.15):
- **`Scope: wissel`:** a problem with Wissel's own environment.
  Approving it raises an owner task to file it as an issue. It never
  becomes a prompt line.
- **`Scope: project`:** a standing rule. Approving it with a `projectId`
  appends it to that project's `cardRules`, and nothing is applied
  without that approval.
- **`Scope: path:<glob>`:** code knowledge for an area. It matches a
  card through the card's planned `files` (`GET /tasks/:id/lessons`).

`GET /lessons` lists the lessons, `GET /lessons/proposals` the owner's
proposals, and `POST /lessons/:key/approve` or `.../reject` decides one
(owner only). Prompt injection stays as `WISSEL_MEMORY_INJECTION` says:
scoped lessons aren't injected yet.

## Claims, ready-to-merge and the evals

On its own, through the gate, Wissel posts a **claim** to a workstream's
channel when one of its cards starts, and a **ready-to-merge** (with the
full head) when its PR becomes ready. In Shadow those are would-records,
and the **replay eval** (`bun run eval:replay [day.jsonl
coordinator.json]`, `src/services/replay.ts`, §8) measures them. It runs
a recorded day (cards, moves, PR states, channel entries) through an
in-memory Wissel in Shadow. It then compares the would-records with what
the team's coordinator did: ready-to-merge agreement (target 95%),
claims, and would-be hard-limit violations (target zero). The bundled
day is an invented example; a team's own recording uses the same
shapes.

The **decision-quality eval** (`bun run eval:decision-quality`, §8) has
the real `decider` answer 10 fixed, invented cases: red gates,
conflicts, open questions, a plan and owner comments. It judges schema
validity and agreement with each case's known good answer in code, and
passes at 9 of 10 valid and 8 of 10 agreeing. Each run's scores are kept
in `eval/history/decision-quality.jsonl`, so they can be compared over
time. It makes real model calls (see `eval/README.md`).

## A project's coordinator

Each project can have its own coordinator: a chat pane where you tell
the board what to do (`docs/SDD-project-coordinator.md`). Behind it is a
workstream with only that project (`projectHome`), made the first time
you open it, and kept out of the Workstreams list. Its session runs on
the tmux host. Everything else works as for any workstream: the session
row, transcript, decisions, inbox and `/workstreams/:id/...` routes.

- **Open:** `POST /projects/:id/coordinator/open` makes the workstream
  if needed, sets `coordinator.wanted` and starts the session when it
  isn't up. `GET /projects/:id/coordinator` reads it.
- **Kept up:** while `wanted` is set, the session host starts it again
  after a crash (waiting 1, 5, then 30 minutes), and reconnects to it
  after a board restart. It skips a session paused at the spend cap, or
  one whose start would be refused, and the pane says why.
- **Stop:** ⋯ Stop (`POST /projects/:id/coordinator/stop`) clears
  `wanted` and stops it. Decision cards cover judgment until you open it
  again.
- **The pane:** a title line (the project, the status dot, ⋯), the chat
  and one box, "Tell the board what to do". ⋯ holds Claude coordinator
  session (the live session in a browser terminal), Decisions, Log,
  Settings, Stop and Restart, and spend today.

**Its policy.** When the project already has exactly one workstream
with only that project, the coordinator takes that workstream's role,
decider and lists. Otherwise it starts as role `decide` with nothing in
`decideAlone`, so it asks before it acts. Widen it in ⋯ Settings.

### First run: trusting the coordinator's folder

Claude Code must trust the folder a session runs in, and it trusts
folders by exact path. Each project's coordinator runs in
`~/.wissel/coordinator/<workstreamId>`.

Claude Code has no supported flag, setting or environment variable that
trusts a folder for an interactive session without its prompt (checked
against Claude Code 2.1.x and its docs on 2026-12-08). Only `claude -p`
skips the prompt, and the coordinator session is interactive. Wissel
never edits Claude Code's own config files, such as `~/.claude.json`, to
trust it for you.

So the first time, the pane shows one card in place of the problem
line:

> One-time setup: let Claude Code trust Wissel's coordinator folder.
> Run `<command>` in a terminal on this host, then press Check again.

The command is exact for this coordinator, for example `cd
/home/you/.wissel/coordinator/<workstreamId> && claude`. When the
harness sets `CLAUDE_CONFIG_DIR`, the command sets it too, so the trust
lands on the account the session uses. Copy puts the command on the
clipboard. Run it, choose Yes at Claude Code's trust prompt, type
`/exit`, then press **Check again**. Wissel checks the trust again and
starts the session. Once the folder is trusted the card never comes
back. A folder that is already trusted starts without the card.

For a project's coordinator the card replaces the owner task that other
workstreams get for the same step.

### Migration from a workstream per project

Nothing changes until you open a project's coordinator, and nothing is
deleted:
- **Existing workstreams** keep working as they are, with their window
  in the Workstreams list. Multi-project workstreams are not changed at
  all.
- **The first open** of a project makes its coordinator. When the
  project has one workstream with only that project, the coordinator
  takes that workstream's policy. For WISSEL that is "Ready for first
  users".
- **That old workstream's session is stopped**, since the project's
  coordinator now takes over. The workstream stays in the Workstreams
  list with its policy, decisions, transcript and conversation, and you
  can start its session again from its window. Later opens don't stop
  it again.

## The coordinator window

The **coordinator window** is in the app at `/app#/coordinator`, and on
desktop through the rail's Coordinator link (§4.14). On the classic
board, the top bar's **Coordinator** button docks the same window on the
right: beside the board on a wide screen, over it on a narrow one. It is
the app's window in embed mode (`/app?embed=1`, with no rail or tab bar).
The dock remembers whether it is open and which window it showed. It lists the
workstreams, and each one's window (`#/coordinator/<id>`) has a header:
each project's role and decider, Shadow, the channel, chat and quiet
hours. It then has four tabs, five for a session on the tmux host:
- **Conversation:** first, which judgment runs (the session, or
  decision cards and why), with a switch between the two modes and the
  host the session runs on (in the background, or in a terminal). In
  mode `cards`: planned cards that haven't started, each with Hold or
  Release; what reached the inbox; your messages (Send); and open owner
  tasks with their steps as tick-boxes and a Done that runs the task's
  check. In mode `session` it is the session's chat:
  - a header with the state, today's spend against the cap, context
    use, the "open in Claude" link, Stop and Restart, and for a tmux
    session the attach command with Copy;
  - the transcript as it streams, with each tool call's gate verdict;
  - then the message box, the planned cards and the owner tasks.
- **Terminal** (a tmux session only): the session itself in a browser
  terminal, with the state dot, the Read-only badge when you can only
  watch, Reconnect and the attach command. See "The tmux host" above.
- **Decisions:** each decision with Flip.
- **Log:** the channel outbox and the gate's decisions.
- **Settings:** each project's role, each duty's owner, and Shadow. A
  change shows the server's own confirm text first, and only Confirm
  applies it.

---

[Back to the README](../../README.md)
