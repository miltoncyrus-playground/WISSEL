/**
 * Hand-maintained map from source file paths to the e2e spec file(s)
 * that actually exercise them, plus the pure (no git, no filesystem, no
 * Playwright) resolution logic that turns a list of changed paths into
 * a list of affected specs.
 *
 * This is deliberately NOT an automatic/clever dependency inference —
 * every rule below is a specific claim this author verified by reading
 * the actual spec files and source (grep citations in each rule's
 * description). An explicit map that's wrong in an *obvious* way is
 * easier to fix than a heuristic that's wrong in a subtle one.
 *
 * Safety invariant: a path that matches no rule below resolves to the
 * FULL suite, never to nothing. See resolveAffectedSpecs's fallback.
 *
 * THIS MAP (AND THE SCRIPT THAT USES IT, scripts/e2e-affected.ts) IS A
 * SPEED TOOL FOR FAST ITERATION. IT IS NOT A SHIPPING GATE. A scoped
 * pass only proves the spec(s) it ran are green — it never proves
 * nothing else broke. Always run the full suite (`bun run test:e2e`)
 * before merging/shipping.
 */

/** "ALL" means "run every spec" — used both for files that are
 *  genuinely broad/shared (documented, intentional) and as the
 *  fallback for any path this map doesn't recognize at all. */
export type SpecList = string[] | "ALL";

export interface FileRule {
  /** Human-readable justification, shown in the CLI's output so the
   *  "why" is visible, not just the "what". */
  description: string;
  match: (path: string) => boolean;
  resolve: (path: string, changedLines: string[] | undefined) => SpecList;
}

/** Only board.html's theme toggle (CSS tokens, #themeToggle markup, and
 *  the applyTheme/restore-on-load JS) uses the word "theme" — verified
 *  live via `grep -n "theme\|Theme" src/api/public/board.html`: every
 *  one of the ~17 hits is in the :root[data-theme] CSS blocks, the
 *  #themeToggle markup, or the applyTheme/restoreTheme JS functions.
 *  Nothing else in the file's ~3900 lines happens to contain the
 *  substring, so matching on it is safe, not just convenient. */
const THEME_MARKER = /theme/i;

/** board.html is one monolithic page. Verified (grep) it contains the
 *  markup/JS for: the theme toggle, the new-task form (#ntTitle etc.),
 *  the projects panel (#projLocalForm etc.), the live-output panel
 *  (#liveOutputPanel, calls renderTaskOutputRows), the Pipelines
 *  page (#pipelinesPage) whose New pipeline link pipeline-editor.spec.ts
 *  follows and pipelines.spec.ts drives, and the Schedules panel, the
 *  schedule editor (#schedDrawer) and Start at that schedules.spec.ts
 *  drives (docs/SDD-schedules.md §3.7, §4).
 *  So any change to the file that isn't provably confined to the theme
 *  section (see THEME_MARKER) conservatively triggers every spec that
 *  touches board.html at all. */
const BOARD_HTML_DEFAULT_SPECS: string[] = [
  "theme.spec.ts",
  "board.spec.ts",
  "new-task.spec.ts",
  "projects.spec.ts",
  "live-task-output.spec.ts",
  "pipeline-editor.spec.ts",
  "pipelines.spec.ts",
  "schedules.spec.ts",
  // User mode re-words the whole board (src/api/public/user-mode-client.js)
  // and proves operator mode unchanged, so any board change can break it.
  "board-user-mode.spec.ts",
  // Setup > Members and Audit (board-members.js) live in board.html.
  "members.spec.ts",
  // Setup > Settings' board settings (board-settings.js) live in board.html.
  "settings.spec.ts",
  // Setup > Checks (board-checks.js) lives in board.html.
  "setup-checks.spec.ts",
  // The Projects tab's Coordinator button opens the dock
  // (docs/SDD-project-coordinator.md §4.1).
  "project-coordinator.spec.ts",
];

/** board.html itself (not its JS modules) also carries the header link
 *  to /app that app.spec.ts follows (docs/SDD-wissel-app.md §3.1). */
const BOARD_HTML_FILE_SPECS: string[] = [...BOARD_HTML_DEFAULT_SPECS, "app.spec.ts"];

