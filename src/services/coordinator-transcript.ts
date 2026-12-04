// The coordinator session's transcript (docs/SDD-coordinator-session.md
// §3, §4.4, card 4): what the window's chat shows, one entry per line.
//
// - CoordinatorTranscript is the `coordinator_transcript` table. It is
//   append-only (triggers refuse UPDATE and DELETE, as gate_records'
//   do), append-healed like every other table, and `seq` increases per
//   workstream. Each append is also emitted, for the SSE stream.
// - StreamTranscriber turns one session process's stream-json messages
//   into entries: assistant text merged per message, tool calls, tool
//   results, the gate verdict beside a propose_action call, system
//   messages and each turn's result.
import type { Database } from "bun:sqlite";
import { EventEmitter } from "node:events";

export const TRANSCRIPT_KINDS = ["event", "owner", "assistant", "tool-call", "tool-result", "gate", "system", "result", "terminal"] as const;
export type TranscriptKind = (typeof TRANSCRIPT_KINDS)[number];

/** §3. `result` (a turn's end, with its cost and usage) is the card's
 *  "final result" entry. `terminal` (docs/SDD-coordinator-tmux.md §3):
 *  someone attached to or detached from a tmux session (who, from where). */
export interface TranscriptEntry {
  /** Per workstream, increasing from 1. */
  seq: number;
  workstreamId: string;
  at: string;
  kind: TranscriptKind;
  /** What the window shows. */
  text: string;
  /** Tool name and input, gate verdict, event id. */
  data?: unknown;
}

export type NewTranscriptEntry = Pick<TranscriptEntry, "kind" | "text"> & { data?: unknown };

/** GET /workstreams/:id/session returns this many, the newest. */
export const TRANSCRIPT_PAGE = 200;
/** Longest text an entry keeps. */
export const ENTRY_TEXT_MAX = 20_000;

/** Columns after the key, each added to an older table that lacks it. A
 *  column added later goes at the end of this list. */
const OPTIONAL_COLUMNS: [name: string, ddl: string][] = [
  ["at", "TEXT NOT NULL DEFAULT ''"],
  ["kind", "TEXT NOT NULL DEFAULT 'system'"],
  ["text", "TEXT NOT NULL DEFAULT ''"],
  ["data", "TEXT"],
];

type DbRow = { workstreamId: string; seq: number; at: string; kind: TranscriptKind; text: string; data: string | null };

export class CoordinatorTranscript {
  /** Fires `entry:<workstreamId>` with each appended TranscriptEntry. */
  readonly events = new EventEmitter();

  constructor(
    private readonly db: Database,
    private readonly clock: () => Date = () => new Date(),
  ) {
    // Each SSE viewer adds a listener; many is the expected shape.
    this.events.setMaxListeners(0);
    db.run(`CREATE TABLE IF NOT EXISTS coordinator_transcript (workstreamId TEXT NOT NULL, seq INTEGER NOT NULL, ${OPTIONAL_COLUMNS.map(([n, d]) => `${n} ${d}`).join(", ")}, PRIMARY KEY (workstreamId, seq));`);
    const have = new Set((db.query("PRAGMA table_info(coordinator_transcript)").all() as { name: string }[]).map((c) => c.name));
    for (const [name, ddl] of OPTIONAL_COLUMNS) if (!have.has(name)) db.run(`ALTER TABLE coordinator_transcript ADD COLUMN ${name} ${ddl};`);
    db.run("CREATE TRIGGER IF NOT EXISTS coordinator_transcript_append_only_d BEFORE DELETE ON coordinator_transcript BEGIN SELECT RAISE(ABORT, 'coordinator_transcript is append-only'); END;");
    db.run("CREATE TRIGGER IF NOT EXISTS coordinator_transcript_append_only_u BEFORE UPDATE ON coordinator_transcript BEGIN SELECT RAISE(ABORT, 'coordinator_transcript is append-only'); END;");
  }

