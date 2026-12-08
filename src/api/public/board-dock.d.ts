// Types for board-dock.js, for bun test (see its module.exports guard).
export const DOCK_STORAGE_KEY: string;
export interface DockState {
  open: boolean;
  workstreamId?: string;
  projectId?: string;
}
export function dockSrc(workstreamId?: string): string;
export function projectDockSrc(projectId: string): string;
export function readDockState(storage: Pick<Storage, "getItem"> | undefined): DockState;
export function writeDockState(storage: Pick<Storage, "setItem"> | undefined, state: DockState): void;
export function workstreamOfHash(hash: string | undefined): string | undefined;
export function projectOfHash(hash: string | undefined): string | undefined;
export type CoordinatorDot = "live" | "starting" | "paused" | "stopped";
export function coordinatorDot(info: { workstreamId?: string; row?: { state?: string; capDay?: string } } | undefined, today: string): { dot: CoordinatorDot; glyph: string; word: string };
export function initCoordinatorDock(doc: Document, win: Window): void;
