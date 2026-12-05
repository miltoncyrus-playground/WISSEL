// Instance settings registry (docs/SDD-settings-tab.md §4.1).
//
// One entry per board switch that moves from a start-up WISSEL_* variable
// to Setup > Settings (§2.1). Each entry knows its env var, its default,
// how today's code reads the env var's text (`parse`, kept identical so a
// variable left in the systemd unit means what it meant before) and how a
// value from the page is checked (`validate`). The start-up-only names
// (§2.2) are listed separately, for the read-only part of the tab; none of
// them has an entry here, and a test holds that line.
//
// `parse` returns undefined only where today's code treats the text as
// unset (the audio URLs and names, an empty cap); every other text is a
// value, exactly as today, even one `validate` would refuse from the page.
import { DEFAULT_TTS_URL, DEFAULT_TTS_VOICE } from "../executors/tts.ts";
import { DEFAULT_STT_MODEL, DEFAULT_STT_URL } from "../services/stt.ts";
import { DEFAULT_PLAN_HOLD_MINUTES } from "../services/plan-hold.ts";
import { DEFAULT_THRESHOLDS } from "../services/host-guard.ts";
import { DEFAULT_STALL_AFTER_MINUTES, MAX_STALL_AFTER_MINUTES, parseStallAfter } from "../services/stall-watch.ts";

export type SettingGroup = "running" | "jobs" | "coordinator" | "audio";

/** When a change takes effect: the wording the tab and the confirm step use. */
export type SettingApplies = "next-sweep" | "next-run" | "next-verdict" | "next-result" | "timer" | "next-reading" | "next-plan" | "next-request";

export const APPLIES_TEXT: Record<SettingApplies, string> = {
  "next-sweep": "on the next sweep",
  "next-run": "on the next run",
  "next-verdict": "on the next review verdict",
  "next-result": "on the next result",
  timer: "when its timer restarts",
  "next-reading": "on the next host reading",
  "next-plan": "on the next plan",
  "next-request": "on the next request",
};

export type Validation<T> = { ok: true; value: T } | { ok: false; error: string };

export interface SettingDef<T> {
  key: string;
  group: SettingGroup;
  /** Plain words, shown in the tab. */
  label: string;
  /** One sentence, shown under the label. */
  help: string;
  /** The WISSEL_* name it replaces. */
  env: string;
  default: T;
  /** From the env var's text, as today's code reads it. */
  parse(raw: string): T | undefined;
  /** A value from the page; only a value that passes is ever stored. */
  validate(v: unknown): Validation<T>;
  applies: SettingApplies;
}

/** The typed value of every setting, by key. */
export interface SettingValues {
  orchestrator: boolean;
  executeWriteTier: boolean;
  maxConcurrentTasks: number | null;
  sweepSpendCeilingUsd: number | null;
  autoChain: boolean;
  autoMerge: boolean;
  reviewGuard: boolean;
  parallelHint: boolean;
  remoteControl: boolean;
  memoryCuration: boolean;
  memoryIntervalHours: number;
  memoryInjection: boolean;
  autoArchive: boolean;
  archiveCheckIntervalHours: number;
  modelRefresh: boolean;
  modelRefreshIntervalHours: number;
  mergeHealth: boolean;
  mergeHealthIntervalHours: number;
  prWatch: boolean;
  stallAfterMinutes: number;
  hostGuard: boolean;
  hostGuardLoadPerCore: number;
  hostGuardMinMemoryPct: number;
  hostGuardMinDiskGb: number;
  hostGuardMinTempGb: number;
  channelIntervalMs: number;
  channelReadMs: number;
  ownerComments: boolean;
  planHoldMinutes: number;
  ttsUrl: string;
  ttsVoice: string;
  sttUrl: string;
  sttModel: string;
  sttLanguage: string | null;
}

export type SettingKey = keyof SettingValues;

// ---- validators -----------------------------------------------------------

const ok = <T>(value: T): Validation<T> => ({ ok: true, value });
const no = <T>(error: string): Validation<T> => ({ ok: false, error });

function boolean(v: unknown): Validation<boolean> {
  return typeof v === "boolean" ? ok(v) : no("must be true or false");
}

const isNum = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v);

/** setInterval's longest delay: 2^31 - 1 ms, about 24.8 days. */
export const MAX_TIMER_MS = 2 ** 31 - 1;

