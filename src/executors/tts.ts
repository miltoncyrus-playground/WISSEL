import { mkdir, rename, rm, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import type { AgentDef, Executor, TaskCard, TaskResult } from "../core/types.ts";

/**
 * The "Make audio" step of the AI news podcast pipeline
 * (docs/SDD-ai-news-podcast.md §3.7): reads the script the scriptwriter
 * step handed off, has the local Kokoro-FastAPI service speak it, and
 * saves the MP3 as `<audioDir>/<pipelineRunId>.mp3`, which
 * `GET /pipeline-runs/:id/audio` (src/api/server.ts) serves to the run
 * drawer.
 *
 * Deterministic code, not an agent: no LLM, no prompt, no harness
 * (`harnessTool` is undefined, so the pipeline runner acquires none).
 * Kokoro is a local model behind an OpenAI-compatible HTTP endpoint,
 * not a hosted API. Every failure (service down, unhealthy, HTTP error,
 * timeout, a body that isn't audio) fails the step with the reason and
 * leaves no file behind.
 */

export const DEFAULT_TTS_URL = "http://127.0.0.1:8880";
export const DEFAULT_TTS_VOICE = "af_heart";
/** About 1.2x real time on this machine's 2-core CPU (§3.7): a 5 minute
 *  script takes 4 to 5 minutes. 20 minutes leaves room for longer ones. */
export const DEFAULT_TTS_TIMEOUT_MS = 20 * 60_000;
const DEFAULT_HEALTH_TIMEOUT_MS = 10_000;
/** How long to keep retrying /health before failing. Kokoro serves one
 *  synthesis at a time and doesn't answer /health while one runs (seen
 *  2026-10-10 06:00: the World news audio step failed with "no answer
 *  within 10 s" while the AI news synthesis held the CPU). Also covers
 *  Kokoro still starting after a boot. */
export const DEFAULT_HEALTH_WAIT_MS = 10 * 60_000;
const DEFAULT_HEALTH_RETRY_MS = 15_000;

/** One synthesis at a time per Kokoro URL, across every TtsExecutor in
 *  this process: two at once only slow both down on this CPU and starve
 *  /health. Each entry is the tail of that URL's queue. Podcast audio
 *  and Ask's spoken replies (docs/SDD-wissel-app.md §3.5) share it. */
const kokoroQueues = new Map<string, Promise<unknown>>();

/** Thrown by inKokoroQueue when a job with `maxWaitMs` hasn't started in
 *  time. The job is then skipped when its turn comes. */
export class KokoroBusyError extends Error {
  constructor(readonly waitedMs: number) {
    super(`Kokoro is busy with other audio (waited ${formatSeconds(waitedMs)})`);
  }
}

/** Runs `fn` after everything already queued for `baseUrl`. With
 *  `maxWaitMs`, gives up (KokoroBusyError) if `fn` hasn't started by
 *  then, so a chat reply never waits behind a 5 minute podcast. */
export function inKokoroQueue<T>(baseUrl: string, fn: () => Promise<T>, maxWaitMs?: number): Promise<T> {
  let gaveUp = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const start = () => {
    if (timer) clearTimeout(timer);
    if (gaveUp) return Promise.reject(new KokoroBusyError(maxWaitMs ?? 0));
    return fn();
  };
  const prev = kokoroQueues.get(baseUrl) ?? Promise.resolve();
  const next = prev.then(start, start);
  const tail = next.catch(() => undefined);
  kokoroQueues.set(baseUrl, tail);
  void tail.then(() => {
    if (kokoroQueues.get(baseUrl) === tail) kokoroQueues.delete(baseUrl);
  });
  if (maxWaitMs === undefined) return next;
  return new Promise<T>((resolve, reject) => {
    timer = setTimeout(() => {
      gaveUp = true;
      reject(new KokoroBusyError(maxWaitMs));
    }, maxWaitMs);
    next.then(resolve, reject);
  });
}

export function defaultAudioDir(home = homedir()): string {
  return join(home, ".wissel", "audio");
}

/** Where a run's audio lives. The one place the file name is decided:
 *  the executor writes it, the server reads it. */
export function audioFilePath(audioDir: string, runId: string): string {
  return join(audioDir, `${runId}.mp3`);
}

/** What GET /pipeline-runs/:id/audio may serve. A run id is a board task
 *  id (a UUID), checked against the board too; this shape check is the
 *  first gate, so nothing with a slash or a dot ever reaches a path. */
export function isSafeRunId(id: string): boolean {
  return /^[A-Za-z0-9_-]{1,128}$/.test(id);
}

/** A fixed value, or a getter read at the start of each synthesis, so a
 *  change in Settings (docs/SDD-settings-tab.md §4.3) is used by the
 *  next request with no restart. */
export type Live<T> = T | (() => T);

function read<T>(v: Live<T>): T {
  return typeof v === "function" ? (v as () => T)() : v;
}

/** The Kokoro URL and voice one request uses, read once at its start. */
interface KokoroTarget {
  baseUrl: string;
  voice: string;
}

export interface TtsExecutorOptions {
  /** Kokoro-FastAPI base URL (`ttsUrl`, `WISSEL_TTS_URL`). */
  baseUrl?: Live<string | undefined>;
  /** Kokoro voice id (`ttsVoice`, `WISSEL_TTS_VOICE`). */
  voice?: Live<string | undefined>;
  /** Where MP3s are written (`WISSEL_AUDIO_DIR`); tests pass a temp dir. */
  audioDir?: string;
  /** Whole synthesis request, body included. Tests shorten it. */
  timeoutMs?: number;
  /** One /health request. */
  healthTimeoutMs?: number;
  /** Keep retrying /health this long before failing (0: one attempt). */
  healthWaitMs?: number;
  healthRetryMs?: number;
}

/** What speak() made, or why not. `kind` says whose fault: Kokoro down
 *  or busy, too slow, an answer that isn't audio, or our own disk. */
export type SpeakResult =
  | { ok: true; file: string; bytes: number; synthesisSeconds: number }
  | { ok: false; kind: "unavailable" | "busy" | "timeout" | "bad-response" | "save"; reason: string };

export interface TtsAudio {
  file: string;
  voice: string;
  bytes: number;
  synthesisSeconds: number;
}

/**
 * The scriptwriter's `data.script` out of this step's body. The pipeline
 * runner hands the previous step's handoff over as JSON in a block
 * fenced ```untrusted-<first 8 chars of the run id> (buildNextStepBody,
 * src/core/pipeline-runner.ts), and puts it last in the body. The block
 * is found by that exact fence and runs to the body's last ``` line, so
 * a script that itself contains backticks still parses.
 */
export function extractScript(body: string, runId: string | undefined): { script: string } | { error: string } {
  if (!runId) return { error: "this task isn't part of a pipeline run, so there is no handed-off script" };
  const fence = "```untrusted-" + runId.slice(0, 8) + "\n";
  const start = body.lastIndexOf(fence);
  if (start === -1) return { error: "no data was handed off from the previous step (expected the scriptwriter's script)" };
  const end = body.lastIndexOf("\n```");
  if (end < start + fence.length) return { error: "the handed-off data block isn't closed" };
  let payload: unknown;
  try {
    payload = JSON.parse(body.slice(start + fence.length, end));
  } catch (e) {
    return { error: `the handed-off data isn't valid JSON: ${(e as Error).message}` };
  }
  const data = (payload as { data?: unknown } | null)?.data;
  const script = data && typeof data === "object" ? (data as { script?: unknown }).script : undefined;
  if (typeof script !== "string" || script.trim() === "") {
    return { error: "the handed-off data has no `script` text (is the previous step the podcast scriptwriter?)" };
  }
  return { script: script.trim() };
}

function formatSeconds(ms: number): string {
  return ms >= 60_000 && ms % 60_000 === 0 ? `${ms / 60_000} min` : `${Math.round(ms / 100) / 10} s`;
}

function snippet(text: string): string {
  const flat = text.replace(/\s+/g, " ").trim();
  return flat.length > 300 ? flat.slice(0, 300) + "..." : flat;
}

export class TtsExecutor implements Executor {
  readonly id = "tts";
  private readonly live: Pick<TtsExecutorOptions, "baseUrl" | "voice">;
  private audioDir: string;
  private timeoutMs: number;
  private healthTimeoutMs: number;
  private healthWaitMs: number;
  private healthRetryMs: number;

  constructor(opts: TtsExecutorOptions = {}) {
    this.live = { baseUrl: opts.baseUrl, voice: opts.voice };
    this.audioDir = opts.audioDir || defaultAudioDir();
    this.timeoutMs = opts.timeoutMs ?? DEFAULT_TTS_TIMEOUT_MS;
    this.healthTimeoutMs = opts.healthTimeoutMs ?? DEFAULT_HEALTH_TIMEOUT_MS;
    this.healthWaitMs = opts.healthWaitMs ?? DEFAULT_HEALTH_WAIT_MS;
    this.healthRetryMs = opts.healthRetryMs ?? DEFAULT_HEALTH_RETRY_MS;
  }

  /** The Kokoro URL and voice the next request uses. */
  target(): KokoroTarget {
    return {
      baseUrl: (read(this.live.baseUrl) || DEFAULT_TTS_URL).replace(/\/+$/, ""),
      voice: read(this.live.voice) || DEFAULT_TTS_VOICE,
    };
  }

  canHandle(agent: AgentDef): boolean {
    return agent.executor === "tts";
  }

  async run(task: TaskCard, agent: AgentDef): Promise<TaskResult> {
    const fail = (reason: string): TaskResult => ({ taskId: task.id, agentId: agent.id, ok: false, summary: `Audio not made: ${reason}` });

    const runId = task.pipelineRunId;
    const extracted = extractScript(task.body, runId);
    if ("error" in extracted) return fail(extracted.error);
    if (!isSafeRunId(runId!)) return fail(`run id "${runId}" can't be used as a file name`);

    const target = this.target();
    const spoken = await this.speakTo(target, extracted.script, audioFilePath(this.audioDir, runId!));
    if (!spoken.ok) return fail(spoken.reason);

    const voice = target.voice;
    const result: TtsAudio = { file: spoken.file, voice, bytes: spoken.bytes, synthesisSeconds: spoken.synthesisSeconds };
    console.log(`tts: run ${runId} audio ${result.bytes} bytes in ${result.synthesisSeconds}s (voice ${voice}) -> ${result.file}`);
    const data = { audio: result };
    return {
      taskId: task.id,
      agentId: agent.id,
      ok: true,
      summary: [
        `Audio made with Kokoro (voice ${voice}): ${(result.bytes / 1_000_000).toFixed(1)} MB in ${result.synthesisSeconds} s, saved to ${result.file}.`,
        "",
        "```pipeline-handoff",
        JSON.stringify({ data }),
        "```",
      ].join("\n"),
      actualCost: 0,
      pipelineHandoff: { data },
    };
  }

  /**
   * Has Kokoro speak `text` and saves the MP3 at `file`, in this Kokoro
   * URL's queue. The podcast step and Ask's spoken replies both call it.
   * With `maxQueueWaitMs`, a synthesis that hasn't started by then is
   * given up as kind "busy".
   */
  async speak(text: string, file: string, opts: { maxQueueWaitMs?: number } = {}): Promise<SpeakResult> {
    return this.speakTo(this.target(), text, file, opts);
  }

  private async speakTo(target: KokoroTarget, text: string, file: string, opts: { maxQueueWaitMs?: number } = {}): Promise<SpeakResult> {
    try {
      return await inKokoroQueue(target.baseUrl, () => this.synthesize(target, text, file), opts.maxQueueWaitMs);
    } catch (e) {
      if (e instanceof KokoroBusyError) return { ok: false, kind: "busy", reason: `${e.message}. Try again in a few minutes.` };
      throw e;
    }
  }

  private async synthesize({ baseUrl, voice }: KokoroTarget, text: string, file: string): Promise<SpeakResult> {
    const health = await this.waitForHealth(baseUrl);
    if (health) return { ok: false, kind: "unavailable", reason: health };
    const fail = (reason: string): SpeakResult => ({ ok: false, kind: "bad-response", reason });

    const started = performance.now();
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.timeoutMs);
    let audio: Uint8Array;
    try {
      const res = await fetch(`${baseUrl}/v1/audio/speech`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ model: "kokoro", voice, input: text, response_format: "mp3" }),
        signal: controller.signal,
        // Bun's fetch gives up after 300 s by default, below a normal
        // synthesis on this CPU (233 to 273 s so far); our own timeoutMs
        // above is the limit.
        timeout: false,
      });
      if (!res.ok) return fail(`Kokoro TTS at ${baseUrl} returned HTTP ${res.status}: ${snippet(await res.text())}`);
      const type = res.headers.get("content-type") ?? "";
      if (!/^audio\//i.test(type)) {
        return fail(`Kokoro TTS at ${baseUrl} returned ${type || "no content type"}, not audio: ${snippet(await res.text())}`);
      }
      audio = new Uint8Array(await res.arrayBuffer());
    } catch (e) {
      if (controller.signal.aborted) return { ok: false, kind: "timeout", reason: `Kokoro TTS at ${baseUrl} timed out after ${formatSeconds(this.timeoutMs)}` };
      return fail(`Kokoro TTS at ${baseUrl} failed mid-request: ${(e as Error).message}`);
    } finally {
      clearTimeout(timer);
    }
    if (audio.byteLength === 0) return fail(`Kokoro TTS at ${baseUrl} returned an empty audio body`);
    const synthesisSeconds = Math.round((performance.now() - started) / 100) / 10;

    // Written next to the target and renamed into place, so a crash or a
    // full disk mid-write never leaves a truncated MP3 the drawer would
    // offer as finished.
    const part = `${file}.part`;
    try {
      await mkdir(dirname(file), { recursive: true });
      await writeFile(part, audio);
      await rename(part, file);
    } catch (e) {
      await rm(part, { force: true }).catch(() => {});
      return { ok: false, kind: "save", reason: `couldn't save the audio to ${file}: ${(e as Error).message}` };
    }
    return { ok: true, file, bytes: audio.byteLength, synthesisSeconds };
  }

  /** checkHealth, retried every healthRetryMs until healthWaitMs has
   *  passed. null once healthy, else the last reason, with the wait. */
  private async waitForHealth(baseUrl: string): Promise<string | null> {
    const deadline = Date.now() + this.healthWaitMs;
    for (;;) {
      const why = await this.checkHealth(baseUrl);
      if (!why) return null;
      if (Date.now() + this.healthRetryMs > deadline) {
        return this.healthWaitMs > 0 ? `${why} (still not ready after waiting ${formatSeconds(this.healthWaitMs)})` : why;
      }
      await Bun.sleep(this.healthRetryMs);
    }
  }

  /** null when Kokoro says it's healthy, else why not. */
  private async checkHealth(baseUrl: string): Promise<string | null> {
    let res: Response;
    try {
      res = await fetch(`${baseUrl}/health`, { signal: AbortSignal.timeout(this.healthTimeoutMs) });
    } catch (e) {
      const err = e as Error;
      const why = err.name === "TimeoutError" ? `no answer within ${formatSeconds(this.healthTimeoutMs)}` : err.message;
      return `Kokoro TTS isn't reachable at ${baseUrl} (${why}). Is the kokoro-tts container running?`;
    }
    const text = await res.text().catch(() => "");
    if (!res.ok) return `Kokoro TTS health check at ${baseUrl}/health returned HTTP ${res.status}: ${snippet(text)}`;
    let status: unknown;
    try {
      status = (JSON.parse(text) as { status?: unknown }).status;
    } catch {
      status = undefined;
    }
    if (status !== "healthy") return `Kokoro TTS at ${baseUrl} isn't healthy: /health said ${snippet(text) || "nothing"}`;
    return null;
  }
}
