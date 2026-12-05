// Host guard (docs/SDD-coordinator.md §4.12, phase 1 card 6).
//
// During the pilot a card filled the temp volume and the host ground to a
// halt with work still being dispatched onto it. Before new work starts,
// the guard reads the host's load, available memory, free disk where the
// worktrees live, and free space in each project's temp directory (its
// `env.TMPDIR`, else the system's). Below a threshold it holds new cards
// (running ones carry on) and raises one owner task with the evidence:
// the largest entries in the full temp directories and the running cards
// that write there. Its check is `bun run host:check`, so Done closes the
// task only once the host has room again. The hold lifts by itself as
// soon as a reading is healthy.
//
// Off unless WISSEL_HOST_GUARD=1, like the board's other automatic checks.
import { readdirSync, readFileSync, statfsSync, lstatSync } from "node:fs";
import { availableParallelism, freemem, homedir, loadavg, tmpdir, totalmem } from "node:os";
import { join } from "node:path";
import { liveSettings, type SettingsGetter } from "../core/live-flags.ts";

export interface HostThresholds {
  /** Hold when the 1-minute load is at or above this many per core. */
  loadPerCore: number;
  /** Hold when available memory is below this share of the total. */
  minMemoryFreePct: number;
  /** Hold when the worktrees' disk has less free than this. */
  minDiskFreeGb: number;
  /** Hold when a project's temp directory has less free than this. */
  minTempFreeGb: number;
}

export const DEFAULT_THRESHOLDS: HostThresholds = { loadPerCore: 3, minMemoryFreePct: 20, minDiskFreeGb: 30, minTempFreeGb: 2 };

type Env = Record<string, string | undefined>;

/** The getter given, else the registered one when nothing is given. */
function getterFor(source: Env | SettingsGetter | undefined): SettingsGetter | undefined {
  return typeof source === "function" ? source : source === undefined ? liveSettings() : undefined;
}

/** Whether the guard is on (docs/SDD-settings-tab.md §4.3): the `hostGuard`
 *  setting from the getter given or registered (WISSEL_HOST_GUARD still
 *  wins when set at start), else WISSEL_HOST_GUARD=1 in the env given or
 *  process.env. */
export function hostGuardOn(source?: Env | SettingsGetter): boolean {
  const get = getterFor(source);
  if (get) return get("hostGuard");
  return ((source as Env | undefined) ?? process.env).WISSEL_HOST_GUARD === "1";
}

/** Thresholds from WISSEL_HOST_GUARD_* (a bad value keeps the default).
 *  Given a getter, or with none given and one registered, reads the four
 *  host guard settings instead, at each reading. An env given reads only
 *  that, for tests and `bun run host:check`. */
export function thresholdsFromEnv(source?: Env | SettingsGetter): HostThresholds {
  const get = getterFor(source);
  if (get) {
    return {
      loadPerCore: get("hostGuardLoadPerCore"),
      minMemoryFreePct: get("hostGuardMinMemoryPct"),
      minDiskFreeGb: get("hostGuardMinDiskGb"),
      minTempFreeGb: get("hostGuardMinTempGb"),
    };
  }
  const env = (source as Env | undefined) ?? process.env;
  const num = (name: string, fallback: number) => {
    const v = Number(env[name]);
    return env[name] !== undefined && Number.isFinite(v) && v >= 0 ? v : fallback;
  };
  return {
    loadPerCore: num("WISSEL_HOST_GUARD_LOAD_PER_CORE", DEFAULT_THRESHOLDS.loadPerCore),
    minMemoryFreePct: num("WISSEL_HOST_GUARD_MIN_MEMORY_PCT", DEFAULT_THRESHOLDS.minMemoryFreePct),
    minDiskFreeGb: num("WISSEL_HOST_GUARD_MIN_DISK_GB", DEFAULT_THRESHOLDS.minDiskFreeGb),
    minTempFreeGb: num("WISSEL_HOST_GUARD_MIN_TEMP_GB", DEFAULT_THRESHOLDS.minTempFreeGb),
  };
}

export interface HostReading {
  load1: number;
  cores: number;
  memoryFreePct: number;
  /** Free GB per path: the worktrees' disk first, then each temp dir. */
  disk: { path: string; freeGb: number; temp: boolean }[];
}

const GB = 1024 ** 3;