function hours(v: unknown): Validation<number> {
  if (!isNum(v) || v <= 0) return no("must be a number of hours above 0");
  if (v * 3_600_000 > MAX_TIMER_MS) return no(`must be at most ${Math.floor(MAX_TIMER_MS / 3_600_000)} hours`);
  return ok(v);
}

function atLeastZero(max?: number) {
  return (v: unknown): Validation<number> => {
    if (!isNum(v) || v < 0) return no("must be a number of 0 or more");
    if (max !== undefined && v > max) return no(`must be at most ${max}`);
    return ok(v);
  };
}

/** 0 turns the timer off; otherwise at least a minute. */
function timerMs(v: unknown): Validation<number> {
  if (!isNum(v) || !Number.isInteger(v) || v < 0) return no("must be a whole number of milliseconds");
  if (v !== 0 && v < 60_000) return no("must be 0 (off) or at least 60000 (a minute)");
  if (v > MAX_TIMER_MS) return no(`must be at most ${MAX_TIMER_MS}`);
  return ok(v);
}

/** Empty (null or "") means no limit. */
function optional(inner: (v: unknown) => Validation<number>) {
  return (v: unknown): Validation<number | null> => (v === null || v === "" ? ok(null) : inner(v));
}

function httpUrl(v: unknown): Validation<string> {
  if (typeof v !== "string" || !v.trim()) return no("must be an http(s) URL");
  let u: URL;
  try {
    u = new URL(v.trim());
  } catch {
    return no("must be an http(s) URL");
  }
  if (u.protocol !== "http:" && u.protocol !== "https:") return no("must be an http(s) URL");
  return ok(v.trim());
}

function name(v: unknown): Validation<string> {
  if (typeof v !== "string" || !v.trim()) return no("must not be empty");
  const s = v.trim();
  if (s.length > 200) return no("must be at most 200 characters");
  // biome-ignore lint/suspicious/noControlCharactersInRegex: refusing them is the point
  if (/[\u0000-\u001f\u007f]/.test(s)) return no("must not contain control characters");
  return ok(s);
}

function language(v: unknown): Validation<string | null> {
  if (v === null || v === "") return ok(null);
  if (typeof v !== "string" || !/^[a-z]{2}$/i.test(v.trim())) return no('must be a two-letter ISO 639-1 code, like "en", or empty to detect it');
  return ok(v.trim().toLowerCase());
}

// ---- today's readings ------------------------------------------------------

/** `["1", "true"].includes(raw)`: the orchestrator-style switches. */
const oneOrTrue = (raw: string) => ["1", "true"].includes(raw);
/** `raw !== "0"`: on unless exactly 0. */
const notZero = (raw: string) => raw !== "0";
/** `raw ? Number(raw) : fallback`. */
const numberOr = (fallback: number) => (raw: string) => (raw ? Number(raw) : fallback);
/** `raw ? Number(raw) : undefined`: empty is no cap. */
const numberOrUnset = (raw: string) => (raw ? Number(raw) : undefined);
/** host-guard.ts's thresholdsFromEnv: a bad value keeps the default. */
const threshold = (fallback: number) => (raw: string) => {
  const v = Number(raw);
  return Number.isFinite(v) && v >= 0 ? v : fallback;
};
/** `raw || undefined`: empty is unset. */
const textOrUnset = (raw: string) => raw || undefined;

// ---- the registry -----------------------------------------------------------

type Defs = { [K in SettingKey]: SettingDef<SettingValues[K]> & { key: K } };

