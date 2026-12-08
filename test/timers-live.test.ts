import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { EventEmitter } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createApp } from "../src/api/server.ts";
import type { SettingKey, SettingValues } from "../src/core/instance-settings.ts";
import { setLiveSettings } from "../src/core/live-flags.ts";
import { Registry } from "../src/core/registry.ts";
import type { CommandRunner } from "../src/executors/claude-cli.ts";
import { SqliteBoard } from "../src/services/board.ts";
import { HostGuard, hostGuardOn, thresholdsFromEnv, DEFAULT_THRESHOLDS, type HostReading } from "../src/services/host-guard.ts";
import { InstanceSettings } from "../src/services/instance-settings.ts";
import { planHoldMinutes, planStartsAt } from "../src/services/plan-hold.ts";
import { everyInterval, restartable, type LiveSettingsSource, type RestartableTimer } from "../src/services/restartable.ts";
import { TelemetryLog } from "../src/services/telemetry.ts";
import { TICK_MS as COORDINATOR_TICK_MS } from "../src/services/coordinator-session.ts";

// docs/SDD-settings-tab.md §4.3 and §7, build plan item 4: every background
// job and coordinator timer is restartable. Changing its interval re-arms
// it, turning it off stops it and turning it on starts it, with no
// restart. planHoldMinutes, the host guard and memory injection read the
// setting when they need it.

const H = 60 * 60 * 1000;

// ---- fake timers -------------------------------------------------------------

interface FakeInterval {
  ms: number;
  fn: () => void;
  cleared: boolean;
  unref(): void;
}

let created: FakeInterval[] = [];
const realSetInterval = globalThis.setInterval;
const realClearInterval = globalThis.clearInterval;

function installFakeIntervals() {
  created = [];
  globalThis.setInterval = ((fn: () => void, ms: number) => {
    const h: FakeInterval = { ms, fn, cleared: false, unref() {} };
    created.push(h);
    return h;
  }) as unknown as typeof setInterval;
  globalThis.clearInterval = ((h: unknown) => {
    if (h && typeof h === "object" && "cleared" in h) (h as FakeInterval).cleared = true;
    else realClearInterval(h as Parameters<typeof clearInterval>[0]);
  }) as typeof clearInterval;
}

function restoreIntervals() {
  globalThis.setInterval = realSetInterval;
  globalThis.clearInterval = realClearInterval;
}

/** Runs `action` and reports the intervals it armed and cleared, by ms. */
function diff(action: () => void): { armed: number[]; cleared: number[] } {
  const before = new Set(created);
  const liveBefore = created.filter((t) => !t.cleared);
  action();
  return {
    armed: created.filter((t) => !before.has(t) && !t.cleared).map((t) => t.ms).sort((a, b) => a - b),
    cleared: liveBefore.filter((t) => t.cleared).map((t) => t.ms).sort((a, b) => a - b),
  };
}

const live = (ms: number) => created.filter((t) => !t.cleared && t.ms === ms).length;

// ---- restartable --------------------------------------------------------------

function fakeSource(values: Partial<SettingValues>): LiveSettingsSource & { change<K extends SettingKey>(k: K, v: SettingValues[K]): void } {
  const events = new EventEmitter();
  return {
    get: <K extends SettingKey>(k: K) => values[k] as SettingValues[K],
    onChanged: (fn) => {
      events.on("changed", fn);
      return () => events.off("changed", fn);
    },
    change(k, v) {
      values[k] = v;
      events.emit("changed", k);
    },
  };
}

function recordingTimer(): RestartableTimer & { starts: number[]; stops: number } {
  const t = {
    starts: [] as number[],
    stops: 0,
    start(interval: number) {
      t.starts.push(interval);
      return () => {
        t.stops++;
      };
    },
  };
  return t;
}

