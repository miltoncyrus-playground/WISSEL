import { test, expect, type APIRequestContext } from "@playwright/test";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// docs/SDD-coordinator-session.md §4.5 and §6: the Conversation tab as the
// coordinator session's chat. The e2e server runs the session on the
// stand-in `claude` on its PATH (e2e/fixtures/bin/claude hands stream-json
// sessions to test/fixtures/claude-stream/claude), answering from
// e2e/fixtures/coordinator-session-script.json: the briefing turn makes a
// propose_action call the gate allowed, then says it's briefed; the next
// turn answers the owner's message. No model is called.

/** SCRIPTED_SESSION_HOME in src/services/coordinator-session.ts. */
const SESSION_HOME = join(tmpdir(), "wissel-e2e-coordinator-session");

const made: { workstreams: string[] } = { workstreams: [] };

async function workstream(request: APIRequestContext, name: string) {
  const repo = mkdtempSync(join(tmpdir(), "wissel-e2e-coordinator-session-"));
  spawnSync("git", ["init", "-q"], { cwd: repo });
  const project = await (await request.post("/projects/local", { data: { path: repo } })).json();
  const ws = await (await request.post("/workstreams", { data: { name: `${name} ${Date.now()}`, projects: [{ projectId: project.id, role: "decide", decideAlone: ["decide-default"] }] } })).json();
  made.workstreams.push(ws.id);
  return ws as { id: string; name: string };
}

/** claude's one-time workspace trust, as the owner gives it by hand. */
function trust(workstreamId: string) {
  const file = join(SESSION_HOME, ".claude.json");
  mkdirSync(SESSION_HOME, { recursive: true });
  const cfg = existsSync(file) ? (JSON.parse(readFileSync(file, "utf8")) as { projects?: Record<string, unknown> }) : {};
  cfg.projects = { ...(cfg.projects ?? {}), [join(SESSION_HOME, ".wissel", "coordinator", workstreamId)]: { hasTrustDialogAccepted: true } };
  writeFileSync(file, JSON.stringify(cfg));
}