function freeGb(path: string): number | undefined {
  try {
    const s = statfsSync(path);
    return (s.bavail * s.bsize) / GB;
  } catch {
    return undefined;
  }
}

/** How memory is read, injectable so tests run the macOS path on Linux
 *  with `platform: "darwin"`. */
export interface MemoryProbes {
  platform?: NodeJS.Platform;
  /** /proc/meminfo's text; throws where there is none. */
  meminfo?: () => string;
  /** `vm_stat`'s output, or undefined when it can't run. */
  vmStat?: () => string | undefined;
  totalmem?: () => number;
  freemem?: () => number;
}

/** Bytes macOS can hand out without paging, from `vm_stat`: free,
 *  inactive and purgeable pages times the page size in its header
 *  (docs/SDD-first-users.md §3.4). Undefined when the output isn't
 *  vm_stat's. */
export function parseVmStat(text: string): number | undefined {
  const size = /page size of (\d+) bytes/.exec(text);
  if (!size) return undefined;
  const pages = (label: string): number | undefined => {
    const m = new RegExp(`^Pages ${label}:\\s+(\\d+)\\.?\\s*$`, "m").exec(text);
    return m ? Number(m[1]) : undefined;
  };
  const free = pages("free");
  if (free === undefined) return undefined;
  return (free + (pages("inactive") ?? 0) + (pages("purgeable") ?? 0)) * Number(size[1]);
}

function runVmStat(): string | undefined {
  try {
    const r = Bun.spawnSync(["vm_stat"], { stdin: "ignore", stdout: "pipe", stderr: "ignore" });
    return r.exitCode === 0 ? r.stdout.toString() : undefined;
  } catch {
    return undefined;
  }
}

/** Available memory as a share of the total: Linux's MemAvailable (it
 *  counts reclaimable cache); with no /proc/meminfo, vm_stat on macOS;
 *  else what the OS calls free. */
export function memoryFreePct(probes: MemoryProbes = {}): number {
  const total = (probes.totalmem ?? totalmem)();
  const platform = probes.platform ?? process.platform;
  try {
    const m = /MemAvailable:\s+(\d+) kB/.exec((probes.meminfo ?? (() => readFileSync("/proc/meminfo", "utf8")))());
    if (m) return (Number(m[1]) * 1024 * 100) / total;
  } catch {
    // no /proc/meminfo
  }
  if (platform === "darwin") {
    const text = (probes.vmStat ?? runVmStat)();
    const bytes = text === undefined ? undefined : parseVmStat(text);
    if (bytes !== undefined) return Math.min(100, (bytes * 100) / total);
  }
  return ((probes.freemem ?? freemem)() * 100) / total;
}

/** Reads the host now. `worktreesDisk` is where card worktrees live;
 *  `tempDirs` the temp directories cards write to. Unreadable paths are
 *  left out rather than counted as full. */
export function readHost(worktreesDisk: string, tempDirs: string[], memory: MemoryProbes = {}): HostReading {
  const disk: HostReading["disk"] = [];
  const main = freeGb(worktreesDisk);
  if (main !== undefined) disk.push({ path: worktreesDisk, freeGb: main, temp: false });
  for (const path of [...new Set(tempDirs)]) {
    const f = freeGb(path);
    if (f !== undefined) disk.push({ path, freeGb: f, temp: true });
  }
  return { load1: loadavg()[0] ?? 0, cores: availableParallelism(), memoryFreePct: memoryFreePct(memory), disk };
}

/** What is short, one line each; empty when the host has room. */
export function hostProblems(r: HostReading, t: HostThresholds): string[] {
  const out: string[] = [];
  const maxLoad = t.loadPerCore * r.cores;
  if (r.load1 >= maxLoad) out.push(`load is ${r.load1.toFixed(1)} on ${r.cores} cores (hold at ${maxLoad.toFixed(1)})`);
  if (r.memoryFreePct < t.minMemoryFreePct) out.push(`only ${r.memoryFreePct.toFixed(0)}% of memory is available (hold below ${t.minMemoryFreePct}%)`);
  for (const d of r.disk) {
    const min = d.temp ? t.minTempFreeGb : t.minDiskFreeGb;
    if (d.freeGb < min) out.push(`${d.path} has ${d.freeGb.toFixed(1)} GB free (hold below ${min} GB${d.temp ? ", a temp directory" : ""})`);
  }
  return out;
}

