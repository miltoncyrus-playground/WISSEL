import { describe, expect, test } from "bun:test";
import { readdirSync } from "node:fs";
import { resolveAffectedSpecs } from "../scripts/e2e-affected-map.ts";

// Hardcoded rather than read from disk, so these tests stay pure
// (no filesystem, no git, no Playwright, no browser) per the card's
// own "pure, deterministic, testable without touching Playwright"
// requirement. The cross-check test below guards against this list
// silently drifting from the real e2e/ directory.
const ALL_SPECS = [
  "app-look.spec.ts",
  "app.spec.ts",
  "ask-control.spec.ts",
  "ask.spec.ts",
  "board-user-mode.spec.ts",
  "board.spec.ts",
  "coordinator-session.spec.ts",
  "coordinator-terminal.spec.ts",
  "coordinator.spec.ts",
  "feed.spec.ts",
  "listen.spec.ts",
  "live-task-output.spec.ts",
  "members.spec.ts",
  "new-task.spec.ts",
  "pipeline-editor.spec.ts",
  "pipelines.spec.ts",
  "project-coordinator.spec.ts",
  "projects.spec.ts",
  "schedules.spec.ts",
  "settings.spec.ts",
  "setup-checks.spec.ts",
  "theme.spec.ts",
  "voice.spec.ts",
  "you.spec.ts",
];

// A non-theme board.html change runs every spec that opens /board.
// feed.spec.ts, listen.spec.ts, ask.spec.ts, ask-control.spec.ts,
// voice.spec.ts, you.spec.ts, coordinator.spec.ts, coordinator-session.spec.ts and
// coordinator-terminal.spec.ts only open /app and its API, so they are not among them.
const BOARD_HTML_SPECS = ALL_SPECS.filter((s) => !["app-look.spec.ts", "coordinator-session.spec.ts", "coordinator-terminal.spec.ts", "coordinator.spec.ts", "feed.spec.ts", "listen.spec.ts", "ask.spec.ts", "ask-control.spec.ts", "voice.spec.ts", "you.spec.ts"].includes(s));

describe("ALL_SPECS fixture", () => {
  test("matches the real e2e/*.spec.ts files on disk", () => {
    const real = readdirSync(new URL("../e2e/", import.meta.url))
      .filter((f) => f.endsWith(".spec.ts"))
      .sort();
    expect(real).toEqual(ALL_SPECS);
  });
});

