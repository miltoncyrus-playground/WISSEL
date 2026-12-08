import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, test } from "vitest";
import { CoordinatorButton } from "../src/components/ProjectsSection";
import { coordinatorButtonDot, type SessionRow } from "../src/coordinator";
import { parseRoute, projectCoordinatorHash, routeHash } from "../src/routes";

// docs/SDD-project-coordinator.md §4.1, §6 (card P5): every project row has
// a Coordinator button with the status dot, and #/project/<id>/coordinator
// is the project's pane.

const today = "2026-12-08";
const row = (o: Partial<SessionRow>): SessionRow => ({ workstreamId: "ws1", state: "stopped", spendTodayUsd: 0, ...o });

describe("the Coordinator button's dot", () => {
  test("● live: a live or idle session", () => {
    expect(coordinatorButtonDot({ workstreamId: "ws1", row: row({ state: "live" }) }, today)).toEqual({ dot: "live", glyph: "●", word: "live" });
    expect(coordinatorButtonDot({ workstreamId: "ws1", row: row({ state: "idle" }) }, today).glyph).toBe("●");
  });

  test("◐ starting, or paused at the cap today", () => {
    expect(coordinatorButtonDot({ workstreamId: "ws1", row: row({ state: "starting" }) }, today)).toEqual({ dot: "starting", glyph: "◐", word: "starting" });
    expect(coordinatorButtonDot({ workstreamId: "ws1", row: row({ state: "stopped", capDay: today }) }, today)).toEqual({ dot: "paused", glyph: "◐", word: "paused at the spend cap" });
  });

  test("○ off: no coordinator yet, no answer, stopped, failed, or capped on an earlier day", () => {
    for (const info of [undefined, {}, { workstreamId: "ws1", row: row({ state: "stopped" }) }, { workstreamId: "ws1", row: row({ state: "failed" }) }, { workstreamId: "ws1", row: row({ state: "stopped", capDay: "2026-12-07" }) }]) {
      expect(coordinatorButtonDot(info, today)).toEqual({ dot: "stopped", glyph: "○", word: "off" });
    }
  });

  test("the button shows the dot and links to the project's pane", () => {
    const html = renderToStaticMarkup(<CoordinatorButton project={{ id: "p 1", name: "WISSEL" }} info={{ workstreamId: "ws1", row: row({ state: "live" }) }} today={today} />);
    expect(html).toContain('href="#/project/p%201/coordinator"');
    expect(html).toContain('aria-label="Coordinator for WISSEL: live"');
    expect(html).toContain("coord-dot-live");
    expect(html).toContain(">●</span>");
    expect(html).toContain("Coordinator</a>");
    const off = renderToStaticMarkup(<CoordinatorButton project={{ id: "p1", name: "WISSEL" }} info={undefined} today={today} />);
    expect(off).toContain('aria-label="Coordinator for WISSEL: off"');
    expect(off).toContain(">○</span>");
  });
});

describe("the #/project/<id>/coordinator route", () => {
  test("it names the project's coordinator", () => {
    expect(parseRoute("#/project/p1/coordinator")).toEqual({ screen: "coordinator", projectId: "p1", known: true });
    expect(parseRoute("#/project/p%201/coordinator/").projectId).toBe("p 1");
  });

  test("anything else under #/project falls back", () => {
    for (const h of ["#/project", "#/project/p1", "#/project/p1/other", "#/project/%E0%A4%A/coordinator"]) {
      const r = parseRoute(h);
      expect(r.known).toBe(false);
      expect(r.projectId).toBeUndefined();
    }
  });

  test("routeHash and projectCoordinatorHash round-trip", () => {
    expect(projectCoordinatorHash("p 1")).toBe("#/project/p%201/coordinator");
    expect(routeHash({ screen: "coordinator", projectId: "p/1" })).toBe("#/project/p%2F1/coordinator");
    expect(parseRoute(routeHash({ screen: "coordinator", projectId: "p/1" })).projectId).toBe("p/1");
  });
});
