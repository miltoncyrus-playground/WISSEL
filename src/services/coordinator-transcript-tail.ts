// The tmux host's transcript (docs/SDD-coordinator-tmux.md §4.4, card 4).
// The interactive `claude` has no stream-json to read, so the transcript
// comes from claude's own session JSONL (the row's transcriptPath). The
// tailer reads it from the row's transcriptOffset on each change (fs.watch,
// plus a poll as the backstop), keeps the new offset in the row, and
// appends entries through the transcript store, so the chat view,
// GET .../session and the SSE stream work as they do for the stream host:
//
// - `user` lines: `owner` (typed in the terminal) or `event` (the first
//   turn). Input sent from the board (the owner's messages, events, turns)
//   was recorded as `owner` or `event` when it was sent, so its line is
//   not recorded again; their
//   tool_result blocks as `tool-result` (and `gate`), as today;
// - `assistant` text and tool_use, as today (StreamTranscriber);
// - each assistant message's usage: its price (src/core/model-catalog.ts)
//   to spendTodayUsd, its prompt size to contextTokens.
//
// A partial last line (claude still writing it) is left for the next read:
// the offset only moves past whole lines. A line that doesn't parse is
// skipped and logged once (the offset moves past it, so it is never read
// again).
import { closeSync, existsSync, fstatSync, openSync, readSync, watch, type FSWatcher } from "node:fs";
import { usageCostUsd, type MessageUsage } from "../core/model-catalog.ts";
import { StreamTranscriber, type NewTranscriptEntry } from "./coordinator-transcript.ts";

/** The poll, the backstop to fs.watch (§4.4). */
export const TAIL_POLL_MS = 2000;
/** The most read in one go; the rest comes on the next read. */
export const TAIL_READ_MAX = 4 * 1024 * 1024;
/** Assistant messages whose charged usage is remembered: claude writes one
 *  line per content block, each with the message's usage so far. */
const USAGE_MEMORY = 64;

/** A user line that is Wissel's own input (TranscriptTailOptions.wisselInput). */
export type WisselInput = "event" | "recorded";

/** What one read's assistant messages used. */
export interface TailUsage {
  /** New spend, in USD, since the last read. */
  spentUsd: number;
  /** The prompt size of the last assistant message read: what the next
   *  turn starts from. */
  contextTokens: number;
}

export interface TranscriptTailOptions {
  /** The file and how far it has been read: the row's transcriptPath and
   *  transcriptOffset, read again before each read (the SessionStart hook
   *  may replace the path). */
  position(): { path?: string; offset?: number };
  /** Keeps the new offset (in the row). */
  setOffset(offset: number): void;
  /** Appends one entry to the transcript store. */
  record(entry: NewTranscriptEntry): void;
  /** Whether a user line's text is Wissel's own input: "event" (the first
   *  turn, which nothing else records) or "recorded" (input the board
   *  recorded when it sent it: not recorded again). Else (undefined) the
   *  owner typed it in the terminal: `owner`. */
  wisselInput?(text: string): WisselInput | undefined;
  /** After a read with assistant usage in it. */
  onUsage?(usage: TailUsage): void;
  /** A `note` tool call's text, as the stream host reports it. */
  onToolUse?(name: string, input: unknown): void;
  /** Default TAIL_POLL_MS; 0 for no poll (tests call read()). */
  pollMs?: number;
  /** Default true; tests set false and call read(). */
  watch?: boolean;
  log(line: string): void;
}

type JsonlLine = {
  type?: unknown;
  isMeta?: unknown;
  isSidechain?: unknown;
  message?: { id?: unknown; model?: unknown; content?: unknown; usage?: MessageUsage };
};

const num = (v: unknown) => (typeof v === "number" && Number.isFinite(v) && v > 0 ? v : 0);

/** The text a user line's content carries (a string, or its text blocks). */
function userText(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content.map((c) => (c && typeof c === "object" && (c as { type?: unknown }).type === "text" && typeof (c as { text?: unknown }).text === "string" ? (c as { text: string }).text : "")).join("");
}

