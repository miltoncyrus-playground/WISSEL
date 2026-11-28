import { describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import {
  confirmBoxHtml,
  controlValue,
  createSettingsFlow,
  type SettingRowView,
  settingRowHtml,
  settingsPanelsHtml,
  shortDate,
  sourceText,
  startupPanelHtml,
} from "../src/api/public/board-settings.js";
import { SETTING_DEFS } from "../src/core/instance-settings.ts";
import { InstanceSettings, settingControl } from "../src/services/instance-settings.ts";

// docs/SDD-settings-tab.md §4.5, §5 "UI renderers", card 6: escaping, the
// env-locked chip, and the confirm flow.

const base: SettingRowView = {
  key: "parallelHint",
  group: "running",
  label: "Parallel hint",
  help: "Adds a hint.",
  env: "WISSEL_PARALLEL_HINT",
  control: "switch",
  value: false,
  default: false,
  source: "default",
  readOnly: false,
};

describe("the settings renderers", () => {
  test("every value is escaped, so a label, help, value or start-up value can't become markup", () => {
    const html = settingRowHtml({ ...base, key: 'k"x', label: "<img src=x onerror=alert(1)>", help: "<script>h</script>", control: "text", value: '"><b>v</b>', default: "<i>d</i>", source: "settings", updatedBy: "<u>who</u>", updatedAt: "2026-11-28T10:00:00Z" });
    expect(html).not.toContain("<img");
    expect(html).not.toContain("<script>");
    expect(html).not.toContain("<b>");
    expect(html).not.toContain("<i>");
    expect(html).not.toContain("<u>");
    expect(html).toContain("&lt;img src=x onerror=alert(1)&gt;");
    expect(html).toContain('value="&quot;&gt;&lt;b&gt;v&lt;/b&gt;"');
    expect(html).toContain('data-setting="k&quot;x"');
    const startup = startupPanelHtml([{ env: "WISSEL_DB_PATH", label: "<b>db</b>", why: "<script>w</script>", set: true, value: "/tmp/<x>.db" }]);
    expect(startup).not.toContain("<b>db");
    expect(startup).not.toContain("<script>");
    expect(startup).toContain("/tmp/&lt;x&gt;.db");
    expect(confirmBoxHtml("k", "<img>")).not.toContain("<img>");
  });

  test("an env-locked setting gets the 'set by WISSEL_X at start' chip and a disabled control", () => {
    const html = settingRowHtml({ ...base, key: "prWatch", env: "WISSEL_PR_WATCH", source: "env", readOnly: true });
    expect(html).toContain("set by WISSEL_PR_WATCH at start · read-only");
    expect(html).toContain('data-source="env"');
    expect(html).toMatch(/<input type="checkbox"[^>]*disabled/);
    expect(html).not.toContain("Use default");
    const free = settingRowHtml(base);
    expect(free).not.toContain("disabled");
    expect(free).toContain(">default</span>");
  });

  test("the source chip says who changed it and when; the default and value in plain words", () => {
    const s: SettingRowView = { ...base, source: "settings", value: true, updatedBy: "owner", updatedAt: "2026-11-28T23:30:00.000Z" };
    expect(sourceText(s)).toBe("changed by owner on 28 Nov");
    expect(sourceText(s, (id) => (id === "owner" ? "milton" : id))).toBe("changed by milton on 28 Nov");
    expect(shortDate("2026-01-05T00:00:00Z")).toBe("5 Jan");
    const html = settingRowHtml(s);
    expect(html).toContain("Default: <span class=\"mono\">off</span>");
    expect(html).toContain(" checked");
    expect(html).toContain('data-reset="parallelHint"');
    expect(settingRowHtml({ ...base, control: "number", value: null, default: null })).toContain('type="number"');
  });

  test("one panel per group in order, then the start-up panel with a secret never shown", () => {
    const html = settingsPanelsHtml([{ ...base, group: "audio" }, base]);
    expect([...html.matchAll(/<h2>([^<]+)<\/h2>/g)].map((m) => m[1])).toEqual(["Running work", "Audio and voice"]);
    const startup = startupPanelHtml([
      { env: "WISSEL_TOKEN", label: "CLI token", why: "Set once, or by tools.", set: true, secret: true },
      { env: "WISSEL_BIND", label: "Bind address", why: "Guards the front door.", set: false },
    ]);
    expect(startup).toContain("Set at start-up");
    expect(startup).toContain("set (not shown)");
    expect(startup).toContain("not set");
  });

  test("a control's value as the API takes it", () => {
    expect(controlValue("switch", { checked: true })).toBe(true);
    expect(controlValue("number", { value: " 3 " })).toBe(3);
    expect(controlValue("number", { value: "" })).toBeNull();
    expect(controlValue("text", { value: " en " })).toBe("en");
  });

  test("every registry setting gets a control: switches for booleans, number boxes for numbers, text otherwise", () => {
    const controls = Object.fromEntries(new InstanceSettings(new Database(":memory:"), {}).describe().map((s) => [s.key, s.control]));
    expect(Object.keys(controls).length).toBe(SETTING_DEFS.length);
    expect(controls).toMatchObject({ orchestrator: "switch", maxConcurrentTasks: "number", sweepSpendCeilingUsd: "number", planHoldMinutes: "number", ttsUrl: "text", sttLanguage: "text" });
    expect(settingControl({ default: null, validate: () => ({ ok: false }) })).toBe("text");
  });
});

describe("the confirm flow", () => {
  function fakeApi() {
    const calls: { method: string; path: string; body: Record<string, unknown> }[] = [];
    let applied: unknown;
    const api = async (method: string, path: string, body: Record<string, unknown>) => {
      calls.push({ method, path, body });
      if (body.confirm !== true) return { status: 409, data: { confirmRequired: true, message: "This changes it from off to on." } };
      applied = method === "POST" ? body.value : false;
      return { status: 200, data: { setting: { ...base, value: applied, source: "settings" }, changed: true } };
    };
    return { api, calls, applied: () => applied };
  }

  test("a change shows the server's message; only Confirm sends confirm: true", async () => {
    const f = fakeApi();
    const flow = createSettingsFlow(f.api);
    expect(await flow.propose("parallelHint", true)).toEqual({ state: "confirm", message: "This changes it from off to on." });
    expect(f.calls).toEqual([{ method: "POST", path: "/settings/parallelHint", body: { value: true } }]);
    const done = await flow.confirm();
    expect(done.state).toBe("done");
    expect(f.calls[1]).toEqual({ method: "POST", path: "/settings/parallelHint", body: { value: true, confirm: true } });
    expect(f.applied()).toBe(true);
    expect(flow.pending()).toBeNull();
  });

  test("Cancel sends nothing and leaves nothing to confirm", async () => {
    const f = fakeApi();
    const flow = createSettingsFlow(f.api);
    await flow.propose("parallelHint", true);
    flow.cancel();
    expect(f.calls.length).toBe(1);
    expect(f.calls.some((c) => c.body.confirm === true)).toBe(false);
    expect(flow.pending()).toBeNull();
    expect((await flow.confirm()).state).toBe("error");
    expect(f.calls.length).toBe(1);
    expect(f.applied()).toBeUndefined();
  });

  test("Use default is a DELETE with the same confirm step; a refusal is an error, with nothing pending", async () => {
    const f = fakeApi();
    const flow = createSettingsFlow(f.api);
    expect((await flow.proposeReset("a b")).state).toBe("confirm");
    await flow.confirm();
    expect(f.calls.map((c) => [c.method, c.path, c.body])).toEqual([
      ["DELETE", "/settings/a%20b", {}],
      ["DELETE", "/settings/a%20b", { confirm: true }],
    ]);
    const refusing = createSettingsFlow(async () => ({ status: 409, data: { error: "set by WISSEL_PR_WATCH at start" } }));
    expect(await refusing.propose("prWatch", true)).toEqual({ state: "error", error: "set by WISSEL_PR_WATCH at start" });
    expect(refusing.pending()).toBeNull();
  });
});