function resolveBoardHtml(changedLines: string[] | undefined): SpecList {
  // No hunk content available (e.g. a rename, or a diff this script
  // couldn't read) — can't prove the change is theme-only, so fall
  // back to the documented default rather than guess narrow.
  if (!changedLines || changedLines.length === 0) return BOARD_HTML_FILE_SPECS;
  const everyLineIsThemeRelated = changedLines.every((line) => THEME_MARKER.test(line));
  return everyLineIsThemeRelated ? ["theme.spec.ts"] : BOARD_HTML_FILE_SPECS;
}

export const FILE_RULES: FileRule[] = [
  {
    description: "A spec file changing should always re-run itself.",
    match: (p) => /^e2e\/[^/]+\.spec\.ts$/.test(p),
    resolve: (p) => [p.slice("e2e/".length)],
  },
  {
    description:
      "pipeline-editor/ is its own isolated Vite app (pipeline-editor/src/**) — only pipeline-editor.spec.ts drives it, over the real /pipelines/* API (covered separately by the server.ts rule below).",
    match: (p) => p === "pipeline-editor" || p.startsWith("pipeline-editor/"),
    resolve: () => ["pipeline-editor.spec.ts"],
  },
  {
    description:
      "app/ is the wissel app (docs/SDD-wissel-app.md), its own Vite app served at /app by src/api/serve-app.ts; app.spec.ts (the shell, and the Board tab's Scheduled section and Starts chip from app/src/schedules.ts and components/ScheduledSection.tsx, docs/SDD-schedules.md §3.8), app-look.spec.ts (light and dark, header nav), feed.spec.ts (the Feed screen), listen.spec.ts (Listen and the mini-player), ask.spec.ts (Ask), ask-control.spec.ts (Ask's board controls, Confirm and Undo), voice.spec.ts (Ask's voice notes and Play reply), you.spec.ts (You, Wrapped and agent faces), coordinator.spec.ts (the coordinator window), coordinator-session.spec.ts (its Conversation tab as the session's chat, docs/SDD-coordinator-session.md §4.5), coordinator-terminal.spec.ts (its Terminal tab, docs/SDD-coordinator-tmux.md §4.7) and project-coordinator.spec.ts (a project's coordinator pane and the Board tab's Coordinator button, docs/SDD-project-coordinator.md §4.1) open /app.",
    match: (p) => p === "app" || p.startsWith("app/") || p === "src/api/serve-app.ts",
    resolve: () => ["app-look.spec.ts", "app.spec.ts", "ask-control.spec.ts", "ask.spec.ts", "coordinator-session.spec.ts", "coordinator-terminal.spec.ts", "coordinator.spec.ts", "feed.spec.ts", "listen.spec.ts", "project-coordinator.spec.ts", "voice.spec.ts", "you.spec.ts"],
  },
  {
    description:
      "coordinator-session.ts and coordinator-transcript.ts are the session host and its transcript (docs/SDD-coordinator-session.md §4.1, §4.4); test/fixtures/claude-stream/claude is the stand-in the e2e PATH's claude hands sessions to, and e2e/fixtures/coordinator-session-script.json its script (WISSEL_COORDINATOR_SESSION_SCRIPT). Verified (grep): coordinator-session.spec.ts starts a stream session, and coordinator-terminal.spec.ts and project-coordinator.spec.ts a tmux one, all through them.",
    match: (p) =>
      p === "src/services/coordinator-session.ts" || p === "src/services/coordinator-transcript.ts" || p === "test/fixtures/claude-stream/claude" || p === "e2e/fixtures/coordinator-session-script.json",
    resolve: () => ["coordinator-session.spec.ts", "coordinator-terminal.spec.ts", "project-coordinator.spec.ts"],
  },
  {
    description:
      "coordinator-tmux.ts, coordinator-transcript-tail.ts and terminal-bridge.ts are the tmux host, its transcript tailer and the browser terminal's websocket (docs/SDD-coordinator-tmux.md §4.1, §4.4, §4.7); test/fixtures/claude-stream/interactive.ts is the stand-in's interactive mode a tmux session runs. Verified (grep): coordinator-terminal.spec.ts and project-coordinator.spec.ts start a session on the tmux host and open its Terminal.",
    match: (p) =>
      p === "src/services/coordinator-tmux.ts" || p === "src/services/coordinator-transcript-tail.ts" || p === "src/services/terminal-bridge.ts" || p === "test/fixtures/claude-stream/interactive.ts",
    resolve: () => ["coordinator-terminal.spec.ts", "project-coordinator.spec.ts"],
  },
  {
    description:
      "wrapped.ts and streaks.ts are GET /wrapped (docs/SDD-wissel-app.md §3.6). Verified (grep): only server.ts's /wrapped route imports wrapped.ts, and only wrapped.ts imports streaks.ts; you.spec.ts is the only spec that reads /wrapped.",
    match: (p) => p === "src/services/wrapped.ts" || p === "src/services/streaks.ts",
    resolve: () => ["you.spec.ts"],
  },
  {
    description:
      "concierge*.ts, conversations.ts and pending-actions.ts are POST /ask, POST /ask/actions/:id/* and GET /conversations (docs/SDD-wissel-app.md §3.4, §3.7). Verified (grep): only server.ts, reply-audio.ts and each other import them; ask.spec.ts, ask-control.spec.ts and voice.spec.ts call /ask (with the scripted concierge, concierge-script.ts, whose script is e2e/fixtures/concierge-script.json).",
    match: (p) =>
      /^src\/services\/concierge(-[a-z]+)?\.ts$/.test(p) || p === "src/services/conversations.ts" || p === "src/services/pending-actions.ts" || p === "e2e/fixtures/concierge-script.json",
    resolve: () => ["ask-control.spec.ts", "ask.spec.ts", "voice.spec.ts"],
  },
  {
    description:
      "board-actions.ts is the body of the board's own task, harness and MCP endpoints (merge, discard, escalation, MCP approval, allowed tools, harness enable/disable/model, MCP enable/disable/trust) as well as Ask's controls (docs/SDD-wissel-app.md §3.7): as shared as server.ts itself, so the full suite.",
    match: (p) => p === "src/services/board-actions.ts",
    resolve: () => "ALL",
  },
  {
    description:
      "stt.ts and reply-audio.ts are POST /voice and POST/GET /ask/:id/audio (docs/SDD-wissel-app.md §3.5); e2e/fixtures/fake-stt-server.ts and test/fixtures/fake-speaches.ts are the e2e speech to text. Verified (grep): only server.ts and eval/stt.eval.ts import the services; voice.spec.ts is the only spec that calls those routes.",
    match: (p) =>
      p === "src/services/stt.ts" || p === "src/services/reply-audio.ts" || p === "e2e/fixtures/fake-stt-server.ts" || p === "test/fixtures/fake-speaches.ts",
    resolve: () => ["voice.spec.ts"],
  },
  {
    description:
      "tts.ts is the podcast \"Make audio\" step and, through TtsExecutor.speak, Play reply (docs/SDD-wissel-app.md §3.5). pipelines.spec.ts shows a failed audio step; voice.spec.ts plays a reply.",
    match: (p) => p === "src/executors/tts.ts",
    resolve: () => ["pipelines.spec.ts", "voice.spec.ts"],
  },
  {
    description:
      "feed.ts, feed-sources.ts and podcasts.ts are GET /feed's and GET /podcasts's read side (docs/SDD-wissel-app.md §3.2, §3.3). Verified (grep): only server.ts's /feed and /podcasts routes import them; feed.spec.ts reads /feed and listen.spec.ts reads /podcasts.",
    match: (p) => p === "src/services/feed.ts" || p === "src/services/feed-sources.ts" || p === "src/services/podcasts.ts",
    resolve: () => ["feed.spec.ts", "listen.spec.ts"],
  },
  {
    description:
      "news-run-checks.ts is the feed's and Listen's podcast run reader (feed-sources.ts), scripts/check-news-run.ts's checks, and since docs/SDD-wissel-app.md §3.6 the lesson of the week's run loader (wrapped.ts). feed.spec.ts, listen.spec.ts and you.spec.ts read those endpoints.",
    match: (p) => p === "src/services/news-run-checks.ts",
    resolve: () => ["feed.spec.ts", "listen.spec.ts", "you.spec.ts"],
  },
  {
    description:
      "render-task-output.js/.d.ts is only loaded by board.html's live-output panel — verified (grep) renderTaskOutputRows is called nowhere else in board.html, and no other spec references #liveOutputPanel.",
    match: (p) => p === "src/api/public/render-task-output.js" || p === "src/api/public/render-task-output.d.ts",
    resolve: () => ["live-task-output.spec.ts"],
  },
  {
    description:
      "render-harness-preference.js/.d.ts is only used by board.html's fleet rows (fleetHarnessesEl) and Manage harnesses panel — verified (grep) only board.spec.ts asserts on #agentsBox .fleet-harnesses and #harnessPanel.",
    match: (p) => p === "src/api/public/render-harness-preference.js" || p === "src/api/public/render-harness-preference.d.ts",
    resolve: () => ["board.spec.ts"],
  },
  {
    description:
      "board-routes.js/.d.ts decides which board.html page shows for a URL hash, so every spec that opens /board and navigates it depends on it — the same set as a non-theme board.html change.",
    match: (p) => p === "src/api/public/board-routes.js" || p === "src/api/public/board-routes.d.ts",
    resolve: () => BOARD_HTML_DEFAULT_SPECS,
  },
  {
    description:
      "board-lanes.js/.d.ts decides which lane (or Needs you) every board card renders in, so every spec that finds a card on /board depends on it — the same set as a non-theme board.html change.",
    match: (p) => p === "src/api/public/board-lanes.js" || p === "src/api/public/board-lanes.d.ts",
    resolve: () => BOARD_HTML_DEFAULT_SPECS,
  },
  {
    description:
      "board-new.js/.d.ts is only the \"+ New\" drawer's live-card search — verified (grep) searchLiveCards is called only by board.html's createCardSearch (#ntDependsSearch, #ntParentSearch), and only new-task.spec.ts drives those boxes.",
    match: (p) => p === "src/api/public/board-new.js" || p === "src/api/public/board-new.d.ts",
    resolve: () => ["new-task.spec.ts"],
  },
  {
    description:
      "board-pipelines.js/.d.ts was only the Pipelines page's rows, but since B1 its isPipelineRunRoot also decides which board cards are run cards (board-runs.js, board.html's isRunRootCard), so it reaches every spec that finds a card on /board — the same set as a non-theme board.html change.",
    match: (p) => p === "src/api/public/board-pipelines.js" || p === "src/api/public/board-pipelines.d.ts",
    resolve: () => BOARD_HTML_DEFAULT_SPECS,
  },
  {
    description:
      "board-runs.js/.d.ts folds pipeline step cards into their run's card (partitionRunBoard), and renderKanban draws every board card through it, so every spec that finds a card on /board depends on it — the same set as a non-theme board.html change.",
    match: (p) => p === "src/api/public/board-runs.js" || p === "src/api/public/board-runs.d.ts",
    resolve: () => BOARD_HTML_DEFAULT_SPECS,
  },
  {
    description:
      "board-run-canvas.js/.d.ts is only the run canvas page's layout (#/pipelines/run/<id>) — verified (grep) runCanvasModel is called only by board.html's renderRunCanvas, and only pipelines.spec.ts opens that page.",
    match: (p) => p === "src/api/public/board-run-canvas.js" || p === "src/api/public/board-run-canvas.d.ts",
    resolve: () => ["pipelines.spec.ts"],
  },
  {
    description:
      "board-news.js/.d.ts is the run drawer's Quick read and Listen tabs for an AI news run, and since docs/SDD-wissel-app.md §3.3 the app's Listen tab Quick read (quickReadView via app/src/news.ts). Verified (grep): newsView and createNewsReader are called only by board.html's run drawer (syncRunNews), which only pipelines.spec.ts opens; quickReadView is drawn only by the app's Listen tab, which listen.spec.ts opens.",
    match: (p) => p === "src/api/public/board-news.js" || p === "src/api/public/board-news.d.ts",
    resolve: () => ["listen.spec.ts", "pipelines.spec.ts"],
  },
  {
    description:
      "board-schedules.js/.d.ts is the Schedules panel, the schedule editor's picker and New task's Repeat (schedules.spec.ts), and since docs/SDD-schedules.md §4 also the Start at chip buildKanbanCard draws on every board card (startsChipText), so every spec that finds a card on /board depends on it: the same set as a non-theme board.html change.",
    match: (p) => p === "src/api/public/board-schedules.js" || p === "src/api/public/board-schedules.d.ts",
    resolve: () => BOARD_HTML_DEFAULT_SPECS,
  },
  {
    description:
      "board-settings.js/.d.ts is only Setup > Settings' board settings (docs/SDD-settings-tab.md §4.5). Verified (grep): initSettingsPage and loadSettingsPage are called only by board.html's setup/settings route, and only settings.spec.ts drives #settingsGroups.",
    match: (p) => p === "src/api/public/board-settings.js" || p === "src/api/public/board-settings.d.ts",
    resolve: () => ["settings.spec.ts"],
  },
  {
    description:
      "board-checks.js/.d.ts is only Setup > Checks (docs/SDD-first-users.md §3.2). Verified (grep): initChecksPage and loadChecksPage are called only by board.html's setup/checks route, and only setup-checks.spec.ts drives #checksList.",
    match: (p) => p === "src/api/public/board-checks.js" || p === "src/api/public/board-checks.d.ts",
    resolve: () => ["setup-checks.spec.ts"],
  },
  {
    description:
      "setup-checks.ts is GET /setup/checks' body (Setup > Checks), the doctor's and the start-up lines'; only setup-checks.spec.ts reads it through the board.",
    match: (p) => p === "src/services/setup-checks.ts",
    resolve: () => ["setup-checks.spec.ts"],
  },
  {
    description:
      "instance-settings.ts (the registry and the store) is GET /settings' and POST/DELETE /settings/:key's body, but also every live setting's getter (the orchestrator, the timers, audio), so as shared as server.ts: the full suite.",
    match: (p) => p === "src/core/instance-settings.ts" || p === "src/services/instance-settings.ts",
    resolve: () => "ALL",
  },
  {
    description:
      "board.html is shared by nearly every spec (see BOARD_HTML_DEFAULT_SPECS's own comment) — defaults to that broad set, UNLESS every changed line matches the theme-only marker, which is verified to appear nowhere else in the file.",
    match: (p) => p === "src/api/public/board.html",
    resolve: (_p, changedLines) => resolveBoardHtml(changedLines),
  },
  {
    description:
      "server.ts is the single shared HTTP router every spec's webServer hits for every request — the definition of broad/shared, so it conservatively triggers the full suite rather than trying to map individual route blocks to specs.",
    match: (p) => p === "src/api/server.ts",
    resolve: () => "ALL",
  },
  {
    description: "playwright.config.ts controls env/fixtures/browser resolution for every spec's webServer boot.",
    match: (p) => p === "playwright.config.ts",
    resolve: () => "ALL",
  },
  {
    description:
      "e2e/fixtures/* is copied into place before every single spec's webServer boots (see playwright.config.ts's webServer.command), so every spec depends on it.",
    match: (p) => p === "e2e/fixtures" || p.startsWith("e2e/fixtures/"),
    resolve: () => "ALL",
  },
];