test.describe("Coordinator session chat", () => {
  test.afterEach(async ({ request }) => {
    for (const id of made.workstreams.splice(0)) await request.post(`/workstreams/${id}/session/stop`);
  });

  test("a workstream on cards shows today's Conversation tab", async ({ page, request }) => {
    const ws = await workstream(request, "Cards");
    await page.goto(`/app#/coordinator/${ws.id}`);
    const window = page.getByRole("region", { name: `Coordinator for ${ws.name}` });
    await expect(window.getByRole("button", { name: "Status now" })).toBeVisible();
    await expect(window.locator("ol.ws-events")).toHaveCount(1);
    await expect(window.getByRole("group", { name: "Coordinator session" })).toHaveCount(0);
    await expect(window.locator("ol.ws-chat")).toHaveCount(0);
    // The window says cards run, and why; the session can't start on cards.
    const judgment = window.getByRole("group", { name: "Judgment" });
    await expect(judgment).toContainText("Judgment runs as decision cards: the workstream is set to decision cards.");
    await expect(judgment.getByRole("button", { name: "Use the coordinator session" })).toBeVisible();
    const refused = await request.post(`/workstreams/${ws.id}/session/start`);
    expect(refused.status()).toBe(409);
    expect((await refused.json()).error).toContain("set to decision cards");
  });

  test("turn it on, the briefing streams in with its gate chip, a message gets its answer, Stop and Restart", async ({ page, request }) => {
    const ws = await workstream(request, "Session");
    trust(ws.id);
    await page.goto(`/app#/coordinator/${ws.id}`);
    const window = page.getByRole("region", { name: `Coordinator for ${ws.name}` });
    await expect(window.locator("ol.ws-events")).toHaveCount(1);

    // Switch the mode to session in the window: the chat replaces today's
    // tab, and the window says cards run until the session is started.
    const judgment = window.getByRole("group", { name: "Judgment" });
    await judgment.getByRole("button", { name: "Use the coordinator session" }).click();
    await expect(window.locator("ol.ws-chat")).toHaveCount(1);
    await expect(window.locator("ol.ws-events")).toHaveCount(0);
    await expect(judgment).toContainText("Judgment runs as decision cards: the session is stopped");
    expect((await (await request.get(`/workstreams/${ws.id}`)).json()).coordinator).toEqual({ mode: "session" });

    // Turn the session on. The page already open follows the stream, so
    // the briefing reply streams in without a reload.
    const started = await request.post(`/workstreams/${ws.id}/session/start`);
    expect(started.ok()).toBe(true);
    await expect(judgment).toContainText("Judgment runs in the coordinator session.");
    const chat = window.getByRole("list", { name: "Conversation" });
    await expect(chat.locator(".ws-chat-assistant").first()).toContainText("I read the board", { timeout: 15_000 });
    // Markdown, escaped: bold is bold, an HTML tag is text.
    await expect(chat.locator(".ws-chat-assistant strong").first()).toHaveText("Briefed.");
    await expect(chat.locator(".ws-chat-assistant").first()).toContainText("<b>nothing</b> here is HTML");
    await expect(chat.locator(".ws-chat-assistant b")).toHaveCount(0);

    // The tool call, folded, with its gate verdict chip.
    const tool = chat.locator(".ws-chat-tool").first();
    await expect(tool.locator(".ws-tool-name")).toHaveText("propose_action");
    await expect(tool.getByLabel("Gate: allowed")).toHaveText("allowed");
    await tool.locator("summary").click();
    await expect(tool.locator(".ws-tool-input")).toContainText("channel.post");

    // The header: live, today's spend against the cap, context, the link.
    const head = window.getByRole("group", { name: "Coordinator session" });
    await expect(head).toContainText("Live");
    await expect(head).toContainText("$0.01 of $5.00 today");
    await expect(head).toContainText("context 1k of 200k");
    await expect(head.getByRole("link", { name: "open in Claude" })).toHaveAttribute("href", /^https:\/\/claude\.ai\/code\/fake-session-/);

    // Send a message: it shows on the right, then its answer streams in.
    await window.getByLabel("Message the coordinator").fill("Hold the export until CI is green");
    await window.getByRole("button", { name: "Send" }).click();
    await expect(chat.locator(".ws-chat-owner")).toContainText("Hold the export until CI is green");
    await expect(chat.locator(".ws-chat-assistant").nth(1)).toContainText("hold the export until CI is green", { timeout: 15_000 });
    await expect(head).toContainText("$0.02 of $5.00 today");

    // Stop, then Restart: it resumes its conversation, idle until its next input.
    await head.getByRole("button", { name: "Stop", exact: true }).click();
    await expect(head).toContainText("Stopped");
    expect((await (await request.get(`/workstreams/${ws.id}/session`)).json()).row.state).toBe("stopped");
    await head.getByRole("button", { name: "Restart", exact: true }).click();
    await expect(head).toContainText("Idle");
    expect((await (await request.get(`/workstreams/${ws.id}/session`)).json()).row.state).toBe("idle");

    // A reload catches up from the transcript: the chat is all still there.
    await page.reload();
    await expect(chat.locator(".ws-chat-owner")).toContainText("Hold the export until CI is green");
    await expect(chat.locator(".ws-chat-tool").first().getByLabel("Gate: allowed")).toBeVisible();

    // Back to decision cards: today's tab, and the session stopped.
    await judgment.getByRole("button", { name: "Use decision cards" }).click();
    await expect(window.locator("ol.ws-events")).toHaveCount(1);
    await expect(window.locator("ol.ws-chat")).toHaveCount(0);
    await expect(judgment).toContainText("the workstream is set to decision cards");
    expect((await (await request.get(`/workstreams/${ws.id}/session`)).json()).row.state).toBe("stopped");
  });
});
