// Types for board-checks.js, for bun test (see its module.exports guard).
export interface CheckView {
  id: string;
  label: string;
  state: "ok" | "warning" | "missing";
  detail: string;
  fix?: string[];
  needs?: string;
}
export const CHECK_GROUPS: { state: CheckView["state"]; label: string }[];
export function ckEsc(s: unknown): string;
export function checkRowHtml(c: CheckView): string;
export function checksHtml(checks: CheckView[]): string;
export function checksSummary(checks: CheckView[]): string;
export function initChecksPage(doc: Document): void;
export function loadChecksPage(doc: Document): Promise<void>;
