import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createApp } from "../src/api/server.ts";
import { HarnessPool } from "../src/core/harness-pool.ts";
import { Registry } from "../src/core/registry.ts";
import { SqliteBoard } from "../src/services/board.ts";
import { describeProposal } from "../src/services/proposal.ts";
import { workstreamPolicyChanges, type WorkstreamProject } from "../src/services/workstreams.ts";
import type { TaskCard } from "../src/core/types.ts";

// Gaps the first coordinator run on the live board found (2026-11-28,
// the Settings tab): the gate's ask showed no proposal, a decision card's
// result dropped its decision, and decideAlone changed with no confirm.

describe("what the gate asks about, in words", () => {
  test("each decision kind and the common actions read plainly", () => {
    expect(describeProposal({ kind: "decision", decisionKind: "triage-red", payload: { subjectId: "0f2d6967-x", output: { kind: "triage-red", verdict: "fix-round", reason: "Typecheck fails: duplicate import." } } })).toEqual(["Triage for card 0f2d6967: fix-round.", "Why: Typecheck fails: duplicate import."]);
    expect(describeProposal({ kind: "decision", payload: { output: { kind: "plan-batch", cards: [{ key: "S1", title: "Store", body: "b" }, { title: "UI", body: "b" }] } } })).toEqual(["Start 2 card(s):", "- S1: Store", "- UI"]);
    expect(describeProposal({ kind: "decision", payload: { output: { kind: "decide-default", text: "Use UTC", alternative: "Local", lean: "Logs compare" } } })).toEqual(["Take the default: Use UTC", "Alternative: Local", "Why: Logs compare"]);
    expect(describeProposal({ kind: "card.start", payload: { card: { key: "A4", title: "Add export" } } })).toEqual(["Start a card: A4 Add export."]);
    expect(describeProposal({ kind: "channel.post", message: "claim", payload: { message: { kind: "claim", text: "Taking A4" } } })).toEqual(["Post a claim to the channel: Taking A4"]);
  });

  test("a policy change is listed field by field; other fields aren't", () => {
    const before: WorkstreamProject[] = [{ projectId: "p1aaaaaaaa", role: "decide", decideAlone: ["plan-batch"], mustAsk: [], never: [] }];
    expect(workstreamPolicyChanges(before, [{ ...before[0]!, decideAlone: ["plan-batch", "triage-red"] }])).toEqual(["p1aaaaaa decideAlone [plan-batch] -> [plan-batch, triage-red]"]);
    expect(workstreamPolicyChanges(before, before)).toEqual([]);
    expect(workstreamPolicyChanges(before, [])).toEqual(["project p1aaaaaa removed"]);
  });
});

describe("through the server", () => {
  let dir: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "wissel-gaps-"));
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  async function setup(role: string, decideAlone: string[]) {
    const board = new SqliteBoard();
    const app = createApp(board, await Registry.load(), undefined, { harnesses: HarnessPool.from([]) });
    const call = async (method: string, path: string, body?: unknown) => {
      const r = await app(new Request(`http://x${path}`, { method, headers: { "content-type": "application/json" }, ...(body ? { body: JSON.stringify(body) } : {}) }));
      const text = await r.text();
      return { status: r.status, body: (text ? JSON.parse(text) : null) as Record<string, unknown> };
    };
    const repo = join(dir, "shop");
    mkdirSync(repo);
    Bun.spawnSync(["git", "init", "-q"], { cwd: repo });
    const projectId = (await call("POST", "/projects/local", { path: repo })).body.id as string;
    const ws = (await call("POST", "/workstreams", { name: "Checkout", projects: [{ projectId, role, decider: "Dana", decideAlone }] })).body.id as string;
    return { board, call, ws, projectId };
  }

  test("an ask names what Wissel proposes, and the decision is kept on the card's result", async () => {
    const { call, ws, projectId } = await setup("decide", []);
    const card = (await call("POST", `/workstreams/${ws}/decisions/start`, { kind: "decide-default", projectId, context: "Which timezone?" })).body as unknown as TaskCard;
    await call("POST", `/tasks/${card.id}/result`, { agentId: "decider", ok: true, summary: "decided", decision: { kind: "decide-default", text: "Use UTC", alternative: "Local time", lean: "Logs compare across hosts" } });
    const asks = (await call("GET", "/owner-tasks?status=open")).body as unknown as Array<{ title: string; why: string; steps: string[] }>;
    const ask = asks.find((t) => t.title.startsWith("Wissel asks"))!;
    expect(ask.why).toContain("Take the default: Use UTC");
    expect(ask.why).toContain("Why: Logs compare across hosts");
    expect(ask.steps[1]).toContain("add decide-default to the project's decideAlone");
    const result = (await call("GET", `/tasks/${card.id}/result`)).body;
    expect(result.decision).toEqual({ kind: "decide-default", text: "Use UTC", alternative: "Local time", lean: "Logs compare across hosts" });
  });

  // So a later give-up on the same card sees the question is still open
  // (src/services/conflict-decisions.ts, after 2026-12-05's loop).
  test("a resolve-conflict ask lists its subject card in blocks", async () => {
    const { call, ws, projectId, board } = await setup("decide", []);
    const subject = await board.create({ title: "F5: macOS", body: "b", labels: [], dependsOn: [] });
    const card = (await call("POST", `/workstreams/${ws}/decisions/start`, { kind: "resolve-conflict", projectId, context: "Conflict in server.ts", subjectId: subject.id })).body as unknown as TaskCard;
    await call("POST", `/tasks/${card.id}/result`, { agentId: "decider", ok: true, summary: "decided", decision: { kind: "resolve-conflict", verdict: "card", resolution: "Take main's side." } });
    const asks = (await call("GET", "/owner-tasks?status=open")).body as unknown as Array<{ title: string; blocks: string[] }>;
    const ask = asks.find((t) => t.title.includes("(resolve-conflict)"))!;
    expect(ask.blocks).toEqual([subject.id]);
  });

  test("changing what a project may do takes a confirm step; a rename doesn't", async () => {
    const { call, ws, projectId } = await setup("decide", ["plan-batch"]);
    const projects = [{ projectId, role: "decide", decider: "Dana", decideAlone: ["plan-batch", "triage-red"], mustAsk: [], never: [] }];
    const first = await call("PATCH", `/workstreams/${ws}`, { projects });
    expect(first.status).toBe(409);
    expect(first.body).toMatchObject({ confirmRequired: true });
    expect(String(first.body.message)).toContain("decideAlone [plan-batch] -> [plan-batch, triage-red]");
    expect(((await call("GET", `/workstreams/${ws}`)).body.projects as Array<{ decideAlone: string[] }>)[0]!.decideAlone).toEqual(["plan-batch"]);
    expect((await call("PATCH", `/workstreams/${ws}`, { projects, confirm: true })).status).toBe(200);
    expect(((await call("GET", `/workstreams/${ws}`)).body.projects as Array<{ decideAlone: string[] }>)[0]!.decideAlone).toEqual(["plan-batch", "triage-red"]);
    expect((await call("PATCH", `/workstreams/${ws}`, { name: "Checkout v2" })).status).toBe(200);
  });
});
