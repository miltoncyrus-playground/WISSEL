import { test, expect, type Browser, type BrowserContext, type Page } from "@playwright/test";
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// docs/SDD-coordinator-tmux.md §4.7 and §6: the coordinator window's
// Terminal tab, end to end. The browser terminal needs sign-in on, and the
// suite's own board runs without it, so this spec starts its own board
// with WISSEL_AUTH=tokens on PORT. Its coordinator session runs the
// stand-in `claude` on the e2e PATH (e2e/fixtures/bin/claude hands a tmux
// session to the interactive mode of test/fixtures/claude-stream/claude),
// answering from e2e/fixtures/coordinator-session-script.json, inside the
// scripted host's own tmux server (`tmux -L wissel-test-<random>`, see
// scriptedSessionDeps), never the live `wissel` socket. The spec reads that
// socket from the attach line and kills its server afterwards. No model
// is called.

const PORT = 8794;
const BASE = `http://localhost:${PORT}`;
/** SCRIPTED_SESSION_HOME in src/services/coordinator-session.ts. */
const SESSION_HOME = join(tmpdir(), "wissel-e2e-coordinator-session");
const hasTmux = spawnSync("tmux", ["-V"]).status === 0;

/** claude's one-time workspace trust, as the owner gives it by hand. */
function trust(workstreamId: string) {
  const file = join(SESSION_HOME, ".claude.json");
  mkdirSync(SESSION_HOME, { recursive: true });
  const cfg = existsSync(file) ? (JSON.parse(readFileSync(file, "utf8")) as { projects?: Record<string, unknown> }) : {};
  cfg.projects = { ...(cfg.projects ?? {}), [join(SESSION_HOME, ".wissel", "coordinator", workstreamId)]: { hasTrustDialogAccepted: true } };
  writeFileSync(file, JSON.stringify(cfg));
}