describe("restartable", () => {
  test("arms at the interval when on, re-arms on a new interval, stops when off, starts again when on", () => {
    const src = fakeSource({ autoArchive: true, archiveCheckIntervalHours: 1 });
    const timer = recordingTimer();
    const r = restartable(timer, "archiveCheckIntervalHours", "autoArchive", src);
    expect(timer.starts).toEqual([1]);
    expect(r.running()).toBe(true);

    src.change("archiveCheckIntervalHours", 3);
    expect(timer.starts).toEqual([1, 3]);
    expect(timer.stops).toBe(1);
    expect(r.interval()).toBe(3);

    src.change("autoArchive", false);
    expect(timer.stops).toBe(2);
    expect(r.running()).toBe(false);
    expect(r.interval()).toBeUndefined();

    src.change("autoArchive", true);
    expect(timer.starts).toEqual([1, 3, 3]);
    expect(r.running()).toBe(true);
  });

  test("starts nothing while off; an interval of 0 is off; other keys and an unchanged value leave it alone", () => {
    const src = fakeSource({ autoArchive: false, archiveCheckIntervalHours: 1, channelReadMs: 0, autoChain: true });
    const off = recordingTimer();
    restartable(off, "archiveCheckIntervalHours", "autoArchive", src);
    expect(off.starts).toEqual([]);
    src.change("archiveCheckIntervalHours", 2);
    expect(off.starts).toEqual([]);

    const read = recordingTimer();
    restartable(read, "channelReadMs", undefined, src);
    expect(read.starts).toEqual([]);
    src.change("channelReadMs", 60_000);
    expect(read.starts).toEqual([60_000]);
    src.change("autoChain", false);
    src.change("channelReadMs", 60_000);
    expect(read.starts).toEqual([60_000]);
    expect(read.stops).toBe(0);
    src.change("channelReadMs", 0);
    expect(read.stops).toBe(1);
  });

  test("a fixed interval follows only its switch; dispose stops it and stops following", () => {
    const src = fakeSource({ prWatch: true });
    const timer = recordingTimer();
    const r = restartable(timer, 60_000, "prWatch", src);
    expect(timer.starts).toEqual([60_000]);
    r.dispose();
    expect(timer.stops).toBe(1);
    src.change("prWatch", false);
    src.change("prWatch", true);
    expect(timer.starts).toEqual([60_000]);
  });

  test("everyInterval arms a real interval of interval x unit, calls once at start with `now`, and its stop clears it", () => {
    installFakeIntervals();
    try {
      let calls = 0;
      const stop = everyInterval(() => calls++, { unitMs: H, now: true }).start(2);
      expect(calls).toBe(1);
      expect(live(2 * H)).toBe(1);
      created[0]!.fn();
      expect(calls).toBe(2);
      stop();
      expect(live(2 * H)).toBe(0);
    } finally {
      restoreIntervals();
    }
  });
});

// ---- every timer in createApp -------------------------------------------------

const quietRunner: CommandRunner = async () => ({ exitCode: 1, stdout: "", stderr: "" }) as Awaited<ReturnType<CommandRunner>>;