export interface ChangedFileInput {
  path: string;
  /** Added/removed line content (no leading +/- marker) from the diff
   *  hunk, when available. Only consulted by rules that need sub-file
   *  resolution (currently just board.html's). */
  changedLines?: string[];
}

export interface FileResolution {
  path: string;
  specs: SpecList;
  reason: string;
}

export interface ResolveResult {
  /** The affected spec filenames, filtered to allSpecs's order. Equals
   *  allSpecs itself when fullSuite is true. */
  specs: string[];
  /** True when at least one changed path resolved to "ALL" — either an
   *  explicit broad/shared rule, or an unrecognized path falling back. */
  fullSuite: boolean;
  files: FileResolution[];
}

/**
 * Pure resolution: no git, no filesystem, no Playwright. Given the
 * changed files (and, for rules that need it, their changed line
 * content) plus the full list of real spec filenames, returns exactly
 * which specs are affected.
 */
export function resolveAffectedSpecs(changed: ChangedFileInput[], allSpecs: string[]): ResolveResult {
  if (changed.length === 0) return { specs: [], fullSuite: false, files: [] };

  const files: FileResolution[] = [];
  const matchedSpecs = new Set<string>();
  let fullSuite = false;

  for (const { path, changedLines } of changed) {
    const rule = FILE_RULES.find((r) => r.match(path));
    if (!rule) {
      files.push({
        path,
        specs: "ALL",
        reason: "No rule in scripts/e2e-affected-map.ts recognizes this path — conservatively running the full suite.",
      });
      fullSuite = true;
      continue;
    }

    const resolved = rule.resolve(path, changedLines);
    files.push({ path, specs: resolved, reason: rule.description });
    if (resolved === "ALL") {
      fullSuite = true;
    } else {
      for (const spec of resolved) matchedSpecs.add(spec);
    }
  }

  const specs = fullSuite ? [...allSpecs] : allSpecs.filter((s) => matchedSpecs.has(s));
  return { specs, fullSuite, files };
}
