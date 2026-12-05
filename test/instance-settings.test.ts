import { describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { APPLIES_TEXT, GROUP_LABELS, SETTING_DEFS, STARTUP_ONLY, STARTUP_WHY, settingDef, type SettingKey } from "../src/core/instance-settings.ts";
import { InstanceSettings, envLockedError } from "../src/services/instance-settings.ts";
import { autoMergeSwitchOn, reviewGuardOn } from "../src/core/orchestrator.ts";
import { parallelHintOn } from "../src/core/prompt.ts";
import { planHoldMinutes } from "../src/services/plan-hold.ts";
import { stallAfterMinutes } from "../src/services/stall-watch.ts";
import { thresholdsFromEnv } from "../src/services/host-guard.ts";

// docs/SDD-settings-tab.md §5, registry and precedence.

/** §2.1: every variable that moves to Settings. */
const MOVES = [
  "WISSEL_ORCHESTRATOR",
  "WISSEL_EXECUTE_WRITE_TIER",
  "WISSEL_MAX_CONCURRENT_TASKS",
  "WISSEL_SWEEP_SPEND_CEILING_USD",
  "WISSEL_AUTO_CHAIN",
  "WISSEL_AUTO_MERGE",
  "WISSEL_REVIEW_GUARD",
  "WISSEL_PARALLEL_HINT",
  "WISSEL_REMOTE_CONTROL",
  "WISSEL_MEMORY_CURATION",
  "WISSEL_MEMORY_INTERVAL_HOURS",
  "WISSEL_MEMORY_INJECTION",
  "WISSEL_AUTO_ARCHIVE",
  "WISSEL_ARCHIVE_CHECK_INTERVAL_HOURS",
  "WISSEL_MODEL_REFRESH",
  "WISSEL_MODEL_REFRESH_INTERVAL_HOURS",
  "WISSEL_MERGE_HEALTH",
  "WISSEL_MERGE_HEALTH_INTERVAL_HOURS",
  "WISSEL_PR_WATCH",
  "WISSEL_STALL_AFTER",
  "WISSEL_HOST_GUARD",
  "WISSEL_HOST_GUARD_LOAD_PER_CORE",
  "WISSEL_HOST_GUARD_MIN_MEMORY_PCT",
  "WISSEL_HOST_GUARD_MIN_DISK_GB",
  "WISSEL_HOST_GUARD_MIN_TEMP_GB",
  "WISSEL_CHANNEL_INTERVAL_MS",
  "WISSEL_CHANNEL_READ_MS",
  "WISSEL_OWNER_COMMENTS",
  "WISSEL_PLAN_HOLD_MINUTES",
  "WISSEL_TTS_URL",
  "WISSEL_TTS_VOICE",
  "WISSEL_STT_URL",
  "WISSEL_STT_MODEL",
  "WISSEL_STT_LANGUAGE",
];

/** §2.2: start-up only. */
const STAYS = [
  "WISSEL_BIND",
  "WISSEL_ALLOW_OPEN_BIND",
  "WISSEL_PORT",
  "WISSEL_AUTH",
  "WISSEL_PUBLIC_URL",
  "WISSEL_WRITE_SANDBOX",
  "WISSEL_HARD_LIMITS_PATH",
  "WISSEL_DB_PATH",
  "WISSEL_TELEMETRY_PATH",
  "WISSEL_HARNESSES_PATH",
  "WISSEL_MCP_SERVERS_PATH",
  "WISSEL_MEMORY_PATH",
  "WISSEL_MODELS_CACHE_PATH",
  "WISSEL_INTEGRATIONS_PATH",
  "WISSEL_AUDIO_DIR",
  "WISSEL_OWNER_HANDLE",
  "WISSEL_SUPERVISOR",
  "WISSEL_COMMIT",
  "WISSEL_CONCIERGE_SCRIPT",
  "WISSEL_COORDINATOR_SESSION_SCRIPT",
  "WISSEL_API_URL",
  "WISSEL_TOKEN",
];

describe("registry coverage", () => {
  test("every §2.1 variable has exactly one entry, and nothing else does", () => {
    const envs = SETTING_DEFS.map((d) => d.env);
    for (const v of MOVES) expect(envs.filter((e) => e === v)).toEqual([v]);
    expect([...envs].sort()).toEqual([...MOVES].sort());
  });

  test("no §2.2 variable has an entry", () => {
    const envs = new Set(SETTING_DEFS.map((d) => d.env));
    for (const v of STAYS) expect(envs.has(v)).toBe(false);
  });

  test("the start-up-only list is exactly §2.2, each with a label and a reason", () => {
    expect(STARTUP_ONLY.map((s) => s.env).sort()).toEqual([...STAYS].sort());
    for (const s of STARTUP_ONLY) {
      expect(s.label.trim()).not.toBe("");
      expect(STARTUP_WHY[s.kind]).toBeTruthy();
    }
    expect(STARTUP_ONLY.filter((s) => s.secret).map((s) => s.env)).toEqual(["WISSEL_TOKEN"]);
  });

  test("keys are unique, and every entry is complete", () => {
    const keys = SETTING_DEFS.map((d) => d.key);
    expect(new Set(keys).size).toBe(keys.length);
    for (const d of SETTING_DEFS) {
      expect(d.label.trim()).not.toBe("");
      expect(d.help.trim()).not.toBe("");
      expect(GROUP_LABELS[d.group]).toBeTruthy();
      expect(APPLIES_TEXT[d.applies]).toBeTruthy();
      // The default is itself a value the page could store.
      expect(d.validate(d.default)).toEqual({ ok: true, value: d.default });
    }
  });

  test("settingDef refuses a key the registry hasn't got", () => {
    expect(settingDef("nope")).toBeUndefined();
    expect(settingDef("toString")).toBeUndefined();
    expect(settingDef("orchestrator")?.env).toBe("WISSEL_ORCHESTRATOR");
  });
});

// Today's readings, copied from src/api/server.ts where they are inline,
// and called directly where a helper exports them. `raw` is the env var's
// text; each `parse` must give the same value for the same text.
type Today = (raw: string) => unknown;
const serverBool: Today = (raw) => ["1", "true"].includes(raw);
const serverOptionalNumber: Today = (raw) => (raw ? Number(raw) : undefined);
const serverHours = (fallback: number): Today => (raw) => (raw ? Number(raw) : fallback);
const serverText: Today = (raw) => raw || undefined;

const TODAY: Record<SettingKey, Today> = {
  orchestrator: serverBool,
  executeWriteTier: serverBool,
  maxConcurrentTasks: serverOptionalNumber,
  sweepSpendCeilingUsd: serverOptionalNumber,
  autoChain: serverBool,
  autoMerge: (raw) => autoMergeSwitchOn({ WISSEL_AUTO_MERGE: raw }),
  reviewGuard: (raw) => reviewGuardOn({ WISSEL_REVIEW_GUARD: raw }),
  parallelHint: (raw) => parallelHintOn({ WISSEL_PARALLEL_HINT: raw }),
  remoteControl: (raw) => !["0", "false"].includes(raw.toLowerCase()),
  memoryCuration: serverBool,
  memoryIntervalHours: serverHours(24),
  memoryInjection: serverBool,
  autoArchive: serverBool,
  archiveCheckIntervalHours: serverHours(1),
  modelRefresh: serverBool,
  modelRefreshIntervalHours: serverHours(24),
  mergeHealth: serverBool,
  mergeHealthIntervalHours: serverHours(1),
  prWatch: (raw) => raw !== "0",
  stallAfterMinutes: (raw) => stallAfterMinutes({ WISSEL_STALL_AFTER: raw }),
  hostGuard: (raw) => raw === "1",
  hostGuardLoadPerCore: (raw) => thresholdsFromEnv({ WISSEL_HOST_GUARD_LOAD_PER_CORE: raw }).loadPerCore,
  hostGuardMinMemoryPct: (raw) => thresholdsFromEnv({ WISSEL_HOST_GUARD_MIN_MEMORY_PCT: raw }).minMemoryFreePct,
  hostGuardMinDiskGb: (raw) => thresholdsFromEnv({ WISSEL_HOST_GUARD_MIN_DISK_GB: raw }).minDiskFreeGb,
  hostGuardMinTempGb: (raw) => thresholdsFromEnv({ WISSEL_HOST_GUARD_MIN_TEMP_GB: raw }).minTempFreeGb,
  channelIntervalMs: (raw) => Number(raw ?? 15 * 60_000),
  channelReadMs: (raw) => Number(raw ?? 0),
  ownerComments: (raw) => raw !== "0",
  planHoldMinutes: (raw) => planHoldMinutes({ WISSEL_PLAN_HOLD_MINUTES: raw }),
  ttsUrl: serverText,
  ttsVoice: serverText,
  sttUrl: serverText,
  sttModel: serverText,
  sttLanguage: serverText,
};

const BOOL_TEXTS = ["", "0", "1", "true", "TRUE", "True", " 1 ", "on", "ON", "yes", "no", "off", "false", "False", "2", "x"];
const NUMBER_TEXTS = ["", "0", "1", "2.5", "-1", "  3 ", "abc", "1e3", "Infinity", "NaN", "30", "1440", "1441", "60000"];
const TEXT_TEXTS = ["", " ", "http://127.0.0.1:9999", "af_bella", "en", "Systran/faster-whisper-large-v3"];

function textsFor(key: SettingKey): string[] {
  const def = settingDef(key);
  if (typeof def.default === "boolean") return BOOL_TEXTS;
  if (typeof def.default === "number" || def.default === null) return key === "sttLanguage" ? TEXT_TEXTS : NUMBER_TEXTS;
  return TEXT_TEXTS;
}

describe("parse matches today's reading", () => {
  for (const def of SETTING_DEFS) {
    const key = def.key as SettingKey;
    test.each(textsFor(key))(`${def.env}=%p`, (raw) => {
      expect(def.parse(raw)).toEqual(TODAY[key](raw) as never);
    });
  }

  test("an unset variable reads as the default today, the same as the registry's default", () => {
    // The inline server readings with the variable absent.
    expect(["1", "true"].includes(process.env.WISSEL_UNSET_FOR_TEST ?? "")).toBe(settingDef("orchestrator").default);
    expect(autoMergeSwitchOn({})).toBe(settingDef("autoMerge").default);
    expect(reviewGuardOn({})).toBe(settingDef("reviewGuard").default);
    expect(parallelHintOn({})).toBe(settingDef("parallelHint").default);
    expect(planHoldMinutes({})).toBe(settingDef("planHoldMinutes").default);
    expect(stallAfterMinutes({})).toBe(settingDef("stallAfterMinutes").default);
    const t = thresholdsFromEnv({});
    expect([t.loadPerCore, t.minMemoryFreePct, t.minDiskFreeGb, t.minTempFreeGb]).toEqual([
      settingDef("hostGuardLoadPerCore").default,
      settingDef("hostGuardMinMemoryPct").default,
      settingDef("hostGuardMinDiskGb").default,
      settingDef("hostGuardMinTempGb").default,
    ]);
    const absent: Record<string, string | undefined> = {};
    expect(Number(absent.WISSEL_CHANNEL_INTERVAL_MS ?? 15 * 60_000)).toBe(settingDef("channelIntervalMs").default);
    expect(Number(absent.WISSEL_CHANNEL_READ_MS ?? 0)).toBe(settingDef("channelReadMs").default);
  });
});

/** Values each validator must refuse, by key. */
const BAD: Record<SettingKey, unknown[]> = {} as Record<SettingKey, unknown[]>;
const boolBad = ["true", 1, 0, null, undefined, "", {}];
const hoursBad = [0, -1, "24", null, Number.NaN, Number.POSITIVE_INFINITY, 597, true];
const thresholdBad = [-1, "3", null, Number.NaN, Number.POSITIVE_INFINITY, true];
for (const d of SETTING_DEFS) {
  const key = d.key as SettingKey;
  if (typeof d.default === "boolean") BAD[key] = boolBad;
}
Object.assign(BAD, {
  maxConcurrentTasks: [0, -1, 1.5, "3", Number.NaN, Number.POSITIVE_INFINITY, true],
  sweepSpendCeilingUsd: [-0.01, "5", Number.NaN, Number.POSITIVE_INFINITY, false],
  memoryIntervalHours: hoursBad,
  archiveCheckIntervalHours: hoursBad,
  modelRefreshIntervalHours: hoursBad,
  mergeHealthIntervalHours: hoursBad,
  hostGuardLoadPerCore: thresholdBad,
  hostGuardMinMemoryPct: [...thresholdBad, 100.5],
  hostGuardMinDiskGb: thresholdBad,
  hostGuardMinTempGb: thresholdBad,
  channelIntervalMs: [1, 59_999, -60_000, 60_000.5, "900000", null, 2 ** 31],
  channelReadMs: [1, 59_999, -1, "0", null, 2 ** 31],
  planHoldMinutes: [-1, 1441, 1.5, "10", null, Number.NaN],
  stallAfterMinutes: [-1, 1.5, "2h", "120", null, Number.NaN, 30 * 24 * 60 + 1],
  ttsUrl: ["", "  ", "not a url", "ftp://host/x", "file:///etc/passwd", "javascript:alert(1)", 42, null],
  ttsVoice: ["", "   ", 42, null, "a\nb", "x".repeat(201)],
  sttUrl: ["", "127.0.0.1:8000", "ws://host", 42, null],
  sttModel: ["", " ", 7, null, "bad\u0000model"],
  sttLanguage: ["eng", "e", "e1", 12, "en-US", true],
});

describe("validators refuse bad values", () => {
  test("every setting has bad values to refuse", () => {
    for (const d of SETTING_DEFS) expect(BAD[d.key as SettingKey]?.length ?? 0).toBeGreaterThan(0);
  });
  for (const def of SETTING_DEFS) {
    test.each(BAD[def.key as SettingKey] ?? [])(`${def.key} refuses %p`, (v) => {
      const r = def.validate(v);
      expect(r.ok).toBe(false);
      if (!r.ok) expect(r.error).not.toBe("");
    });
  }

  test("and accept good ones, normalised", () => {
    expect(settingDef("maxConcurrentTasks").validate(3)).toEqual({ ok: true, value: 3 });
    expect(settingDef("maxConcurrentTasks").validate("")).toEqual({ ok: true, value: null });
    expect(settingDef("sweepSpendCeilingUsd").validate(0)).toEqual({ ok: true, value: 0 });
    expect(settingDef("channelIntervalMs").validate(0)).toEqual({ ok: true, value: 0 });
    expect(settingDef("channelIntervalMs").validate(60_000)).toEqual({ ok: true, value: 60_000 });
    expect(settingDef("planHoldMinutes").validate(1440)).toEqual({ ok: true, value: 1440 });
    expect(settingDef("ttsUrl").validate(" https://tts.local:8880 ")).toEqual({ ok: true, value: "https://tts.local:8880" });
    expect(settingDef("sttLanguage").validate("NL")).toEqual({ ok: true, value: "nl" });
    expect(settingDef("sttLanguage").validate(null)).toEqual({ ok: true, value: null });
    expect(settingDef("memoryIntervalHours").validate(0.5)).toEqual({ ok: true, value: 0.5 });
  });
});

describe("InstanceSettings precedence", () => {
  const T0 = new Date("2026-11-28T10:00:00.000Z");

  test("default, then stored, and env beats both", () => {
    const db = new Database(":memory:");
    const plain = new InstanceSettings(db, {});
    expect(plain.get("orchestrator")).toBe(false);
    expect(plain.source("orchestrator")).toBe("default");
    expect(plain.set("orchestrator", true, "u-owner", T0)).toEqual({ ok: true, value: true, changed: true });
    expect(plain.get("orchestrator")).toBe(true);
    expect(plain.source("orchestrator")).toBe("settings");

    // The same table, a board started with the variable set.
    const locked = new InstanceSettings(db, { WISSEL_ORCHESTRATOR: "0" });
    expect(locked.get("orchestrator")).toBe(false);
    expect(locked.source("orchestrator")).toBe("env");
  });

  test("the env var is read once, at start", () => {
    const env: Record<string, string | undefined> = { WISSEL_MAX_CONCURRENT_TASKS: "4" };
    const s = new InstanceSettings(new Database(":memory:"), env);
    env.WISSEL_MAX_CONCURRENT_TASKS = "9";
    env.WISSEL_ORCHESTRATOR = "1";
    expect(s.get("maxConcurrentTasks")).toBe(4);
    expect(s.get("orchestrator")).toBe(false);
  });

  test("text today reads as unset leaves the setting to the page", () => {
    const s = new InstanceSettings(new Database(":memory:"), { WISSEL_TTS_URL: "", WISSEL_MAX_CONCURRENT_TASKS: "" });
    expect(s.source("ttsUrl")).toBe("default");
    expect(s.source("maxConcurrentTasks")).toBe("default");
    expect(s.set("maxConcurrentTasks", 2, "u-owner").ok).toBe(true);
    expect(s.get("maxConcurrentTasks")).toBe(2);
  });

  test("an env-locked key refuses set and reset, and nothing is stored", () => {
    const db = new Database(":memory:");
    const s = new InstanceSettings(db, { WISSEL_PR_WATCH: "0" });
    expect(s.get("prWatch")).toBe(false);
    expect(s.set("prWatch", true, "u-owner")).toEqual({ ok: false, status: 409, error: "set by WISSEL_PR_WATCH at start" });
    expect(s.reset("prWatch")).toEqual({ ok: false, status: 409, error: envLockedError("WISSEL_PR_WATCH") });
    expect(db.query("SELECT COUNT(*) AS n FROM instance_settings").get()).toEqual({ n: 0 });
    expect(s.get("prWatch")).toBe(false);
  });

  test("an unknown key or a bad value is never stored", () => {
    const db = new Database(":memory:");
    const s = new InstanceSettings(db, {});
    expect(s.set("WISSEL_BIND", "0.0.0.0", "u-owner")).toMatchObject({ ok: false, status: 404 });
    expect(s.set("bind", "0.0.0.0", "u-owner")).toMatchObject({ ok: false, status: 404 });
    expect(s.set("__proto__", 1, "u-owner")).toMatchObject({ ok: false, status: 404 });
    expect(s.set("maxConcurrentTasks", 0, "u-owner")).toMatchObject({ ok: false, status: 400 });
    expect(s.set("ttsUrl", "file:///etc/passwd", "u-owner")).toMatchObject({ ok: false, status: 400 });
    expect(db.query("SELECT COUNT(*) AS n FROM instance_settings").get()).toEqual({ n: 0 });
  });

  test("a stored row the validator refuses is ignored, not trusted", () => {
    const db = new Database(":memory:");
    const s = new InstanceSettings(db, {});
    db.run("INSERT INTO instance_settings (key, value, updatedAt, updatedBy) VALUES ('planHoldMinutes', '99999', 'x', 'y'), ('channelReadMs', 'not json', 'x', 'y')");
    expect(s.get("planHoldMinutes")).toBe(10);
    expect(s.source("planHoldMinutes")).toBe("default");
    expect(s.get("channelReadMs")).toBe(0);
  });

  test("reset goes back to the default", () => {
    const s = new InstanceSettings(new Database(":memory:"), {});
    s.set("planHoldMinutes", 30, "u-owner");
    expect(s.reset("planHoldMinutes")).toEqual({ ok: true, value: 10, changed: true });
    expect(s.source("planHoldMinutes")).toBe("default");
  });

  test("the table survives a reopen (healed, not recreated)", () => {
    const db = new Database(":memory:");
    new InstanceSettings(db, {}).set("autoChain", true, "u-owner", T0);
    const again = new InstanceSettings(db, {});
    expect(again.get("autoChain")).toBe(true);
  });

  test("describe gives value, source, default and group for every setting", () => {
    const s = new InstanceSettings(new Database(":memory:"), { WISSEL_PR_WATCH: "0" });
    s.set("planHoldMinutes", 5, "u-owner", T0);
    const all = s.describe();
    expect(all.map((v) => v.key)).toEqual(SETTING_DEFS.map((d) => d.key));
    expect(all.find((v) => v.key === "prWatch")).toMatchObject({ value: false, default: true, source: "env", readOnly: true, envText: "0", env: "WISSEL_PR_WATCH", group: "jobs" });
    expect(all.find((v) => v.key === "planHoldMinutes")).toMatchObject({ value: 5, default: 10, source: "settings", readOnly: false, updatedAt: T0.toISOString(), updatedBy: "u-owner", group: "coordinator" });
    expect(all.find((v) => v.key === "orchestrator")).toMatchObject({ value: false, default: false, source: "default", readOnly: false, group: "running" });
    expect(all.find((v) => v.key === "orchestrator")).not.toHaveProperty("updatedBy");
  });

  test("changed fires once per change of the effective value", () => {
    const s = new InstanceSettings(new Database(":memory:"), {});
    const seen: string[] = [];
    const stop = s.onChanged((k) => seen.push(k));
    s.set("orchestrator", true, "u-owner");
    s.set("orchestrator", true, "u-owner");
    s.set("maxConcurrentTasks", 0, "u-owner");
    s.reset("orchestrator");
    s.reset("orchestrator");
    expect(seen).toEqual(["orchestrator", "orchestrator"]);
    stop();
    s.set("orchestrator", true, "u-owner");
    expect(seen).toHaveLength(2);
  });
});