describe("createApp's timers follow Settings live (fake timers)", () => {
  let dir: string;
  let settings: InstanceSettings;
  let fetch: (req: Request) => Promise<Response>;

  beforeEach(async () => {
    dir = mkdtempSync(join(tmpdir(), "wissel-timers-"));
    installFakeIntervals();
    const board = new SqliteBoard();
    settings = new InstanceSettings(board.db, {});
    fetch = createApp(board, await Registry.load(), new TelemetryLog(join(dir, "telemetry.jsonl")), {
      instanceSettings: settings,
      manualExecutors: [],
      memoryPath: join(dir, "lessons.md"),
      modelsCachePath: join(dir, "models-cache.json"),
      commandRunner: quietRunner,
      prWatchRunner: quietRunner,
      channelRunner: quietRunner,
      taskOutputDir: join(dir, "task-output"),
    });
  });

  afterEach(() => {
    restoreIntervals();
    rmSync(dir, { recursive: true, force: true });
  });

  const set = <K extends SettingKey>(k: K, v: SettingValues[K]) => diff(() => expect(settings.set(k, v, "u-owner").ok).toBe(true));

  test("memory curation: on arms it at its hours, a new interval re-arms it, off stops it", () => {
    expect(set("memoryCuration", true)).toEqual({ armed: [24 * H], cleared: [] });
    expect(set("memoryIntervalHours", 2)).toEqual({ armed: [2 * H], cleared: [24 * H] });
    expect(set("memoryCuration", false)).toEqual({ armed: [], cleared: [2 * H] });
  });

  test("auto-archive: on, re-armed, off", () => {
    expect(set("autoArchive", true)).toEqual({ armed: [1 * H], cleared: [] });
    expect(set("archiveCheckIntervalHours", 3)).toEqual({ armed: [3 * H], cleared: [1 * H] });
    expect(set("autoArchive", false)).toEqual({ armed: [], cleared: [3 * H] });
  });

  test("model refresh: on, re-armed, off", () => {
    expect(set("modelRefresh", true)).toEqual({ armed: [24 * H], cleared: [] });
    expect(set("modelRefreshIntervalHours", 6)).toEqual({ armed: [6 * H], cleared: [24 * H] });
    expect(set("modelRefresh", false)).toEqual({ armed: [], cleared: [6 * H] });
  });

  test("merge health: on, re-armed, off; GET /merge-health is [] once it is off", async () => {
    expect(set("mergeHealth", true)).toEqual({ armed: [1 * H], cleared: [] });
    expect(set("mergeHealthIntervalHours", 2)).toEqual({ armed: [2 * H], cleared: [1 * H] });
    expect(set("mergeHealth", false)).toEqual({ armed: [], cleared: [2 * H] });
    expect(await (await fetch(new Request("http://x/merge-health"))).json()).toEqual([]);
  });

  test("the PR watcher: on by default, off stops it, on starts it again", () => {
    expect(live(60_000)).toBeGreaterThanOrEqual(1);
    const before = live(60_000);
    expect(set("prWatch", false).cleared).toEqual([60_000]);
    expect(live(60_000)).toBe(before - 1);
    expect(set("prWatch", true)).toEqual({ armed: [60_000], cleared: [] });
  });

  test("owner comments: hourly by default, off stops it, on starts it again", () => {
    expect(live(H)).toBe(1);
    expect(set("ownerComments", false)).toEqual({ armed: [], cleared: [H] });
    expect(set("ownerComments", true)).toEqual({ armed: [H], cleared: [] });
  });

  test("channel post: every 15 minutes by default, a new interval re-arms it, 0 stops it", () => {
    expect(live(15 * 60_000)).toBe(1);
    expect(set("channelIntervalMs", 120_000)).toEqual({ armed: [120_000], cleared: [15 * 60_000] });
    expect(set("channelIntervalMs", 0)).toEqual({ armed: [], cleared: [120_000] });
    expect(set("channelIntervalMs", 300_000)).toEqual({ armed: [300_000], cleared: [] });
  });

  test("channel read: off by default, an interval starts it, a new one re-arms it, 0 stops it", () => {
    expect(set("channelReadMs", 180_000)).toEqual({ armed: [180_000], cleared: [] });
    expect(set("channelReadMs", 240_000)).toEqual({ armed: [240_000], cleared: [180_000] });
    expect(set("channelReadMs", 0)).toEqual({ armed: [], cleared: [240_000] });
  });

  test("the host guard: off by default, on reads the host every 30 s, off stops it", async () => {
    const state = async () => (await (await fetch(new Request("http://x/admin/host-guard"))).json()) as { enabled: boolean };
    expect(live(30_000)).toBe(0);
    expect((await state()).enabled).toBe(false);
    expect(set("hostGuard", true)).toEqual({ armed: [30_000], cleared: [] });
    expect((await state()).enabled).toBe(true);
    expect(set("hostGuard", false)).toEqual({ armed: [], cleared: [30_000] });
    expect((await state()).enabled).toBe(false);
  });

  test("memory injection is read on each request: GET /memory's `injected` follows the setting", async () => {
    const injected = async () => ((await (await fetch(new Request("http://x/memory"))).json()) as { injected: boolean }).injected;
    expect(await injected()).toBe(false);
    settings.set("memoryInjection", true, "u-owner");
    expect(await injected()).toBe(true);
    settings.reset("memoryInjection");
    expect(await injected()).toBe(false);
  });
});