  /** Appends one entry with the workstream's next seq, and emits it. */
  append(workstreamId: string, entry: NewTranscriptEntry): TranscriptEntry {
    const text = entry.text.length > ENTRY_TEXT_MAX ? `${entry.text.slice(0, ENTRY_TEXT_MAX)}…` : entry.text;
    const at = this.clock().toISOString();
    const data = entry.data === undefined ? null : JSON.stringify(entry.data);
    const insert = this.db.transaction(() => {
      const seq = this.lastSeq(workstreamId) + 1;
      this.db.run("INSERT INTO coordinator_transcript (workstreamId, seq, at, kind, text, data) VALUES (?, ?, ?, ?, ?, ?)", [workstreamId, seq, at, entry.kind, text, data]);
      return seq;
    });
    const seq = insert() as number;
    const saved: TranscriptEntry = { seq, workstreamId, at, kind: entry.kind, text, ...(entry.data !== undefined ? { data: JSON.parse(data!) } : {}) };
    this.events.emit(`entry:${workstreamId}`, saved);
    return saved;
  }

  lastSeq(workstreamId: string): number {
    const r = this.db.query("SELECT MAX(seq) AS seq FROM coordinator_transcript WHERE workstreamId = ?").get(workstreamId) as { seq: number | null } | null;
    return r?.seq ?? 0;
  }

  /** The newest `limit` entries, oldest first. */
  last(workstreamId: string, limit = TRANSCRIPT_PAGE): TranscriptEntry[] {
    const rows = this.db.query("SELECT * FROM coordinator_transcript WHERE workstreamId = ? ORDER BY seq DESC LIMIT ?").all(workstreamId, limit) as DbRow[];
    return rows.reverse().map(toEntry);
  }

  /** Every entry after `seq`, oldest first. */
  after(workstreamId: string, seq: number): TranscriptEntry[] {
    return (this.db.query("SELECT * FROM coordinator_transcript WHERE workstreamId = ? AND seq > ? ORDER BY seq").all(workstreamId, seq) as DbRow[]).map(toEntry);
  }
}

function toEntry(r: DbRow): TranscriptEntry {
  const e: TranscriptEntry = { seq: r.seq, workstreamId: r.workstreamId, at: r.at, kind: r.kind, text: r.text };
  if (r.data !== null) {
    try {
      e.data = JSON.parse(r.data);
    } catch {
      // a garbled cell shows without its data
    }
  }
  return e;
}

// ---------------------------------------------------------------------------
// Stream-json to entries.

/** The tool whose results carry the gate's verdict (card 2). */
export const PROPOSE_ACTION_TOOL = "mcp__wissel__propose_action";
const GATE_VERDICTS = new Set(["allowed", "asked", "queued", "denied"]);

/** The text of a tool_result's content: a string, or text blocks. */
function contentText(content: unknown): string {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) return content.map((c) => (c && typeof c === "object" && typeof (c as { text?: unknown }).text === "string" ? (c as { text: string }).text : "")).join("");
  return "";
}

/** A tool's short name for the window: `mcp__wissel__note` is `note`. */
export function toolShortName(name: string): string {
  return name.startsWith("mcp__wissel__") ? name.slice("mcp__wissel__".length) : name;
}

/** The gate verdict in a propose_action result (src/mcp/wissel-coordinator.ts
 *  returns the Proposal as JSON), or undefined when the action was refused
 *  before the gate. */
export function gateVerdictOf(resultText: string): { verdict: string; status?: string; rule?: string; mode?: string; detail?: string; error?: string; ownerTaskId?: string } | undefined {
  try {
    const v = JSON.parse(resultText) as Record<string, unknown>;
    if (v && typeof v === "object" && typeof v.verdict === "string" && GATE_VERDICTS.has(v.verdict)) return v as { verdict: string };
  } catch {
    // not JSON: an error text, so no verdict
  }
  return undefined;
}

const n = (v: unknown) => (typeof v === "number" && Number.isFinite(v) ? v : 0);

/** One session process's stream-json, as transcript entries. Per process:
 *  it remembers the tool calls it saw (to name their results) and holds
 *  assistant text until its message ends, so one message is one entry. */
export class StreamTranscriber {
  private readonly tools = new Map<string, string>();
  private pending?: { messageId: string; text: string };

