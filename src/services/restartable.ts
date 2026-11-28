// Timers that follow Settings (docs/SDD-settings-tab.md §4.3, §7).
//
// The board's background jobs and coordinator timers (memory curation,
// auto-archive, model refresh, merge health, the PR watcher, channel post
// and read, owner comments, the host guard's readings) each run on an
// interval that a setting gives and behind a switch a setting gives.
// `restartable` starts one, and on each `changed` of either key clears it
// and arms it again with the new values: turning one off stops it, turning
// it on starts it, and a new interval takes effect, all without a restart.
import type { SettingKey, SettingValues } from "../core/instance-settings.ts";

/** Setting keys holding a number (an interval) or a boolean (a switch). */
export type NumberSettingKey = { [K in SettingKey]: SettingValues[K] extends number ? K : never }[SettingKey];
export type BooleanSettingKey = { [K in SettingKey]: SettingValues[K] extends boolean ? K : never }[SettingKey];

/** Where the values come from, and the event that says one changed. */
export interface LiveSettingsSource {
  get<K extends SettingKey>(key: K): SettingValues[K];
  /** Absent: nothing changes after start, so nothing re-arms. */
  onChanged?(fn: (key: SettingKey) => void): () => void;
}

/** One timer: started with an interval in the setting's own unit (hours
 *  or ms), returning the function that stops it. */
export interface RestartableTimer {
  start(interval: number): () => void;
}

export interface Restartable {
  /** Whether the timer is armed. */
  running(): boolean;
  /** The interval it is armed with, or undefined when it is off. */
  interval(): number | undefined;
  /** Stops the timer and stops following Settings. */
  dispose(): void;
}

/**
 * Starts `timer` at the interval `intervalKey` gives (or a fixed one),
 * when `enabledKey` (if any) is on and the interval is above 0. On a
 * change of either key it clears and re-arms the timer, so a timer never
 * keeps an old interval (§7). A timer whose start runs once at once (a
 * scheduler's first tick, `everyInterval`'s `now`) does so on each re-arm
 * too: a new interval starts a run straight away. That is intended.
 */
export function restartable(
  timer: RestartableTimer,
  intervalKey: NumberSettingKey | number,
  enabledKey: BooleanSettingKey | undefined,
  settings: LiveSettingsSource,
): Restartable {
  let stop: (() => void) | undefined;
  let armedAt: number | undefined;
  const wanted = (): number | undefined => {
    if (enabledKey !== undefined && !settings.get(enabledKey)) return undefined;
    const every = typeof intervalKey === "number" ? intervalKey : settings.get(intervalKey);
    return Number.isFinite(every) && every > 0 ? every : undefined;
  };
  const disarm = () => {
    stop?.();
    stop = undefined;
    armedAt = undefined;
  };
  const arm = () => {
    const every = wanted();
    if (every === armedAt) return;
    disarm();
    if (every === undefined) return;
    stop = timer.start(every);
    armedAt = every;
  };
  arm();
  const unsubscribe = settings.onChanged?.((key) => {
    if (key === intervalKey || key === enabledKey) arm();
  });
  return {
    running: () => stop !== undefined,
    interval: () => armedAt,
    dispose: () => {
      unsubscribe?.();
      disarm();
    },
  };
}

/** A timer calling `fn` every interval (times `unitMs`), unref'd so it
 *  never keeps the process alive; `now` also calls it once at each start. */
export function everyInterval(fn: () => void, opts: { unitMs?: number; now?: boolean } = {}): RestartableTimer {
  return {
    start(interval) {
      if (opts.now) fn();
      const handle = setInterval(fn, interval * (opts.unitMs ?? 1));
      (handle as { unref?: () => void }).unref?.();
      return () => clearInterval(handle);
    },
  };
}

export const HOUR_MS = 60 * 60 * 1000;