const DEFS: Defs = {
  orchestrator: {
    key: "orchestrator",
    group: "running",
    label: "Orchestrator",
    help: "Routes ready cards to their agents automatically.",
    env: "WISSEL_ORCHESTRATOR",
    default: false,
    parse: oneOrTrue,
    validate: boolean,
    applies: "next-sweep",
  },
  executeWriteTier: {
    key: "executeWriteTier",
    group: "running",
    label: "Run write-tier cards",
    help: "Lets the orchestrator run cards whose agents change files, not only read-only ones.",
    env: "WISSEL_EXECUTE_WRITE_TIER",
    default: false,
    parse: oneOrTrue,
    validate: boolean,
    applies: "next-sweep",
  },
  maxConcurrentTasks: {
    key: "maxConcurrentTasks",
    group: "running",
    label: "Most cards at once",
    help: "How many cards may run at the same time; empty for no limit.",
    env: "WISSEL_MAX_CONCURRENT_TASKS",
    default: null,
    parse: numberOrUnset,
    validate: optional((v) => (isNum(v) && Number.isInteger(v) && v >= 1 ? ok(v) : no("must be a whole number of 1 or more, or empty for no limit"))),
    applies: "next-sweep",
  },
  sweepSpendCeilingUsd: {
    key: "sweepSpendCeilingUsd",
    group: "running",
    label: "Spend ceiling per sweep (USD)",
    help: "The sweep stops starting cards once this much has been spent; empty for no limit.",
    env: "WISSEL_SWEEP_SPEND_CEILING_USD",
    default: null,
    parse: numberOrUnset,
    validate: optional(atLeastZero()),
    applies: "next-sweep",
  },
  autoChain: {
    key: "autoChain",
    group: "running",
    label: "Auto-chain",
    help: "Starts a chain's next card when the one before it lands, even with the orchestrator off.",
    env: "WISSEL_AUTO_CHAIN",
    default: false,
    parse: oneOrTrue,
    validate: boolean,
    applies: "next-sweep",
  },
  autoMerge: {
    key: "autoMerge",
    group: "running",
    label: "Auto-merge",
    help: "Lets a trusted agent's approved card land without a human Merge.",
    env: "WISSEL_AUTO_MERGE",
    default: true,
    parse: (raw) => {
      const v = raw.trim().toLowerCase();
      return !(v === "0" || v === "off" || v === "false" || v === "no");
    },
    validate: boolean,
    applies: "next-verdict",
  },
  reviewGuard: {
    key: "reviewGuard",
    group: "running",
    label: "Review guard",
    help: "Checks a write-tier result actually changed something before it goes to review.",
    env: "WISSEL_REVIEW_GUARD",
    default: false,
    parse: (raw) => ["1", "true", "on", "yes"].includes(raw.trim().toLowerCase()),
    validate: boolean,
    applies: "next-result",
  },
  parallelHint: {
    key: "parallelHint",
    group: "running",
    label: "Parallel hint",
    help: "Adds a hint to agent prompts to batch independent reads and checks.",
    env: "WISSEL_PARALLEL_HINT",
    default: false,
    parse: (raw) => ["1", "true", "on"].includes(raw.trim().toLowerCase()),
    validate: boolean,
    applies: "next-run",
  },
  remoteControl: {
    key: "remoteControl",
    group: "running",
    label: "Remote control",
    help: "Makes every Claude card run a claude.ai/code session you can follow.",
    env: "WISSEL_REMOTE_CONTROL",
    default: true,
    parse: (raw) => !["0", "false"].includes(raw.toLowerCase()),
    validate: boolean,
    applies: "next-run",
  },
  memoryCuration: {
    key: "memoryCuration",
    group: "jobs",
    label: "Memory curation",
    help: "Lets Wissel learn lessons from its own session history on a timer.",
    env: "WISSEL_MEMORY_CURATION",
    default: false,
    parse: oneOrTrue,
    validate: boolean,
    applies: "timer",
  },
  memoryIntervalHours: {
    key: "memoryIntervalHours",
    group: "jobs",
    label: "Memory curation every (hours)",
    help: "How often memory curation runs.",
    env: "WISSEL_MEMORY_INTERVAL_HOURS",
    default: 24,
    parse: numberOr(24),
    validate: hours,
    applies: "timer",
  },
  memoryInjection: {
    key: "memoryInjection",
    group: "jobs",
    label: "Memory injection",
    help: "Folds curated lessons into every agent prompt.",
    env: "WISSEL_MEMORY_INJECTION",
    default: false,
    parse: oneOrTrue,
    validate: boolean,
    applies: "next-run",
  },
  autoArchive: {
    key: "autoArchive",
    group: "jobs",
    label: "Auto-archive",
    help: "Archives done cards automatically a day after they finish.",
    env: "WISSEL_AUTO_ARCHIVE",
    default: false,
    parse: oneOrTrue,
    validate: boolean,
    applies: "timer",
  },
  archiveCheckIntervalHours: {
    key: "archiveCheckIntervalHours",
    group: "jobs",
    label: "Auto-archive check every (hours)",
    help: "How often auto-archive looks for done cards.",
    env: "WISSEL_ARCHIVE_CHECK_INTERVAL_HOURS",
    default: 1,
    parse: numberOr(1),
    validate: hours,
    applies: "timer",
  },
  modelRefresh: {
    key: "modelRefresh",
    group: "jobs",
    label: "Model list refresh",
    help: "Refreshes the known model lists on a timer.",
    env: "WISSEL_MODEL_REFRESH",
    default: false,
    parse: oneOrTrue,
    validate: boolean,
    applies: "timer",
  },
  modelRefreshIntervalHours: {
    key: "modelRefreshIntervalHours",
    group: "jobs",
    label: "Model list refresh every (hours)",
    help: "How often the model lists are refreshed.",
    env: "WISSEL_MODEL_REFRESH_INTERVAL_HOURS",
    default: 24,
    parse: numberOr(24),
    validate: hours,
    applies: "timer",
  },
  mergeHealth: {
    key: "mergeHealth",
    group: "jobs",
    label: "Merge health",
    help: "Looks for repos left mid-merge and shows them on the board.",
    env: "WISSEL_MERGE_HEALTH",
    default: false,
    parse: oneOrTrue,
    validate: boolean,
    applies: "timer",
  },
  mergeHealthIntervalHours: {
    key: "mergeHealthIntervalHours",
    group: "jobs",
    label: "Merge health every (hours)",
    help: "How often merge health checks the repos.",
    env: "WISSEL_MERGE_HEALTH_INTERVAL_HOURS",
    default: 1,
    parse: numberOr(1),
    validate: hours,
    applies: "timer",
  },
  prWatch: {
    key: "prWatch",
    group: "jobs",
    label: "PR watcher",
    help: "Looks at every delivered card's pull request once a minute, until it is merged or closed.",
    env: "WISSEL_PR_WATCH",
    default: true,
    parse: notZero,
    validate: boolean,
    applies: "timer",
  },
  stallAfterMinutes: {
    key: "stallAfterMinutes",
    group: "jobs",
    label: "Stall watch (minutes)",
    help: "Tells you about a card that has waited this long in review, pending review, ready or inbox with nothing changing; 0 turns it off. The variable also takes 2h, 90m or 1d.",
    env: "WISSEL_STALL_AFTER",
    default: DEFAULT_STALL_AFTER_MINUTES,
    parse: parseStallAfter,
    validate: (v) =>
      isNum(v) && Number.isInteger(v) && v >= 0 && v <= MAX_STALL_AFTER_MINUTES ? ok(v) : no(`must be a whole number of minutes from 0 (off) to ${MAX_STALL_AFTER_MINUTES}`),
    applies: "next-sweep",
  },
  hostGuard: {
    key: "hostGuard",
    group: "jobs",
    label: "Host guard",
    help: "Holds new cards while the host is short of CPU, memory or disk.",
    env: "WISSEL_HOST_GUARD",
    default: false,
    parse: (raw) => raw === "1",
    validate: boolean,
    applies: "next-reading",
  },
  hostGuardLoadPerCore: {
    key: "hostGuardLoadPerCore",
    group: "jobs",
    label: "Host guard: load per core",
    help: "Holds new cards when the one-minute load per core reaches this.",
    env: "WISSEL_HOST_GUARD_LOAD_PER_CORE",
    default: DEFAULT_THRESHOLDS.loadPerCore,
    parse: threshold(DEFAULT_THRESHOLDS.loadPerCore),
    validate: atLeastZero(),
    applies: "next-reading",
  },
  hostGuardMinMemoryPct: {
    key: "hostGuardMinMemoryPct",
    group: "jobs",
    label: "Host guard: free memory (%)",
    help: "Holds new cards when available memory drops below this share of the total.",
    env: "WISSEL_HOST_GUARD_MIN_MEMORY_PCT",
    default: DEFAULT_THRESHOLDS.minMemoryFreePct,
    parse: threshold(DEFAULT_THRESHOLDS.minMemoryFreePct),
    validate: atLeastZero(100),
    applies: "next-reading",
  },
  hostGuardMinDiskGb: {
    key: "hostGuardMinDiskGb",
    group: "jobs",
    label: "Host guard: free disk (GB)",
    help: "Holds new cards when the worktrees' disk has less free than this.",
    env: "WISSEL_HOST_GUARD_MIN_DISK_GB",
    default: DEFAULT_THRESHOLDS.minDiskFreeGb,
    parse: threshold(DEFAULT_THRESHOLDS.minDiskFreeGb),
    validate: atLeastZero(),
    applies: "next-reading",
  },
  hostGuardMinTempGb: {
    key: "hostGuardMinTempGb",
    group: "jobs",
    label: "Host guard: free temp space (GB)",
    help: "Holds new cards when a project's temp directory has less free than this.",
    env: "WISSEL_HOST_GUARD_MIN_TEMP_GB",
    default: DEFAULT_THRESHOLDS.minTempFreeGb,
    parse: threshold(DEFAULT_THRESHOLDS.minTempFreeGb),
    validate: atLeastZero(),
    applies: "next-reading",
  },
  channelIntervalMs: {
    key: "channelIntervalMs",
    group: "coordinator",
    label: "Post to the channel every (ms)",
    help: "How often the coordinator posts its outbox to each workstream's channel; 0 turns it off.",
    env: "WISSEL_CHANNEL_INTERVAL_MS",
    default: 15 * 60_000,
    parse: (raw) => Number(raw),
    validate: timerMs,
    applies: "timer",
  },
  channelReadMs: {
    key: "channelReadMs",
    group: "coordinator",
    label: "Read the channel every (ms)",
    help: "How often the coordinator reads each workstream's channel, a scribe run each time; 0 turns it off.",
    env: "WISSEL_CHANNEL_READ_MS",
    default: 0,
    parse: (raw) => Number(raw),
    validate: timerMs,
    applies: "timer",
  },
  ownerComments: {
    key: "ownerComments",
    group: "coordinator",
    label: "Owner comments",
    help: "Once a day per workstream with a review doc, picks up the owner's comments on it.",
    env: "WISSEL_OWNER_COMMENTS",
    default: true,
    parse: notZero,
    validate: boolean,
    applies: "timer",
  },
  planHoldMinutes: {
    key: "planHoldMinutes",
    group: "coordinator",
    label: "Plan hold (minutes)",
    help: "How long a planned card waits before it starts, so you can hold it; 0 starts it at once.",
    env: "WISSEL_PLAN_HOLD_MINUTES",
    default: DEFAULT_PLAN_HOLD_MINUTES,
    parse: (text) => {
      const raw = text.trim();
      if (!raw) return DEFAULT_PLAN_HOLD_MINUTES;
      const n = Number(raw);
      return Number.isInteger(n) && n >= 0 && n <= 24 * 60 ? n : DEFAULT_PLAN_HOLD_MINUTES;
    },
    validate: (v) => (isNum(v) && Number.isInteger(v) && v >= 0 && v <= 24 * 60 ? ok(v) : no("must be a whole number of minutes from 0 to 1440")),
    applies: "next-plan",
  },
  ttsUrl: {
    key: "ttsUrl",
    group: "audio",
    label: "Text to speech URL",
    help: "Where the Kokoro text-to-speech server answers.",
    env: "WISSEL_TTS_URL",
    default: DEFAULT_TTS_URL,
    parse: textOrUnset,
    validate: httpUrl,
    applies: "next-request",
  },
  ttsVoice: {
    key: "ttsVoice",
    group: "audio",
    label: "Text to speech voice",
    help: "The Kokoro voice the pipeline audio is read in.",
    env: "WISSEL_TTS_VOICE",
    default: DEFAULT_TTS_VOICE,
    parse: textOrUnset,
    validate: name,
    applies: "next-request",
  },
  sttUrl: {
    key: "sttUrl",
    group: "audio",
    label: "Speech to text URL",
    help: "Where the speaches speech-to-text server answers.",
    env: "WISSEL_STT_URL",
    default: DEFAULT_STT_URL,
    parse: textOrUnset,
    validate: httpUrl,
    applies: "next-request",
  },
  sttModel: {
    key: "sttModel",
    group: "audio",
    label: "Speech to text model",
    help: "The Whisper model voice notes are transcribed with.",
    env: "WISSEL_STT_MODEL",
    default: DEFAULT_STT_MODEL,
    parse: textOrUnset,
    validate: name,
    applies: "next-request",
  },
  sttLanguage: {
    key: "sttLanguage",
    group: "audio",
    label: "Speech to text language",
    help: "The language voice notes are in, as a two-letter code; empty lets Whisper detect it.",
    env: "WISSEL_STT_LANGUAGE",
    default: null,
    parse: textOrUnset,
    validate: language,
    applies: "next-request",
  },
};