describe("createApp's fixed options and start-up env still win", () => {
  afterEach(restoreIntervals);

  test("WISSEL_PR_WATCH=0 at start keeps the PR watcher off and refuses the change", async () => {
    installFakeIntervals();
    const board = new SqliteBoard();
    const settings = new InstanceSettings(board.db, { WISSEL_PR_WATCH: "0" });
    createApp(board, await Registry.load(), undefined, { instanceSettings: settings });
    expect(live(60_000)).toBe(0);
    expect(settings.set("prWatch", true, "u-owner").ok).toBe(false);
    expect(live(60_000)).toBe(0);
  });

  test("an option fixes a timer: autoArchiveEnabled: false keeps it off whatever the setting says", async () => {
    installFakeIntervals();
    const board = new SqliteBoard();
    const settings = new InstanceSettings(board.db, {});
    createApp(board, await Registry.load(), undefined, { instanceSettings: settings, autoArchiveEnabled: false, prWatch: false });
    expect(diff(() => settings.set("autoArchive", true, "u-owner")).armed).toEqual([]);
    expect(diff(() => settings.set("prWatch", true, "u-owner")).armed).toEqual([]);
  });

  test("prWatch stored off before start leaves the channel post and the executor's flush running", async () => {
    installFakeIntervals();
    const board = new SqliteBoard();
    const settings = new InstanceSettings(board.db, {});
    expect(settings.set("prWatch", false, "u-owner").ok).toBe(true);
    createApp(board, await Registry.load(), undefined, { instanceSettings: settings, backgroundTimers: true });
    // The PR watcher is off; the executor's flush, the digests and the
    // coordinator session's clock (its UTC rollover, 04:00 fresh start and
    // keep-alive) arm, 60 s each.
    expect(COORDINATOR_TICK_MS).toBe(60_000);
    expect(live(60_000)).toBe(3);
    expect(live(15 * 60_000)).toBe(1);
    expect(diff(() => settings.set("channelIntervalMs", 120_000, "u-owner"))).toEqual({ armed: [120_000], cleared: [15 * 60_000] });
    expect(diff(() => settings.set("prWatch", true, "u-owner"))).toEqual({ armed: [60_000], cleared: [] });
  });

  test("without backgroundTimers the executor's flush and the digests stay off", async () => {
    installFakeIntervals();
    const board = new SqliteBoard();
    const settings = new InstanceSettings(board.db, {});
    createApp(board, await Registry.load(), undefined, { instanceSettings: settings, prWatch: false });
    expect(live(60_000)).toBe(0);
    expect(live(15 * 60_000)).toBe(1);
    expect(live(COORDINATOR_TICK_MS)).toBe(0);
  });

  test("with no store, the jobs stay off unless an option turns them on", async () => {
    installFakeIntervals();
    createApp(new SqliteBoard(), await Registry.load(), undefined, { autoArchiveEnabled: true, archiveCheckIntervalHours: 5 });
    expect(live(5 * H)).toBe(1);
    expect(live(60_000)).toBe(0);
  });
});

// ---- the getters ----------------------------------------------------------------

