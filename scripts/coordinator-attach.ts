#!/usr/bin/env bun
/**
 * Attaches this terminal to a workstream's coordinator session on the tmux
 * host (docs/SDD-coordinator-tmux.md §4.5):
 *
 *   bun run coordinator:attach "Checkout flow"   # by name (any case)
 *   bun run coordinator:attach 3f2a9c1e           # by id, or its first characters
 *
 * It looks the workstream up on the board (read-only, WISSEL_DB_PATH as for
 * the server, default ~/.wissel/board.sqlite) and runs
 * `tmux -L wissel attach -t wissel-coord-<ws8>`, the line the coordinator
 * window shows. Detach with the tmux prefix and d; the session keeps
 * running. Exits with tmux's code, or 2 on bad usage or no such workstream.
 */
import { Database } from "bun:sqlite";
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { TMUX_SOCKET, tmuxSessionName } from "../src/services/coordinator-tmux.ts";

export interface WorkstreamRef {
  id: string;
  name: string;
  /** Workstream.coordinator.host. */
  host?: string;
  /** The session row's host and tmux session, once one started. */
  rowHost?: string;
  tmuxSession?: string;
}

/** The workstreams and their session rows, from the board's database,
 *  opened read-only. */
export function readWorkstreams(dbPath: string): WorkstreamRef[] {
  const db = new Database(dbPath, { readonly: true });
  try {
    const ws = db.query("SELECT id, body FROM workstreams ORDER BY createdAt").all() as { id: string; body: string }[];
    const hasRows = db.query("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'coordinator_sessions'").get() !== null;
    const rows = new Map<string, { host: string | null; tmuxSession: string | null }>();
    if (hasRows) {
      const cols = new Set((db.query("PRAGMA table_info(coordinator_sessions)").all() as { name: string }[]).map((c) => c.name));
      if (cols.has("host") && cols.has("tmuxSession")) for (const r of db.query("SELECT workstreamId, host, tmuxSession FROM coordinator_sessions").all() as { workstreamId: string; host: string | null; tmuxSession: string | null }[]) rows.set(r.workstreamId, r);
    }
    return ws.map((w) => {
      let body: { name?: unknown; coordinator?: { host?: unknown } } = {};
      try {
        body = JSON.parse(w.body) as typeof body;
      } catch {
        // an unreadable body: the id still finds it
      }
      const row = rows.get(w.id);
      return {
        id: w.id,
        name: typeof body.name === "string" ? body.name : w.id,
        ...(typeof body.coordinator?.host === "string" ? { host: body.coordinator.host } : {}),
        ...(row?.host ? { rowHost: row.host } : {}),
        ...(row?.tmuxSession ? { tmuxSession: row.tmuxSession } : {}),
      };
    });
  } finally {
    db.close();
  }
}

/** The workstream `query` names: its id, its name (any case), or the first
 *  characters of its id (four or more), when exactly one matches. */
export function findWorkstream(list: WorkstreamRef[], query: string): { ok: true; workstream: WorkstreamRef } | { ok: false; error: string } {
  const q = query.trim();
  if (!q) return { ok: false, error: "name a workstream: its name or id" };
  const pick = (found: WorkstreamRef[]) => (found.length === 1 ? { ok: true as const, workstream: found[0]! } : undefined);
  const byId = pick(list.filter((w) => w.id === q));
  if (byId) return byId;
  const byName = list.filter((w) => w.name.toLowerCase() === q.toLowerCase());
  if (byName.length > 1) return { ok: false, error: `${byName.length} workstreams are called "${q}": use the id (${byName.map((w) => w.id).join(", ")})` };
  if (byName.length === 1) return { ok: true, workstream: byName[0]! };
  const byPrefix = q.length >= 4 ? list.filter((w) => w.id.startsWith(q)) : [];
  if (byPrefix.length > 1) return { ok: false, error: `"${q}" starts ${byPrefix.length} workstream ids: ${byPrefix.map((w) => `${w.name} (${w.id})`).join(", ")}` };
  if (byPrefix.length === 1) return { ok: true, workstream: byPrefix[0]! };
  return { ok: false, error: `no workstream "${q}"${list.length ? `; there are: ${list.map((w) => `${w.name} (${w.id.slice(0, 8)})`).join(", ")}` : ""}` };
}

/** tmux's argv for attaching to the workstream's session, or why there's
 *  none: a coordinator on the stream host has no terminal. */
export function attachArgv(w: WorkstreamRef, socket: string = TMUX_SOCKET): { ok: true; argv: string[] } | { ok: false; error: string } {
  if (w.host !== "tmux" && w.rowHost !== "tmux") return { ok: false, error: `${w.name}'s coordinator doesn't run on the tmux host, so there is nothing to attach to (set coordinator.host to "tmux" in the workstream)` };
  return { ok: true, argv: ["tmux", "-L", socket, "attach", "-t", w.tmuxSession ?? tmuxSessionName(w.id)] };
}

/** Runs tmux in this terminal and returns its exit code. */
async function runAttach(argv: string[]): Promise<number> {
  // Inside the owner's own tmux, TMUX makes `tmux attach` refuse to nest.
  const { TMUX: _t, TMUX_PANE: _p, ...env } = process.env;
  const proc = Bun.spawn(argv, { env, stdin: "inherit", stdout: "inherit", stderr: "inherit" });
  return proc.exited;
}

export async function main(args: string[], env: Record<string, string | undefined>, run: (argv: string[]) => Promise<number> = runAttach, err: (line: string) => void = (l) => console.error(l)): Promise<number> {
  const query = args.join(" ");
  if (!query.trim() || query === "--help" || query === "-h") {
    err('usage: bun run coordinator:attach <workstream name or id>');
    return 2;
  }
  const dbPath = env.WISSEL_DB_PATH ?? join(homedir(), ".wissel", "board.sqlite");
  if (!existsSync(dbPath)) {
    err(`no board database at ${dbPath} (WISSEL_DB_PATH)`);
    return 2;
  }
  const found = findWorkstream(readWorkstreams(dbPath), query);
  if (!found.ok) {
    err(found.error);
    return 2;
  }
  const a = attachArgv(found.workstream);
  if (!a.ok) {
    err(a.error);
    return 2;
  }
  return run(a.argv);
}

if (import.meta.main) process.exit(await main(process.argv.slice(2), process.env));
