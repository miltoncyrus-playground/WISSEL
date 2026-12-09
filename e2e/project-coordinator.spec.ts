import { test, expect, type Browser, type BrowserContext, type FrameLocator, type Locator } from "@playwright/test";
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { basename, join } from "node:path";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";

// docs/SDD-project-coordinator.md §4.1 and §6 (card P5): a project row's
// Coordinator button opens the project's coordinator pane, an instruction
// typed there gets the stand-in's answer, and ⋯ → Terminal connects.
//
// A project coordinator's session needs sign-in on, and the suite's own
// board runs without it, so this spec starts its own board with
// WISSEL_AUTH=tokens on PORT, as coordinator-terminal.spec.ts does. The
// session runs the stand-in `claude` on the e2e PATH (e2e/fixtures/bin/
// claude), answering from e2e/fixtures/coordinator-session-script.json,
// inside the scripted host's own tmux server (`tmux -L wissel-test-<random>`),
// never the live `wissel` socket. The spec reads that socket from the attach
// line and kills its server afterwards. Claude's trust file is the scripted
// session's temp home (SCRIPTED_SESSION_HOME), never the owner's. No model is
// called.

const PORT = 8795;
const BASE = `http://localhost:${PORT}`;
/** SCRIPTED_SESSION_HOME in src/services/coordinator-session.ts. */
const SESSION_HOME = join(tmpdir(), "wissel-e2e-coordinator-session");
const hasTmux = spawnSync("tmux", ["-V"]).status === 0;

/** claude's one-time workspace trust, in the stand-in's temp home. */
function trust(workstreamId: string) {
  const file = join(SESSION_HOME, ".claude.json");
  mkdirSync(SESSION_HOME, { recursive: true });
  const cfg = existsSync(file) ? (JSON.parse(readFileSync(file, "utf8")) as { projects?: Record<string, unknown> }) : {};
  cfg.projects = { ...(cfg.projects ?? {}), [join(SESSION_HOME, ".wissel", "coordinator", workstreamId)]: { hasTrustDialogAccepted: true } };
  writeFileSync(file, JSON.stringify(cfg));
}

/** Starts the signed-in board and resolves with the owner's bootstrap link. */
async function startBoard(): Promise<{ server: ChildProcess; bootstrap: string }> {
  const { WISSEL_PUBLIC_URL: _publicUrl, ...ambient } = process.env;
  const server = spawn("bun", ["run", "src/api/server.ts"], {
    cwd: process.cwd(),
    env: {
      ...ambient,
      PATH: `${join(process.cwd(), "e2e", "fixtures", "bin")}:${process.env.PATH ?? ""}`,
      WISSEL_AUTH: "tokens",
      WISSEL_PORT: String(PORT),
      WISSEL_DB_PATH: ":memory:",
      WISSEL_TELEMETRY_PATH: "/tmp/wissel-e2e-project-coordinator-telemetry.jsonl",
      WISSEL_MEMORY_PATH: "/tmp/wissel-e2e-project-coordinator-memory-lessons.md",
      WISSEL_HARNESSES_PATH: "/tmp/wissel-e2e-harnesses.yaml",
      WISSEL_MODELS_CACHE_PATH: "/tmp/wissel-e2e-models-cache.json",
      WISSEL_MCP_SERVERS_PATH: "/tmp/wissel-e2e-mcp-servers.yaml",
      // The same background loops pinned off as playwright.config.ts does.
      WISSEL_ORCHESTRATOR: "0",
      WISSEL_PR_WATCH: "0",
      WISSEL_CHANNEL_INTERVAL_MS: "0",
      WISSEL_OWNER_COMMENTS: "0",
      WISSEL_EXECUTE_WRITE_TIER: "0",
      WISSEL_MEMORY_CURATION: "0",
      WISSEL_AUTO_ARCHIVE: "0",
      WISSEL_MODEL_REFRESH: "0",
      WISSEL_MERGE_HEALTH: "0",
      WISSEL_MEMORY_INJECTION: "0",
      WISSEL_AUDIO_DIR: "/tmp/wissel-e2e-audio",
      WISSEL_TTS_URL: "http://127.0.0.1:9",
      WISSEL_STT_URL: "http://127.0.0.1:9",
      WISSEL_COORDINATOR_SESSION_SCRIPT: join(process.cwd(), "e2e", "fixtures", "coordinator-session-script.json"),
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let out = "";
  const bootstrap = await new Promise<string>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`the signed-in board did not start:\n${out}`)), 60_000);
    const read = (chunk: Buffer) => {
      out += chunk.toString();
      const m = /sign-in: open (\S+\/auth\/bootstrap\/\S+)/.exec(out);
      if (m) {
        clearTimeout(timer);
        resolve(m[1]!);
      }
    };
    server.stdout!.on("data", read);
    server.stderr!.on("data", read);
    server.on("exit", (code) => reject(new Error(`the signed-in board exited (${code}):\n${out}`)));
  });
  for (let i = 0; i < 100; i++) {
    const ok = await fetch(`${BASE}/health`).then((r) => r.ok, () => false);
    if (ok) break;
    await new Promise((r) => setTimeout(r, 200));
  }
  return { server, bootstrap };
}

/** The terminal's text as xterm.js draws it (its DOM renderer). */
const screenOf = (scope: Locator) => scope.locator(".xterm-rows");

