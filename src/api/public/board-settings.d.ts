// Types for board-settings.js, for bun test (see its module.exports guard).
export const SETTING_GROUPS: { id: string; label: string }[];
export function stEsc(s: unknown): string;
export function shortDate(iso: string | undefined): string;
export function valueText(v: unknown): string;
export interface SettingRowView {
  key: string;
  group: string;
  label: string;
  help: string;
  env: string;
  control: "switch" | "number" | "text";
  value: unknown;
  default: unknown;
  source: "env" | "settings" | "default";
  readOnly: boolean;
  updatedAt?: string;
  updatedBy?: string;
}
export interface StartupOnlyView {
  env: string;
  label: string;
  why: string;
  set: boolean;
  value?: string;
  secret?: boolean;
}
export function sourceText(s: SettingRowView, handleOf?: (id: string | undefined) => string | undefined): string;
export function sourceChipHtml(s: SettingRowView, handleOf?: (id: string | undefined) => string | undefined): string;
export function controlHtml(s: SettingRowView): string;
export function settingRowHtml(s: SettingRowView, handleOf?: (id: string | undefined) => string | undefined): string;
export function settingsPanelsHtml(settings: SettingRowView[], handleOf?: (id: string | undefined) => string | undefined): string;
export function confirmBoxHtml(key: string, message: string): string;
export function startupPanelHtml(list: StartupOnlyView[]): string;
export function controlValue(control: string, el: { checked?: boolean; value?: string }): unknown;
export type SettingsFlowOutcome =
  | { state: "confirm"; message: string }
  | { state: "done"; setting: SettingRowView }
  | { state: "error"; error: string };
export interface SettingsFlow {
  pending(): { key: string; method: "POST" | "DELETE"; value?: unknown } | null;
  propose(key: string, value: unknown): Promise<SettingsFlowOutcome>;
  proposeReset(key: string): Promise<SettingsFlowOutcome>;
  confirm(): Promise<SettingsFlowOutcome>;
  cancel(): void;
}
export function createSettingsFlow(api: (method: string, path: string, body: Record<string, unknown>) => Promise<{ status: number; data: unknown }>): SettingsFlow;
export function initSettingsPage(doc: Document): void;
export function loadSettingsPage(doc: Document): Promise<void>;