export class TranscriptTail {
  private readonly transcriber = new StreamTranscriber();
  /** Message id to the USD already charged for it. In memory only: a board
   *  restart between two lines of one message (claude writes one per
   *  content block) charges that message's whole cost again on the next
   *  line. Rare and small (one message), so accepted over persisting it. */
  private readonly charged = new Map<string, number>();
  private readonly unpriced = new Set<string>();
  private watcher?: FSWatcher;
  private watchedPath?: string;
  private poll?: ReturnType<typeof setInterval>;
  private reading = false;
  private again = false;
  private stopped = false;
  private lastPath?: string;
  private shrunkLogged = false;

  constructor(private readonly opts: TranscriptTailOptions) {}

  /** Reads what is there now, then follows the file. */
  start(): void {
    this.stopped = false;
    const ms = this.opts.pollMs ?? TAIL_POLL_MS;
    if (ms > 0) {
      this.poll = setInterval(() => void this.read(), ms);
      (this.poll as { unref?: () => void }).unref?.();
    }
    void this.read();
  }

  /** Stops following. A read under way finishes (its entries are kept). */
  stop(): void {
    this.stopped = true;
    if (this.poll) clearInterval(this.poll);
    this.poll = undefined;
    this.unwatch();
  }

  private unwatch(): void {
    try {
      this.watcher?.close();
    } catch {
      // already closed
    }
    this.watcher = undefined;
    this.watchedPath = undefined;
  }

  /** fs.watch on the file, once it exists (claude creates it on the first
   *  turn); a new path moves the watch. The poll covers whatever it misses. */
  private ensureWatch(path: string): void {
    if (this.opts.watch === false || this.stopped) return;
    if (this.watchedPath === path && this.watcher) return;
    this.unwatch();
    if (!existsSync(path)) return;
    try {
      this.watcher = watch(path, () => void this.read());
      this.watcher.on("error", () => this.unwatch());
      this.watchedPath = path;
    } catch {
      // the poll reads it
    }
  }

  /** Reads every whole line past the offset. The read is synchronous, so
   *  reads never overlap; one asked for from inside a read (a callback)
   *  runs again right after it, so a change is never missed. */
  read(): Promise<void> {
    if (this.reading) {
      this.again = true;
      return Promise.resolve();
    }
    this.reading = true;
    try {
      do {
        this.again = false;
        this.readOnce();
      } while (this.again && !this.stopped);
      return Promise.resolve();
    } catch (err) {
      return Promise.reject(err);
    } finally {
      this.reading = false;
    }
  }

  private readOnce(): void {
    const { path, offset: stored } = this.opts.position();
    if (!path) return;
    if (path !== this.lastPath) {
      // A new file: nothing of the old one's held text or usage carries over.
      this.lastPath = path;
      this.charged.clear();
      this.transcriber.flush();
      this.shrunkLogged = false;
    }
    this.ensureWatch(path);
    let fd: number;
    try {
      fd = openSync(path, "r");
    } catch {
      return; // not written yet
    }
    let offset = stored ?? 0;
    let buf: Buffer;
    try {
      const size = fstatSync(fd).size;
      if (size < offset) {
        // Shorter than what was read: a new file in the same place. Read it
        // from the start.
        if (!this.shrunkLogged) this.opts.log(`coordinator transcript: ${path} is shorter (${size} bytes) than the offset ${offset}; reading it from the start`);
        this.shrunkLogged = true;
        offset = 0;
        this.opts.setOffset(0);
      }
      const want = Math.min(size - offset, TAIL_READ_MAX);
      if (want <= 0) return;
      buf = Buffer.alloc(want);
      let got = 0;
      while (got < want) {
        const n = readSync(fd, buf, got, want - got, offset + got);
        if (n <= 0) break;
        got += n;
      }
      buf = buf.subarray(0, got);
    } finally {
      closeSync(fd);
    }
    // Only whole lines: the rest waits for its newline.
    const end = buf.lastIndexOf(0x0a);
    if (end < 0) {
      if (buf.length === TAIL_READ_MAX) {
        // One line longer than a whole read: skipped, or it would block the file.
        this.opts.log(`coordinator transcript: skipped a line over ${TAIL_READ_MAX} bytes at offset ${offset} of ${path}`);
        this.opts.setOffset(offset + buf.length);
      }
      return;
    }
    const usage: TailUsage = { spentUsd: 0, contextTokens: 0 };
    let sawUsage = false;
    let at = offset;
    for (const raw of buf.subarray(0, end + 1).toString("utf8").split("\n").slice(0, -1)) {
      const lineOffset = at;
      at += Buffer.byteLength(raw, "utf8") + 1;
      const line = raw.trim();
      if (!line) continue;
      let msg: JsonlLine;
      try {
        msg = JSON.parse(line) as JsonlLine;
      } catch {
        this.opts.log(`coordinator transcript: skipped a line that doesn't parse at offset ${lineOffset} of ${path}: ${line.slice(0, 120)}`);
        continue;
      }
      if (!msg || typeof msg !== "object") continue;
      if (this.feed(msg, usage)) sawUsage = true;
    }
    // Text held for its message's next block shows now; the next read
    // starts a new entry.
    for (const e of this.transcriber.flush()) this.opts.record(e);
    this.opts.setOffset(offset + end + 1);
    if (sawUsage) this.opts.onUsage?.(usage);
  }