  /** The entries one message makes, in order. */
  feed(msg: unknown): NewTranscriptEntry[] {
    const out: NewTranscriptEntry[] = [];
    const m = (msg ?? {}) as { type?: unknown; subtype?: unknown; session_id?: unknown; model?: unknown; message?: { id?: unknown; content?: unknown }; is_error?: unknown; result?: unknown; total_cost_usd?: unknown; duration_ms?: unknown; num_turns?: unknown; usage?: Record<string, unknown> };
    if (m.type === "assistant") {
      const id = typeof m.message?.id === "string" ? m.message.id : undefined;
      const content = Array.isArray(m.message?.content) ? m.message!.content : [];
      for (const c of content) {
        const block = (c ?? {}) as { type?: unknown; text?: unknown; id?: unknown; name?: unknown; input?: unknown };
        if (block.type === "text" && typeof block.text === "string") {
          // A message with no id can't be matched to the next: it stands alone.
          if (this.pending && (id === undefined || this.pending.messageId !== id)) out.push(...this.flush());
          if (!this.pending) this.pending = { messageId: id ?? "", text: "" };
          this.pending.text += block.text;
          if (id === undefined) out.push(...this.flush());
        } else if (block.type === "tool_use" && typeof block.name === "string") {
          out.push(...this.flush());
          const toolUseId = typeof block.id === "string" ? block.id : "";
          if (toolUseId) this.tools.set(toolUseId, block.name);
          const short = toolShortName(block.name);
          const input = block.input as { text?: unknown } | undefined;
          // A note is a line of its own: its text is what shows.
          const text = short === "note" && typeof input?.text === "string" ? input.text : short;
          out.push({ kind: "tool-call", text, data: { toolUseId, name: block.name, input: block.input } });
        }
      }
      return out;
    }
    out.push(...this.flush());
    if (m.type === "user") {
      const content = Array.isArray(m.message?.content) ? m.message!.content : [];
      for (const c of content) {
        const block = (c ?? {}) as { type?: unknown; tool_use_id?: unknown; content?: unknown; is_error?: unknown };
        if (block.type !== "tool_result") continue;
        const toolUseId = typeof block.tool_use_id === "string" ? block.tool_use_id : "";
        const name = this.tools.get(toolUseId);
        const text = contentText(block.content);
        out.push({ kind: "tool-result", text, data: { toolUseId, ...(name ? { name } : {}), ...(block.is_error === true ? { isError: true } : {}) } });
        // The gate's verdict sits beside the call it decided (§4.2).
        const verdict = name === PROPOSE_ACTION_TOOL && block.is_error !== true ? gateVerdictOf(text) : undefined;
        if (verdict) out.push({ kind: "gate", text: verdict.verdict, data: { toolUseId, ...verdict } });
      }
      return out;
    }
    if (m.type === "system") {
      if (m.subtype === "init") out.push({ kind: "system", text: `Session ${typeof m.session_id === "string" ? m.session_id : "?"} running${typeof m.model === "string" ? ` on ${m.model}` : ""}`, data: { subtype: "init", ...(typeof m.session_id === "string" ? { sessionId: m.session_id } : {}) } });
      else if (typeof m.subtype === "string") out.push({ kind: "system", text: m.subtype, data: { subtype: m.subtype } });
      return out;
    }
    if (m.type === "result") {
      const usage = m.usage ?? {};
      const contextTokens = n(usage.input_tokens) + n(usage.cache_read_input_tokens) + n(usage.cache_creation_input_tokens);
      const cost = typeof m.total_cost_usd === "number" ? m.total_cost_usd : undefined;
      const text = m.is_error === true ? `Turn failed: ${typeof m.result === "string" ? m.result : "no detail"}` : `Turn done${cost !== undefined ? `, $${cost.toFixed(4)} so far this process` : ""}, ${contextTokens} context tokens`;
      out.push({ kind: "result", text, data: { isError: m.is_error === true, ...(typeof m.subtype === "string" ? { subtype: m.subtype } : {}), ...(cost !== undefined ? { totalCostUsd: cost } : {}), contextTokens, outputTokens: n(usage.output_tokens), ...(typeof m.duration_ms === "number" ? { durationMs: m.duration_ms } : {}), ...(typeof m.num_turns === "number" ? { numTurns: m.num_turns } : {}) } });
    }
    return out;
  }

  /** Assistant text still held: at the end of its message, or the process. */
  flush(): NewTranscriptEntry[] {
    const p = this.pending;
    this.pending = undefined;
    return p && p.text.trim() ? [{ kind: "assistant", text: p.text, ...(p.messageId ? { data: { messageId: p.messageId } } : {}) }] : [];
  }
}