/** Starts the signed-in board and resolves with the owner's bootstrap link. */
async function startBoard(): Promise<{ server: ChildProcess; bootstrap: string }> {
  // No public URL from the shell: the board's own links are localhost:PORT.
  const { WISSEL_PUBLIC_URL: _publicUrl, ...ambient } = process.env;
  const server = spawn("bun", ["run", "src/api/server.ts"], {
    cwd: process.cwd(),
    env: {
      ...ambient,
      PATH: `${join(process.cwd(), "e2e", "fixtures", "bin")}:${process.env.PATH ?? ""}`,
      WISSEL_AUTH: "tokens",
      WISSEL_PORT: String(PORT),
      WISSEL_DB_PATH: ":memory:",
      WISSEL_TELEMETRY_PATH: "/tmp/wissel-e2e-terminal-telemetry.jsonl",
      WISSEL_MEMORY_PATH: "/tmp/wissel-e2e-terminal-memory-lessons.md",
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
const screenOf = (page: Page) => page.getByRole("group", { name: "Terminal", exact: true }).locator(".xterm-rows");

test.describe("Coordinator terminal", () => {
  test.skip(!hasTmux, "tmux is not installed: the browser terminal runs over a real tmux server");
  test.setTimeout(180_000);

  let server: ChildProcess | undefined;
  let owner: BrowserContext;
  let viewer: BrowserContext | undefined;
  let socket: string | undefined;
  let workstreamId: string | undefined;

  test.beforeAll(async ({ browser }: { browser: Browser }) => {
    test.setTimeout(120_000);
    const started = await startBoard();
    server = started.server;
    owner = await browser.newContext({ baseURL: BASE });
    // The owner's one-time sign-in link sets the session cookie.
    const page = await owner.newPage();
    await page.goto(started.bootstrap);
    await page.close();
  });

  test.afterAll(async () => {
    if (workstreamId) await owner?.request.post(`/workstreams/${workstreamId}/session/stop`).catch(() => undefined);
    await viewer?.close();
    await owner?.close();
    server?.kill("SIGTERM");
    // The scripted host's own tmux server, never the live one.
    if (socket?.startsWith("wissel-test-")) spawnSync("tmux", ["-L", socket, "kill-server"]);
  });

  test("switch to tmux and start; the Terminal tab shows the prompt, a typed line gets its answer, the chat has the turn; board.read is read-only", async ({ browser }) => {
    const api = owner.request;
    const repo = mkdtempSync(join(tmpdir(), "wissel-e2e-coordinator-terminal-"));
    spawnSync("git", ["init", "-q"], { cwd: repo });
    const project = await (await api.post("/projects/local", { data: { path: repo } })).json();
    const created = await api.post("/workstreams", { data: { name: `Terminal ${Date.now()}`, projects: [{ projectId: project.id, role: "decide", decideAlone: ["decide-default"] }] } });
    expect(created.ok()).toBe(true);
    const ws = (await created.json()) as { id: string; name: string };
    workstreamId = ws.id;
    trust(ws.id);

    const page = await owner.newPage();
    await page.goto(`/app#/coordinator/${ws.id}`);
    const window = page.getByRole("region", { name: `Coordinator for ${ws.name}` });
    const judgment = window.getByRole("group", { name: "Judgment" });

    // The mode, then the host, where the mode is set.
    await judgment.getByRole("button", { name: "Use the coordinator session" }).click();
    await expect(window.locator("ol.ws-chat")).toHaveCount(1);
    await judgment.getByLabel("Session host").selectOption("tmux");
    await expect.poll(async () => (await (await api.get(`/workstreams/${ws.id}`)).json()).coordinator).toEqual({ mode: "session", host: "tmux" });
    await expect(window.getByRole("tab", { name: "Terminal" })).toBeVisible();

    // Start it: the briefing turn ends with the first Stop, and it is live.
    const startedSession = await api.post(`/workstreams/${ws.id}/session/start`);
    expect(startedSession.ok()).toBe(true);
    const head = window.getByRole("group", { name: "Coordinator session" });
    await expect(head).toContainText("Live", { timeout: 30_000 });
    const attach = (await (await api.get(`/workstreams/${ws.id}/session`)).json()).attach as string;
    socket = /-L (\S+)/.exec(attach)?.[1];
    expect(socket).toMatch(/^wissel-test-/);
    await expect(head.locator(".ws-attach-line")).toHaveText(attach);

    // The Terminal tab: the stand-in's screen and prompt, typing allowed.
    await window.getByRole("tab", { name: "Terminal" }).click();
    const term = window.getByRole("group", { name: "Terminal", exact: true });
    await expect(term.getByText("Connected", { exact: true })).toBeVisible({ timeout: 15_000 });
    await expect(term.locator(".ws-term-readonly")).toHaveCount(0);
    await expect(term.locator(".ws-attach-line")).toHaveText(attach);
    await expect(screenOf(page)).toContainText("stand-in claude (interactive)");
    await expect(screenOf(page)).toContainText("I read the board");
    await expect(screenOf(page)).toContainText(">");

    // Type a line: the stand-in answers it in the terminal.
    await term.locator(".xterm").click();
    await page.keyboard.type("Hold the export until CI is green");
    await page.keyboard.press("Enter");
    await expect(screenOf(page)).toContainText("Understood: I will hold the export until CI is green.", { timeout: 15_000 });

    // The chat view has the same turn, from claude's own transcript.
    await window.getByRole("tab", { name: "Conversation" }).click();
    const chat = window.getByRole("list", { name: "Conversation" });
    await expect(chat.locator(".ws-chat-owner")).toContainText("Hold the export until CI is green", { timeout: 15_000 });
    await expect(chat.locator(".ws-chat-assistant").last()).toContainText("Understood: I will hold the export until CI is green.");

    // A board.read member: they watch, read-only.
    const member = await (await api.post("/members", { data: { handle: `viewer${Date.now()}` } })).json();
    const granted = await api.post(`/members/${member.principal.id}/grants`, { data: { scope: { kind: "instance" }, permissions: ["board.read"] } });
    expect(granted.ok()).toBe(true);
    viewer = await browser.newContext({ baseURL: BASE });
    expect((await viewer.request.post("/auth/login", { data: { token: member.token.secret } })).ok()).toBe(true);
    const watcher = await viewer.newPage();
    await watcher.goto(`/app#/coordinator/${ws.id}`);
    const theirWindow = watcher.getByRole("region", { name: `Coordinator for ${ws.name}` });
    await theirWindow.getByRole("tab", { name: "Terminal" }).click();
    const theirTerm = theirWindow.getByRole("group", { name: "Terminal", exact: true });
    await expect(theirTerm.getByText("Connected", { exact: true })).toBeVisible({ timeout: 15_000 });
    await expect(theirTerm.locator(".ws-term-readonly")).toHaveText("Read-only");
    await expect(screenOf(watcher)).toContainText("Understood: I will hold the export until CI is green.");
  });
});
