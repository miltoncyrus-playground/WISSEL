// Instance settings store (docs/SDD-settings-tab.md §3, §4.2, §4.3).
//
// Wraps the `instance_settings` table and the registry
// (src/core/instance-settings.ts). The effective value of a setting is, in
// order: its env var if set at start (read-only), the stored value, the
// default. The environment is read once, when the store is made, so a
// running board never changes because its environment did. Only a known
// key with a value that passes the registry's validator is ever stored.
import type { Database } from "bun:sqlite";
import { EventEmitter } from "node:events";
import { type SettingGroup, type SettingKey, type SettingValues, isSettingKey, SETTING_DEFS, settingDef } from "../core/instance-settings.ts";

export interface InstanceSettingRow {
  key: string;
  /** JSON of the typed value. */
  value: string;
  /** ISO UTC. */
  updatedAt: string;
  /** Principal id. */
  updatedBy: string;
}

export type SettingSource = "env" | "settings" | "default";

export interface SettingView {
  key: string;
  group: SettingGroup;
  label: string;
  help: string;
  env: string;
  applies: string;
  /** The control the tab draws for it. */
  control: SettingControl;
  value: unknown;
  default: unknown;
  source: SettingSource;
  /** True when the env var holds it: the page can't change it. */
  readOnly: boolean;
  /** The env var's text at start, when it holds the setting. */
  envText?: string;
  /** Who stored the value, and when, when it comes from the table. */
  updatedAt?: string;
  updatedBy?: string;
}

export type SettingControl = "switch" | "number" | "text";

/** A switch for a boolean, a number box for a number (or an empty-able
 *  number, which its validator takes 1 for), text for the rest. */
export function settingControl(def: { default: unknown; validate(v: unknown): { ok: boolean } }): SettingControl {
  if (typeof def.default === "boolean") return "switch";
  if (typeof def.default === "number" || (def.default === null && def.validate(1).ok)) return "number";
  return "text";
}

export type SetOutcome<T = unknown> = { ok: true; value: T; changed: boolean } | { ok: false; status: 400 | 404 | 409; error: string };

/** The refusal for a setting its env var holds. */
export function envLockedError(env: string): string {
  return `set by ${env} at start`;
}

export class InstanceSettings {
  private readonly events = new EventEmitter();
  /** The env vars' parsed values, read once. */
  private readonly fromEnv = new Map<string, { value: unknown; text: string }>();

  constructor(
    private db: Database,
    env: Record<string, string | undefined> = process.env,
  ) {
    // One listener per live timer and flag reader (§4.3), more than
    // EventEmitter's default of ten before it warns.
    this.events.setMaxListeners(0);
    this.db.run(`
      CREATE TABLE IF NOT EXISTS instance_settings (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL,
        updatedAt TEXT NOT NULL,
        updatedBy TEXT NOT NULL
      );
    `);
    for (const def of SETTING_DEFS) {
      const text = env[def.env];
      if (text === undefined) continue;
      const value = def.parse(text);
      if (value !== undefined) this.fromEnv.set(def.key, { value, text });
    }
  }

  /** The effective value of a setting. */
  get<K extends SettingKey>(key: K): SettingValues[K] {
    return this.resolve(key).value as SettingValues[K];
  }

  /** Where a setting's effective value comes from. */
  source(key: SettingKey): SettingSource {
    return this.resolve(key).source;
  }

  /** Every setting with its value, source, default and group, in registry order. */
  describe(): SettingView[] {
    return SETTING_DEFS.map((def) => {
      const r = this.resolve(def.key as SettingKey);
      const env = this.fromEnv.get(def.key);
      return {
        key: def.key,
        group: def.group,
        label: def.label,
        help: def.help,
        env: def.env,
        applies: def.applies,
        control: settingControl(def),
        value: r.value,
        default: def.default,
        source: r.source,
        readOnly: r.source === "env",
        ...(env ? { envText: env.text } : {}),
        ...(r.row ? { updatedAt: r.row.updatedAt, updatedBy: r.row.updatedBy } : {}),
      };
    });
  }

  /** Validates and stores a value. Refuses an unknown key, an env-locked
   *  key and a value the validator refuses; none of them is stored. */
  set(key: string, value: unknown, by: string, now = new Date()): SetOutcome {
    const def = settingDef(key);
    if (!def || !isSettingKey(key)) return { ok: false, status: 404, error: `no setting called ${key}` };
    if (this.fromEnv.has(key)) return { ok: false, status: 409, error: envLockedError(def.env) };
    const checked = def.validate(value);
    if (!checked.ok) return { ok: false, status: 400, error: `${def.label}: ${checked.error}` };
    const before = this.get(key);
    this.db.run(
      "INSERT INTO instance_settings (key, value, updatedAt, updatedBy) VALUES (?, ?, ?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value, updatedAt = excluded.updatedAt, updatedBy = excluded.updatedBy",
      [key, JSON.stringify(checked.value), now.toISOString(), by],
    );
    const changed = !Object.is(before, checked.value);
    if (changed) this.events.emit("changed", key);
    return { ok: true, value: checked.value, changed };
  }

  /** Drops the stored value, back to the default. Refuses an unknown or
   *  env-locked key the way `set` does. */
  reset(key: string): SetOutcome {
    const def = settingDef(key);
    if (!def || !isSettingKey(key)) return { ok: false, status: 404, error: `no setting called ${key}` };
    if (this.fromEnv.has(key)) return { ok: false, status: 409, error: envLockedError(def.env) };
    const before = this.get(key);
    this.db.run("DELETE FROM instance_settings WHERE key = ?", [key]);
    const value = this.get(key);
    const changed = !Object.is(before, value);
    if (changed) this.events.emit("changed", key);
    return { ok: true, value, changed };
  }

  /** Called with the key each time a setting's effective value changes.
   *  Returns a function that stops listening. */
  onChanged(fn: (key: SettingKey) => void): () => void {
    this.events.on("changed", fn);
    return () => this.events.off("changed", fn);
  }

  private resolve(key: SettingKey): { value: unknown; source: SettingSource; row?: InstanceSettingRow } {
    const env = this.fromEnv.get(key);
    if (env) return { value: env.value, source: "env" };
    const def = settingDef(key);
    const row = this.db.query("SELECT key, value, updatedAt, updatedBy FROM instance_settings WHERE key = ?").get(key) as InstanceSettingRow | null;
    if (row) {
      // A row the validator no longer accepts (hand-edited, or a rule
      // tightened since) is ignored rather than trusted.
      let parsed: unknown;
      try {
        parsed = JSON.parse(row.value);
      } catch {
        parsed = undefined;
      }
      const checked = parsed === undefined ? undefined : def.validate(parsed);
      if (checked?.ok) return { value: checked.value, source: "settings", row };
    }
    return { value: def.default, source: "default" };
  }
}
