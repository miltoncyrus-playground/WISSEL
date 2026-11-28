// The live source the flag helpers read (docs/SDD-settings-tab.md §4.3).
//
// reviewGuardOn, autoMergeSwitchOn and parallelHintOn are called deep in
// the result and prompt paths, far from anything that holds the instance
// settings. The board's entrypoint (src/api/server.ts's main) registers
// the settings getter here once; each helper then reads it at the moment
// it is called, so a change in Setup > Settings applies to the next
// result, verdict or run with no restart. The env var, when set at start,
// still wins: InstanceSettings read it once when it was made.
//
// Nothing registers it in tests, so a helper called with no `env` falls
// back to process.env there, as before. A helper called with an `env`
// reads only that, which keeps their env-shaped signatures for tests.
import type { SettingKey, SettingValues } from "./instance-settings.ts";

export type LiveFlagKey = "reviewGuard" | "autoMerge" | "parallelHint";

type Getter = <K extends LiveFlagKey>(key: K) => SettingValues[K];

let getter: Getter | undefined;

/** Registers the settings getter the flag helpers read. Returns a function
 *  that removes it again (for tests). */
export function setLiveFlags(get: Getter): () => void {
  getter = get;
  return () => {
    if (getter === get) getter = undefined;
  };
}

/** The flag's live value, or undefined when no getter is registered. */
export function liveFlag(key: LiveFlagKey): boolean | undefined {
  return getter?.(key);
}

// planHoldMinutes and the host guard's thresholds and switch
// (docs/SDD-settings-tab.md §4.3, build plan item 4) read any setting, not
// only a boolean flag, so they get their own registration, the same shape.

/** Reads any setting's effective value. */
export type SettingsGetter = <K extends SettingKey>(key: K) => SettingValues[K];

let settingsGetter: SettingsGetter | undefined;

/** Registers the settings getter planHoldMinutes and the host guard read.
 *  Returns a function that removes it again (for tests). */
export function setLiveSettings(get: SettingsGetter): () => void {
  settingsGetter = get;
  return () => {
    if (settingsGetter === get) settingsGetter = undefined;
  };
}

/** The registered settings getter, or undefined (tests, scripts). */
export function liveSettings(): SettingsGetter | undefined {
  return settingsGetter;
}