/** Every setting, in the order the tab shows them. */
export const SETTING_DEFS: readonly SettingDef<unknown>[] = Object.values(DEFS) as SettingDef<unknown>[];

export function settingDef<K extends SettingKey>(key: K): SettingDef<SettingValues[K]>;
export function settingDef(key: string): SettingDef<unknown> | undefined;
export function settingDef(key: string): SettingDef<unknown> | undefined {
  return Object.hasOwn(DEFS, key) ? (DEFS[key as SettingKey] as SettingDef<unknown>) : undefined;
}

export function isSettingKey(key: string): key is SettingKey {
  return Object.hasOwn(DEFS, key);
}

export const GROUP_LABELS: Record<SettingGroup, string> = {
  running: "Running work",
  jobs: "Background jobs",
  coordinator: "Coordinator",
  audio: "Audio and voice",
};

// ---- start-up only (§2.2) ---------------------------------------------------

export type StartupKind = "front-door" | "protection" | "location" | "fixed";

/** Why each kind can't move to the page. */
export const STARTUP_WHY: Record<StartupKind, string> = {
  "front-door": "Guards the front door: sign-in and binding are set at start, never from the database.",
  protection: "A protection: no board write may lift a hard limit or the sandbox.",
  location: "Where things live: read before the settings themselves can be.",
  fixed: "Set once, or by tools.",
};

