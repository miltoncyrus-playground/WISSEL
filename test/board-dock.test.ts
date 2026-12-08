import { describe, expect, test } from "bun:test";
import { DOCK_STORAGE_KEY, coordinatorDot, dockSrc, projectDockSrc, projectOfHash, readDockState, workstreamOfHash, writeDockState } from "../src/api/public/board-dock.js";

// docs/SDD-coordinator.md §4.14: the coordinator window docked beside the
// board, as the app's window in embed mode.

function memory() {
  const m = new Map<string, string>();
  return { getItem: (k: string) => m.get(k) ?? null, setItem: (k: string, v: string) => void m.set(k, v), m };
}

describe("the coordinator dock", () => {
  test("it shows the app's window in embed mode", () => {
    expect(dockSrc()).toBe("/app?embed=1#/coordinator");
    expect(dockSrc("ws 1")).toBe("/app?embed=1#/coordinator/ws%201");
  });

  test("open and the last window are remembered; bad or missing storage starts closed", () => {
    const s = memory();
    expect(readDockState(s)).toEqual({ open: false });
    writeDockState(s, { open: true, workstreamId: "ws1" });
    expect(s.m.get(DOCK_STORAGE_KEY)).toBe('{"open":true,"workstreamId":"ws1"}');
    expect(readDockState(s)).toEqual({ open: true, workstreamId: "ws1" });
    s.m.set(DOCK_STORAGE_KEY, "{not json");
    expect(readDockState(s)).toEqual({ open: false });
    expect(readDockState(undefined)).toEqual({ open: false });
    const throwing = { getItem: () => { throw new Error("denied"); }, setItem: () => { throw new Error("denied"); } };
    expect(readDockState(throwing)).toEqual({ open: false });
    expect(() => writeDockState(throwing, { open: true })).not.toThrow();
  });

  test("it follows the window opened inside it", () => {
    expect(workstreamOfHash("#/coordinator/ws%201")).toBe("ws 1");
    expect(workstreamOfHash("#/coordinator")).toBeUndefined();
    expect(workstreamOfHash("#/board/abc")).toBeUndefined();
    expect(workstreamOfHash("#/coordinator/%E0%A4%A")).toBeUndefined();
  });
});

// docs/SDD-project-coordinator.md §4.1 (card P5): a project row's
// Coordinator button opens the project's pane in the dock, with the dot.
describe("a project's coordinator in the dock", () => {
  test("it shows the project's pane, and remembers it", () => {
    expect(projectDockSrc("p 1")).toBe("/app?embed=1#/project/p%201/coordinator");
    expect(projectOfHash("#/project/p%201/coordinator")).toBe("p 1");
    expect(projectOfHash("#/project/p1")).toBeUndefined();
    expect(projectOfHash("#/coordinator/ws1")).toBeUndefined();
    expect(projectOfHash("#/project/%E0%A4%A/coordinator")).toBeUndefined();
    const s = memory();
    writeDockState(s, { open: true, projectId: "p1" });
    expect(readDockState(s)).toEqual({ open: true, projectId: "p1" });
  });

  const today = "2026-12-08";
  const dot = (row?: { state: string; capDay?: string }) => coordinatorDot(row ? { workstreamId: "ws1", row } : undefined, today);

  test("● live: a live or idle session", () => {
    expect(dot({ state: "live" })).toEqual({ dot: "live", glyph: "●", word: "live" });
    expect(dot({ state: "idle" }).glyph).toBe("●");
  });

  test("◐ starting, or paused at the cap today", () => {
    expect(dot({ state: "starting" })).toEqual({ dot: "starting", glyph: "◐", word: "starting" });
    expect(dot({ state: "stopped", capDay: today })).toEqual({ dot: "paused", glyph: "◐", word: "paused at the spend cap" });
  });

  test("○ off: no coordinator yet, stopped, failed, or capped on an earlier day", () => {
    expect(coordinatorDot({}, today)).toEqual({ dot: "stopped", glyph: "○", word: "off" });
    for (const r of [undefined, { state: "stopped" }, { state: "failed" }, { state: "stopped", capDay: "2026-12-07" }]) expect(dot(r).glyph).toBe("○");
  });
});