describe("resolveAffectedSpecs", () => {
  test("no changed files resolves to nothing, not the full suite", () => {
    const result = resolveAffectedSpecs([], ALL_SPECS);
    expect(result).toEqual({ specs: [], fullSuite: false, files: [] });
  });

  test("a spec file changing re-runs itself only", () => {
    const result = resolveAffectedSpecs([{ path: "e2e/new-task.spec.ts" }], ALL_SPECS);
    expect(result.specs).toEqual(["new-task.spec.ts"]);
    expect(result.fullSuite).toBe(false);
  });

  test("pipeline-editor/** resolves to pipeline-editor.spec.ts only", () => {
    const result = resolveAffectedSpecs([{ path: "pipeline-editor/src/components/StepNode.tsx" }], ALL_SPECS);
    expect(result.specs).toEqual(["pipeline-editor.spec.ts"]);
    expect(result.fullSuite).toBe(false);
  });

  test("Ask's services and script resolve to ask.spec.ts, ask-control.spec.ts and voice.spec.ts only", () => {
    for (const path of [
      "src/services/concierge.ts",
      "src/services/concierge-actions.ts",
      "src/services/concierge-context.ts",
      "src/services/concierge-control.ts",
      "src/services/concierge-script.ts",
      "src/services/conversations.ts",
      "src/services/pending-actions.ts",
      "e2e/fixtures/concierge-script.json",
    ]) {
      const result = resolveAffectedSpecs([{ path }], ALL_SPECS);
      expect(result.specs).toEqual(["ask-control.spec.ts", "ask.spec.ts", "voice.spec.ts"]);
      expect(result.fullSuite).toBe(false);
    }
  });

  test("board-actions.ts, the board endpoints' shared bodies, runs the full suite", () => {
    expect(resolveAffectedSpecs([{ path: "src/services/board-actions.ts" }], ALL_SPECS).fullSuite).toBe(true);
  });

  test("voice's services and fakes resolve to voice.spec.ts only; tts.ts also to pipelines.spec.ts", () => {
    for (const path of ["src/services/stt.ts", "src/services/reply-audio.ts", "e2e/fixtures/fake-stt-server.ts", "test/fixtures/fake-speaches.ts"]) {
      const result = resolveAffectedSpecs([{ path }], ALL_SPECS);
      expect(result.specs).toEqual(["voice.spec.ts"]);
      expect(result.fullSuite).toBe(false);
    }
    expect(resolveAffectedSpecs([{ path: "src/executors/tts.ts" }], ALL_SPECS).specs).toEqual(["pipelines.spec.ts", "voice.spec.ts"]);
  });

  test("app/** and its server file resolve to the six /app specs only", () => {
    for (const path of ["app/src/App.tsx", "app/package.json", "src/api/serve-app.ts"]) {
      const result = resolveAffectedSpecs([{ path }], ALL_SPECS);
      expect(result.specs).toEqual(["app-look.spec.ts", "app.spec.ts", "ask-control.spec.ts", "ask.spec.ts", "coordinator-session.spec.ts", "coordinator-terminal.spec.ts", "coordinator.spec.ts", "feed.spec.ts", "listen.spec.ts", "project-coordinator.spec.ts", "voice.spec.ts", "you.spec.ts"]);
      expect(result.fullSuite).toBe(false);
    }
    // Not a prefix match on "app": a top-level "apps/" would be novel.
    expect(resolveAffectedSpecs([{ path: "apps/x.ts" }], ALL_SPECS).fullSuite).toBe(true);
  });

  test("the coordinator session's host, transcript, stand-in and e2e script resolve to the three session specs only", () => {
    for (const path of ["src/services/coordinator-session.ts", "src/services/coordinator-transcript.ts", "test/fixtures/claude-stream/claude", "e2e/fixtures/coordinator-session-script.json"]) {
      const result = resolveAffectedSpecs([{ path }], ALL_SPECS);
      expect(result.specs).toEqual(["coordinator-session.spec.ts", "coordinator-terminal.spec.ts", "project-coordinator.spec.ts"]);
      expect(result.fullSuite).toBe(false);
    }
  });

  test("the tmux host, its tailer, the terminal bridge and the interactive stand-in resolve to the two tmux specs only", () => {
    for (const path of ["src/services/coordinator-tmux.ts", "src/services/coordinator-transcript-tail.ts", "src/services/terminal-bridge.ts", "test/fixtures/claude-stream/interactive.ts"]) {
      const result = resolveAffectedSpecs([{ path }], ALL_SPECS);
      expect(result.specs).toEqual(["coordinator-terminal.spec.ts", "project-coordinator.spec.ts"]);
      expect(result.fullSuite).toBe(false);
    }
  });

  test("the terminal spec itself re-runs itself", () => {
    expect(resolveAffectedSpecs([{ path: "e2e/coordinator-terminal.spec.ts" }], ALL_SPECS).specs).toEqual(["coordinator-terminal.spec.ts"]);
  });

  test("GET /feed's and GET /podcasts's services resolve to feed.spec.ts and listen.spec.ts only", () => {
    for (const path of ["src/services/feed.ts", "src/services/feed-sources.ts", "src/services/podcasts.ts"]) {
      const result = resolveAffectedSpecs([{ path }], ALL_SPECS);
      expect(result.specs).toEqual(["feed.spec.ts", "listen.spec.ts"]);
      expect(result.fullSuite).toBe(false);
    }
  });

  test("news-run-checks.ts also feeds Wrapped's lesson, so you.spec.ts runs too", () => {
    const result = resolveAffectedSpecs([{ path: "src/services/news-run-checks.ts" }], ALL_SPECS);
    expect(result.specs).toEqual(["feed.spec.ts", "listen.spec.ts", "you.spec.ts"]);
    expect(result.fullSuite).toBe(false);
  });

  test("GET /wrapped's services resolve to you.spec.ts only", () => {
    for (const path of ["src/services/wrapped.ts", "src/services/streaks.ts"]) {
      const result = resolveAffectedSpecs([{ path }], ALL_SPECS);
      expect(result.specs).toEqual(["you.spec.ts"]);
      expect(result.fullSuite).toBe(false);
    }
  });

  test("render-task-output.js resolves to live-task-output.spec.ts only", () => {
    const result = resolveAffectedSpecs([{ path: "src/api/public/render-task-output.js" }], ALL_SPECS);
    expect(result.specs).toEqual(["live-task-output.spec.ts"]);
    expect(result.fullSuite).toBe(false);
  });

  test("render-harness-preference.js resolves to board.spec.ts only", () => {
    const result = resolveAffectedSpecs([{ path: "src/api/public/render-harness-preference.js" }], ALL_SPECS);
    expect(result.specs).toEqual(["board.spec.ts"]);
    expect(result.fullSuite).toBe(false);
  });

  test("board-routes.js resolves to every spec that navigates the board, not the full suite", () => {
    const result = resolveAffectedSpecs([{ path: "src/api/public/board-routes.js" }], ALL_SPECS);
    expect(result.specs).toEqual([
      "board-user-mode.spec.ts",
      "board.spec.ts",
      "live-task-output.spec.ts",
      "members.spec.ts",
      "new-task.spec.ts",
      "pipeline-editor.spec.ts",
      "pipelines.spec.ts",
      "project-coordinator.spec.ts",
      "projects.spec.ts",
      "schedules.spec.ts",
      "settings.spec.ts",
      "setup-checks.spec.ts",
      "theme.spec.ts",
    ]);
    expect(result.fullSuite).toBe(false);
  });

  test("board-settings.js (Setup > Settings' board settings) resolves to settings.spec.ts only; the settings registry and store run the full suite", () => {
    for (const path of ["src/api/public/board-settings.js", "src/api/public/board-settings.d.ts"]) {
      const result = resolveAffectedSpecs([{ path }], ALL_SPECS);
      expect(result.specs).toEqual(["settings.spec.ts"]);
      expect(result.fullSuite).toBe(false);
    }
    for (const path of ["src/core/instance-settings.ts", "src/services/instance-settings.ts"]) {
      expect(resolveAffectedSpecs([{ path }], ALL_SPECS).fullSuite).toBe(true);
    }
  });

  test("board-checks.js (Setup > Checks) and setup-checks.ts resolve to setup-checks.spec.ts only", () => {
    for (const path of ["src/api/public/board-checks.js", "src/api/public/board-checks.d.ts", "src/services/setup-checks.ts"]) {
      const result = resolveAffectedSpecs([{ path }], ALL_SPECS);
      expect(result.specs).toEqual(["setup-checks.spec.ts"]);
      expect(result.fullSuite).toBe(false);
    }
  });

  test("board-new.js (the + New drawer's card search) resolves to new-task.spec.ts only", () => {
    for (const path of ["src/api/public/board-new.js", "src/api/public/board-new.d.ts"]) {
      const result = resolveAffectedSpecs([{ path }], ALL_SPECS);
      expect(result.specs).toEqual(["new-task.spec.ts"]);
      expect(result.fullSuite).toBe(false);
    }
  });

  // Since B1, board-pipelines.js's isPipelineRunRoot also picks the run
  // cards on the board, and board-runs.js draws every board card.
  // board-schedules.js draws the Start at chip on every board card too.
  test("board-pipelines.js, board-runs.js and board-schedules.js resolve to every spec that opens the board", () => {
    for (const path of [
      "src/api/public/board-pipelines.js",
      "src/api/public/board-pipelines.d.ts",
      "src/api/public/board-runs.js",
      "src/api/public/board-runs.d.ts",
      "src/api/public/board-schedules.js",
      "src/api/public/board-schedules.d.ts",
    ]) {
      const result = resolveAffectedSpecs([{ path }], ALL_SPECS);
      expect(result.specs).toEqual([
        "board-user-mode.spec.ts",
        "board.spec.ts",
        "live-task-output.spec.ts",
        "members.spec.ts",
        "new-task.spec.ts",
        "pipeline-editor.spec.ts",
        "pipelines.spec.ts",
        "project-coordinator.spec.ts",
        "projects.spec.ts",
        "schedules.spec.ts",
        "settings.spec.ts",
        "setup-checks.spec.ts",
        "theme.spec.ts",
      ]);
      expect(result.fullSuite).toBe(false);
    }
  });

  test("board-run-canvas.js (the run canvas page's layout) resolves to pipelines.spec.ts only", () => {
    for (const path of ["src/api/public/board-run-canvas.js", "src/api/public/board-run-canvas.d.ts"]) {
      const result = resolveAffectedSpecs([{ path }], ALL_SPECS);
      expect(result.specs).toEqual(["pipelines.spec.ts"]);
      expect(result.fullSuite).toBe(false);
    }
  });

  test("board-news.js (the run drawer's AI news tabs and the app's Listen Quick read) resolves to listen.spec.ts and pipelines.spec.ts only", () => {
    for (const path of ["src/api/public/board-news.js", "src/api/public/board-news.d.ts"]) {
      const result = resolveAffectedSpecs([{ path }], ALL_SPECS);
      expect(result.specs).toEqual(["listen.spec.ts", "pipelines.spec.ts"]);
      expect(result.fullSuite).toBe(false);
    }
  });

  test("board.html change where every changed line is theme-related resolves to theme.spec.ts only", () => {
    const result = resolveAffectedSpecs(
      [
        {
          path: "src/api/public/board.html",
          changedLines: [
            '<button type="button" data-theme-choice="dark" aria-pressed="false">Dark</button>',
            "    document.documentElement.dataset.theme = theme;",
          ],
        },
      ],
      ALL_SPECS,
    );
    expect(result.specs).toEqual(["theme.spec.ts"]);
    expect(result.fullSuite).toBe(false);
  });

  test("board.html change with even one non-theme line falls back to the broad default, not the narrow theme subset", () => {
    const result = resolveAffectedSpecs(
      [
        {
          path: "src/api/public/board.html",
          changedLines: [
            '<button type="button" data-theme-choice="dark" aria-pressed="false">Dark</button>',
            '<div class="kcard">',
          ],
        },
      ],
      ALL_SPECS,
    );
    expect(result.fullSuite).toBe(false);
    expect(new Set(result.specs)).toEqual(new Set(BOARD_HTML_SPECS));
  });

  test("board.html change with no changed-line content available falls back to the broad default", () => {
    const result = resolveAffectedSpecs([{ path: "src/api/public/board.html" }], ALL_SPECS);
    expect(result.fullSuite).toBe(false);
    expect(new Set(result.specs)).toEqual(new Set(BOARD_HTML_SPECS));
  });

  test("server.ts is a named broad/shared dependency and triggers the full suite", () => {
    const result = resolveAffectedSpecs([{ path: "src/api/server.ts" }], ALL_SPECS);
    expect(result.fullSuite).toBe(true);
    expect(result.specs).toEqual(ALL_SPECS);
  });

  test("playwright.config.ts triggers the full suite", () => {
    const result = resolveAffectedSpecs([{ path: "playwright.config.ts" }], ALL_SPECS);
    expect(result.fullSuite).toBe(true);
    expect(result.specs).toEqual(ALL_SPECS);
  });

  test("e2e/fixtures/* triggers the full suite", () => {
    const result = resolveAffectedSpecs([{ path: "e2e/fixtures/harnesses.yaml" }], ALL_SPECS);
    expect(result.fullSuite).toBe(true);
    expect(result.specs).toEqual(ALL_SPECS);
  });

  test("an unrecognized/novel path conservatively falls back to the full suite, never to nothing", () => {
    const result = resolveAffectedSpecs([{ path: "src/core/some-brand-new-module.ts" }], ALL_SPECS);
    expect(result.fullSuite).toBe(true);
    expect(result.specs).toEqual(ALL_SPECS);
    expect(result.specs.length).toBeGreaterThan(0);
  });

  test("multiple narrowly-scoped changed files union their specs without pulling in the full suite", () => {
    const result = resolveAffectedSpecs(
      [{ path: "pipeline-editor/src/graph.ts" }, { path: "src/api/public/render-task-output.d.ts" }],
      ALL_SPECS,
    );
    expect(result.fullSuite).toBe(false);
    expect(new Set(result.specs)).toEqual(new Set(["pipeline-editor.spec.ts", "live-task-output.spec.ts"]));
  });

  test("one unrecognized path among otherwise-narrow changes still escalates the whole resolution to the full suite", () => {
    const result = resolveAffectedSpecs(
      [{ path: "pipeline-editor/src/graph.ts" }, { path: "some/totally/unknown/path.ts" }],
      ALL_SPECS,
    );
    expect(result.fullSuite).toBe(true);
    expect(result.specs).toEqual(ALL_SPECS);
  });
});
