import { describe, expect, test } from "bun:test";
import { requestGuard } from "../src/api/request-guard.ts";

const guard = requestGuard({ machine: "mybox", publicUrl: "https://board.example.com", bindHostname: "127.0.0.1" });

function status(method: string, path: string, headers: Record<string, string> = {}): number {
  return guard(new Request(`http://127.0.0.1:8787${path}`, { method, headers: { host: "localhost:8787", ...headers } }))?.status ?? 200;
}

const body = { "content-length": "2" };

describe("requestGuard: Host", () => {
  test("the board's own names and IP literals pass", () => {
    for (const host of ["localhost:8787", "127.0.0.1:8787", "[::1]:8787", "192.168.1.20:8787", "mybox:8787", "MyBox.local:8787", "board.example.com", "app.localhost:8787"]) {
      expect([host, status("GET", "/tasks", { host })]).toEqual([host, 200]);
    }
  });

  test("any other name is refused, reads included", () => {
    for (const host of ["evil.example:8787", "localhost.evil.example", "127.0.0.1.evil.example", "evil.example@localhost", ""]) {
      expect([host, status("GET", "/tasks", { host })]).toEqual([host, 403]);
    }
  });
});

describe("requestGuard: Origin", () => {
  test("a write from the board's own page passes", () => {
    expect(status("POST", "/tasks/a/run", { origin: "http://localhost:8787" })).toBe(200);
    // Behind a proxy that rewrites Host.
    expect(status("POST", "/tasks/a/run", { origin: "https://board.example.com" })).toBe(200);
  });

  test("a write from another origin is refused, even with no body", () => {
    for (const origin of ["https://evil.example", "http://localhost:3000", "null", ""]) {
      for (const method of ["POST", "PUT", "PATCH", "DELETE"]) {
        expect([origin, method, status(method, "/tasks/a", { origin })]).toEqual([origin, method, 403]);
      }
    }
  });

  test("a write with no Origin passes (CLI, hooks, agents)", () => {
    expect(status("POST", "/tasks/a/run")).toBe(200);
  });
});

describe("requestGuard: Content-Type", () => {
  test("a body must be JSON", () => {
    expect(status("POST", "/tasks", { ...body, "content-type": "application/json; charset=utf-8" })).toBe(200);
    for (const type of ["text/plain", "application/x-www-form-urlencoded", "multipart/form-data; boundary=x", "application/jsonx", ""]) {
      expect([type, status("POST", "/tasks", { ...body, "content-type": type })]).toEqual([type, 415]);
    }
    expect(status("POST", "/tasks", { "transfer-encoding": "chunked" })).toBe(415);
  });

  test("no body needs no type", () => {
    expect(status("POST", "/tasks/a/run", { "content-length": "0" })).toBe(200);
  });

  test("/voice takes multipart and the sign-in form is form-encoded", () => {
    expect(status("POST", "/voice", { ...body, "content-type": "multipart/form-data; boundary=x" })).toBe(200);
    expect(status("POST", "/auth/login", { ...body, "content-type": "application/x-www-form-urlencoded" })).toBe(200);
  });
});