export interface StartupOnlyDef {
  env: string;
  label: string;
  kind: StartupKind;
  /** Holds a credential: the tab may say whether it is set, never show it. */
  secret?: boolean;
}

export const STARTUP_ONLY: readonly StartupOnlyDef[] = [
  { env: "WISSEL_BIND", label: "Bind address", kind: "front-door" },
  { env: "WISSEL_ALLOW_OPEN_BIND", label: "Allow an open bind", kind: "front-door" },
  { env: "WISSEL_PORT", label: "Port", kind: "front-door" },
  { env: "WISSEL_AUTH", label: "Sign-in mode", kind: "front-door" },
  { env: "WISSEL_PUBLIC_URL", label: "Public URL", kind: "front-door" },
  { env: "WISSEL_WRITE_SANDBOX", label: "Write sandbox", kind: "protection" },
  { env: "WISSEL_HARD_LIMITS_PATH", label: "Hard limits file", kind: "protection" },
  { env: "WISSEL_DB_PATH", label: "Board database", kind: "location" },
  { env: "WISSEL_TELEMETRY_PATH", label: "Telemetry file", kind: "location" },
  { env: "WISSEL_HARNESSES_PATH", label: "Harnesses file", kind: "location" },
  { env: "WISSEL_MCP_SERVERS_PATH", label: "MCP servers file", kind: "location" },
  { env: "WISSEL_MEMORY_PATH", label: "Memory file", kind: "location" },
  { env: "WISSEL_MODELS_CACHE_PATH", label: "Model list cache", kind: "location" },
  { env: "WISSEL_INTEGRATIONS_PATH", label: "Integrations file", kind: "location" },
  { env: "WISSEL_AUDIO_DIR", label: "Audio directory", kind: "location" },
  { env: "WISSEL_OWNER_HANDLE", label: "Owner handle", kind: "fixed" },
  { env: "WISSEL_SUPERVISOR", label: "Supervisor", kind: "fixed" },
  { env: "WISSEL_COMMIT", label: "Commit", kind: "fixed" },
  { env: "WISSEL_CONCIERGE_SCRIPT", label: "Concierge script (e2e)", kind: "fixed" },
  { env: "WISSEL_COORDINATOR_SESSION_SCRIPT", label: "Coordinator session script (e2e)", kind: "fixed" },
  { env: "WISSEL_API_URL", label: "CLI API URL", kind: "fixed" },
  { env: "WISSEL_TOKEN", label: "CLI token", kind: "fixed", secret: true },
];