/** The largest entries directly under `dir`, by size on disk, walking at
 *  most `budget` files so a huge tree can't stall the sweep. */
export function largestEntries(dir: string, top = 5, budget = 20_000): { path: string; gb: number }[] {
  let left = budget;
  const size = (p: string): number => {
    if (left-- <= 0) return 0;
    try {
      const st = lstatSync(p);
      if (st.isSymbolicLink()) return 0;
      if (!st.isDirectory()) return st.blocks * 512;
      let sum = 0;
      for (const e of readdirSync(p)) sum += size(join(p, e));
      return sum;
    } catch {
      return 0;
    }
  };
  let names: string[] = [];
  try {
    names = readdirSync(dir);
  } catch {
    return [];
  }
  return names
    .map((n) => ({ path: join(dir, n), gb: size(join(dir, n)) / GB }))
    .sort((a, b) => b.gb - a.gb)
    .slice(0, top);
}

export interface GuardDeps {
  worktreesDisk?: string;
  /** Each project's temp directory, with the titles of its running cards. */
  tempDirs: () => Promise<{ path: string; runningCards: string[] }[]>;
  /** Fixed, or read at each reading (Settings, §4.3). */
  thresholds?: HostThresholds | (() => HostThresholds);
  /** The guard's switch, read at each reading and each `holding()`; off
   *  holds nothing. Unset is on. */
  enabled?: () => boolean;
  read?: (worktreesDisk: string, tempDirs: string[]) => HostReading;
  /** Raises the owner task, once per episode (none open from the guard). */
  raise: (title: string, why: string, steps: string[]) => Promise<void>;
  log?: (line: string) => void;
}

export const HOST_GUARD_TASK_TITLE = "The host is short of room for new cards";

export class HostGuard {
  private problems: string[] = [];

  constructor(private readonly deps: GuardDeps) {}

  /** Why new cards must wait, or undefined. */
  holding(): string | undefined {
    if (this.deps.enabled && !this.deps.enabled()) return undefined;
    return this.problems.length > 0 ? `the host guard is holding new cards: ${this.problems.join("; ")}` : undefined;
  }

  /** Reads the host and updates the hold. Raises the owner task when the
   *  host goes from healthy to short. Switched off, it reads nothing and
   *  forgets what it held, so turning it on again starts afresh. */
  async refresh(): Promise<string[]> {
    if (this.deps.enabled && !this.deps.enabled()) {
      this.problems = [];
      return [];
    }
    const temps = await this.deps.tempDirs();
    const disk = this.deps.worktreesDisk ?? join(homedir(), ".wissel");
    const reading = (this.deps.read ?? readHost)(disk, temps.map((t) => t.path));
    const t = (typeof this.deps.thresholds === "function" ? this.deps.thresholds() : this.deps.thresholds) ?? DEFAULT_THRESHOLDS;
    const problems = hostProblems(reading, t);
    const wasHealthy = this.problems.length === 0;
    this.problems = problems;
    const log = this.deps.log ?? console.log;
    if (problems.length > 0 && wasHealthy) {
      log(`host guard: holding new cards: ${problems.join("; ")}`);
      const short = new Set(reading.disk.filter((d) => d.temp && d.freeGb < t.minTempFreeGb).map((d) => d.path));
      const evidence = temps
        .filter((d) => short.has(d.path))
        .map((d) => {
          const big = largestEntries(d.path).map((e) => `${e.path} (${e.gb.toFixed(1)} GB)`).join(", ") || "nothing readable";
          const cards = d.runningCards.length ? ` Running cards writing there: ${d.runningCards.join(", ")}.` : "";
          return `In ${d.path} the largest entries are ${big}.${cards}`;
        });
      await this.deps.raise(
        HOST_GUARD_TASK_TITLE,
        [`Wissel stopped starting new cards because ${problems.join("; ")}. Running cards carry on.`, ...evidence].join(" "),
        ["Free space or memory, or wait for the load to drop (the evidence above names the largest temp entries)", "Press Done: Wissel checks the host again and closes this only if it has room"],
      );
    } else if (problems.length === 0 && !wasHealthy) {
      log("host guard: the host has room again; new cards may start");
    }
    return problems;
  }
}