test.describe("Project coordinator", () => {
  test.skip(!hasTmux, "tmux is not installed: a project coordinator runs on the tmux host");
  test.setTimeout(180_000);

  let server: ChildProcess | undefined;
  let owner: BrowserContext;
  let socket: string | undefined;
  let projectId: string | undefined;

  test.beforeAll(async ({ browser }: { browser: Browser }) => {
    test.setTimeout(120_000);
    const started = await startBoard();
    server = started.server;
    owner = await browser.newContext({ baseURL: BASE });
    const page = await owner.newPage();
    await page.goto(started.bootstrap);
    await page.close();
  });

  test.afterAll(async () => {
    if (projectId) await owner?.request.post(`/projects/${projectId}/coordinator/stop`).catch(() => undefined);
    await owner?.close();
    server?.kill("SIGTERM");
    // The scripted host's own tmux server, never the live one.
    if (socket?.startsWith("wissel-test-")) spawnSync("tmux", ["-L", socket, "kill-server"]);
  });

  test("project row → Coordinator → pane → an instruction gets the stand-in's answer; ⋯ → Terminal connects; the app's row shows it live", async () => {
    const api = owner.request;
    const repo = mkdtempSync(join(tmpdir(), "wissel-e2e-project-coordinator-"));
    spawnSync("git", ["init", "-q"], { cwd: repo });
    const project = (await (await api.post("/projects/local", { data: { path: repo } })).json()) as { id: string; name: string };
    projectId = project.id;
    expect(project.name).toBe(basename(repo));
    // No coordinator before the first open.
    expect(await (await api.get(`/projects/${project.id}/coordinator`)).json()).toEqual({});

    // The board's project row: Coordinator, off.
    const page = await owner.newPage();
    await page.goto("/board");
    await page.getByRole("link", { name: "Projects", exact: true }).click();
    const button = page.getByRole("button", { name: `Coordinator for ${project.name}: off` });
    await expect(button).toBeVisible();
    await expect(button).toHaveText("○ Coordinator");
    await button.click();

    // The dock opens on the project's pane, which opened the coordinator.
    await expect(page.locator("#coordinatorDock")).toBeVisible();
    const dock: FrameLocator = page.frameLocator("#dockFrame");
    const pane = dock.getByRole("region", { name: `Coordinator for ${project.name}` });
    await expect(pane).toBeVisible({ timeout: 15_000 });
    await expect(pane.getByRole("textbox", { name: "Tell the board what to do" })).toBeVisible();
    const opened = (await (await api.get(`/projects/${project.id}/coordinator`)).json()) as { workstreamId?: string };
    expect(opened.workstreamId).toBeTruthy();
    const workstreamId = opened.workstreamId!;

    // The first start is refused until claude trusts the folder: one line
    // with Try again. Trust it, then Try again starts the session.
    await expect(pane.locator(".pc-problem")).toContainText("doesn't trust", { timeout: 15_000 });
    trust(workstreamId);
    await pane.getByRole("button", { name: "Try again" }).click();
    await expect(pane.getByLabel("Status: live")).toBeVisible({ timeout: 30_000 });
    await expect(pane.locator(".pc-problem")).toHaveCount(0);
    const attach = (await (await api.get(`/workstreams/${workstreamId}/session`)).json()).attach as string;
    socket = /-L (\S+)/.exec(attach)?.[1];
    expect(socket).toMatch(/^wissel-test-/);

    // Type an instruction: the stand-in answers it in the chat.
    await pane.getByRole("textbox", { name: "Tell the board what to do" }).fill("Hold the export until CI is green");
    await pane.getByRole("button", { name: "Send" }).click();
    await expect(pane.locator(".ws-chat-owner").last()).toContainText("Hold the export until CI is green", { timeout: 15_000 });
    await expect(pane.locator(".ws-chat-assistant").last()).toContainText("Understood: I will hold the export until CI is green.", { timeout: 15_000 });

    // ⋯ → Terminal: the stand-in's screen, connected.
    await pane.getByRole("button", { name: "More" }).click();
    await pane.getByRole("menuitem", { name: "Claude coordinator session" }).click();
    const term = pane.getByRole("group", { name: "Terminal", exact: true });
    await expect(term.getByText("Connected", { exact: true })).toBeVisible({ timeout: 15_000 });
    await expect(screenOf(term)).toContainText("Understood: I will hold the export until CI is green.");

    // The board row's dot reads live on the next load.
    await page.goto("/board");
    await page.getByRole("link", { name: "Projects", exact: true }).click();
    await expect(page.getByRole("button", { name: `Coordinator for ${project.name}: live` })).toHaveText("● Coordinator");

    // The app's board: the same project row, live, links to the same pane;
    // opening it again starts nothing more.
    const app = await owner.newPage();
    await app.goto("/app#/board");
    const link = app.getByRole("link", { name: `Coordinator for ${project.name}: live` });
    await expect(link).toHaveAttribute("href", `#/project/${project.id}/coordinator`);
    await link.click();
    const appPane = app.getByRole("region", { name: `Coordinator for ${project.name}` });
    await expect(appPane.getByLabel("Status: live")).toBeVisible({ timeout: 15_000 });
    await expect(appPane.locator(".ws-chat-assistant").last()).toContainText("Understood: I will hold the export until CI is green.");
    expect(((await (await api.get(`/projects/${project.id}/coordinator`)).json()) as { workstreamId?: string }).workstreamId).toBe(workstreamId);
  });
});