describe("planHoldMinutes reads the setting at each plan", () => {
  let clear: (() => void) | undefined;
  afterEach(() => clear?.());

  test("given a getter, the next plan uses the changed value", () => {
    const s = new InstanceSettings(new SqliteBoard().db, {});
    const now = new Date("2026-11-28T10:00:00Z");
    const get = <K extends SettingKey>(k: K) => s.get(k);
    expect(planStartsAt(now, planHoldMinutes(get))).toBe("2026-11-28T10:10:00.000Z");
    s.set("planHoldMinutes", 30, "u-owner");
    expect(planStartsAt(now, planHoldMinutes(get))).toBe("2026-11-28T10:30:00.000Z");
    s.set("planHoldMinutes", 0, "u-owner");
    expect(planStartsAt(now, planHoldMinutes(get))).toBeUndefined();
  });

  test("with nothing given it reads the registered getter; an env given reads only that", () => {
    const s = new InstanceSettings(new SqliteBoard().db, {});
    clear = setLiveSettings((k) => s.get(k));
    s.set("planHoldMinutes", 45, "u-owner");
    expect(planHoldMinutes()).toBe(45);
    expect(planHoldMinutes({ WISSEL_PLAN_HOLD_MINUTES: "5" })).toBe(5);
    expect(planHoldMinutes({})).toBe(10);
  });

  test("WISSEL_PLAN_HOLD_MINUTES set at start still wins", () => {
    const s = new InstanceSettings(new SqliteBoard().db, { WISSEL_PLAN_HOLD_MINUTES: "3" });
    expect(s.set("planHoldMinutes", 30, "u-owner").ok).toBe(false);
    expect(planHoldMinutes(<K extends SettingKey>(k: K) => s.get(k))).toBe(3);
  });
});

describe("the host guard reads its switch and thresholds at each reading", () => {
  let clear: (() => void) | undefined;
  afterEach(() => clear?.());

  const short: HostReading = { load1: 1, cores: 4, memoryFreePct: 50, disk: [{ path: "/home", freeGb: 25, temp: false }] };

  test("thresholdsFromEnv and hostGuardOn: a getter, else the registered one, else the env given", () => {
    const s = new InstanceSettings(new SqliteBoard().db, {});
    const get = <K extends SettingKey>(k: K) => s.get(k);
    s.set("hostGuardMinDiskGb", 10, "u-owner");
    s.set("hostGuard", true, "u-owner");
    expect(thresholdsFromEnv(get)).toEqual({ ...DEFAULT_THRESHOLDS, minDiskFreeGb: 10 });
    expect(hostGuardOn(get)).toBe(true);
    expect(hostGuardOn({ WISSEL_HOST_GUARD: "0" })).toBe(false);
    expect(hostGuardOn({ WISSEL_HOST_GUARD: "1" })).toBe(true);
    clear = setLiveSettings(get);
    expect(thresholdsFromEnv().minDiskFreeGb).toBe(10);
    expect(hostGuardOn()).toBe(true);
    expect(thresholdsFromEnv({ WISSEL_HOST_GUARD_MIN_DISK_GB: "40" }).minDiskFreeGb).toBe(40);
  });

  test("a threshold changed between readings applies to the next one; switched off it holds nothing", async () => {
    const s = new InstanceSettings(new SqliteBoard().db, {});
    const get = <K extends SettingKey>(k: K) => s.get(k);
    s.set("hostGuard", true, "u-owner");
    const raised: string[] = [];
    const guard = new HostGuard({
      enabled: () => hostGuardOn(get),
      thresholds: () => thresholdsFromEnv(get),
      tempDirs: async () => [],
      read: () => short,
      raise: async (title) => void raised.push(title),
      log: () => {},
    });
    expect(await guard.refresh()).toHaveLength(1); // 25 GB < 30 GB default
    expect(guard.holding()).toContain("25.0 GB free");
    s.set("hostGuardMinDiskGb", 20, "u-owner");
    expect(await guard.refresh()).toEqual([]);
    expect(guard.holding()).toBeUndefined();
    s.set("hostGuardMinDiskGb", 30, "u-owner");
    await guard.refresh();
    expect(guard.holding()).toBeDefined();
    s.set("hostGuard", false, "u-owner");
    expect(guard.holding()).toBeUndefined();
    expect(await guard.refresh()).toEqual([]);
    s.set("hostGuard", true, "u-owner");
    expect(guard.holding()).toBeUndefined();
  });
});