  /** One line's entries; true when it carried assistant usage. */
  private feed(msg: JsonlLine, usage: TailUsage): boolean {
    // A subagent's own conversation, and claude's bookkeeping lines
    // (summaries, snapshots, system notes), stay out of the chat.
    if (msg.isSidechain === true) return false;
    if (msg.type === "assistant") {
      for (const e of this.transcriber.feed(msg)) this.opts.record(e);
      const content = Array.isArray(msg.message?.content) ? msg.message!.content : [];
      for (const c of content) {
        const b = (c ?? {}) as { type?: unknown; name?: unknown; input?: unknown };
        if (b.type === "tool_use" && typeof b.name === "string") this.opts.onToolUse?.(b.name, b.input);
      }
      return this.charge(msg, usage);
    }
    if (msg.type !== "user" || msg.isMeta === true) return false;
    // tool_result blocks, as the stream host shows them.
    for (const e of this.transcriber.feed(msg)) this.opts.record(e);
    const text = userText(msg.message?.content).trim();
    if (!text) return false;
    if (/^<local-command-(stdout|stderr)>/.test(text) || /^<command-message>/.test(text)) return false;
    const command = /<command-name>([^<]*)<\/command-name>/.exec(text);
    if (command) {
      const args = /<command-args>([^<]*)<\/command-args>/.exec(text)?.[1]?.trim();
      this.opts.record({ kind: "owner", text: `${command[1]!.trim()}${args ? ` ${args}` : ""}`, data: { via: "terminal", command: true } });
      return false;
    }
    if (/^\[Request interrupted/.test(text)) {
      this.opts.record({ kind: "system", text, data: { interrupted: true } });
      return false;
    }
    const wissel = this.opts.wisselInput?.(text);
    if (wissel === "event") this.opts.record({ kind: "event", text, data: { pasted: true } });
    else if (wissel === undefined) this.opts.record({ kind: "owner", text, data: { via: "terminal" } });
    return false;
  }

  /** Charges what an assistant line's usage adds to its message's, and
   *  takes its prompt size as the context. */
  private charge(msg: JsonlLine, usage: TailUsage): boolean {
    const u = msg.message?.usage;
    if (!u || typeof u !== "object") return false;
    usage.contextTokens = num(u.input_tokens) + num(u.cache_read_input_tokens) + num(u.cache_creation_input_tokens);
    const model = typeof msg.message?.model === "string" ? msg.message.model : "";
    const cost = model ? usageCostUsd(model, u) : undefined;
    if (cost === undefined) {
      if (model && !this.unpriced.has(model)) {
        this.unpriced.add(model);
        if (model !== "<synthetic>") this.opts.log(`coordinator transcript: no price for model ${model}; its usage counts nothing toward the spend cap`);
      }
      return true;
    }
    const id = typeof msg.message?.id === "string" ? msg.message.id : undefined;
    const before = id ? (this.charged.get(id) ?? 0) : 0;
    if (cost > before) {
      usage.spentUsd += cost - before;
      if (id) {
        this.charged.delete(id);
        this.charged.set(id, cost);
        if (this.charged.size > USAGE_MEMORY) this.charged.delete(this.charged.keys().next().value!);
      }
    }
    return true;
  }
}
