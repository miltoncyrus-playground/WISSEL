import { Database } from "bun:sqlite";
import { afterAll, beforeEach, describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createApp } from "../src/api/server.ts";
import { Registry } from "../src/core/registry.ts";
import { DEFAULT_TTS_URL, DEFAULT_TTS_VOICE, TtsExecutor } from "../src/executors/tts.ts";
import { SqliteBoard } from "../src/services/board.ts";
import { InstanceSettings } from "../src/services/instance-settings.ts";
import { DEFAULT_STT_MODEL, DEFAULT_STT_URL, SttClient } from "../src/services/stt.ts";
import { SILENT_MP3_PATH } from "./fixtures/ai-news/make-silent-mp3.ts";
import { startFakeSpeaches } from "./fixtures/fake-speaches.ts";

// docs/SDD-settings-tab.md §2.1, §4.3, build plan item 5: speech to text
// (sttUrl, sttModel, sttLanguage) and text to speech (ttsUrl, ttsVoice)
// read the settings getter on each request. A changed value is used by
// the next request with no restart; the env var, when set at start,
// still wins. Fake speaches and Kokoro on port 0, never the real ones.

const MP3 = new Uint8Array(readFileSync(SILENT_MP3_PATH));
const home = await mkdtemp(join(tmpdir(), "wissel-audio-settings-"));
afterAll(() => rm(home, { recursive: true, force: true }));

const speachesA = startFakeSpeaches();
const speachesB = startFakeSpeaches();
afterAll(() => {
  speachesA.stop();
  speachesB.stop();
});

/** A fake Kokoro recording the voice each speech request asked for. */
function startFakeKokoro() {
  const state = { url: "", voices: [] as string[], stop: () => {} };
  const server = Bun.serve({
    port: 0,
    async fetch(req) {
      const path = new URL(req.url).pathname;
      if (path === "/health") return Response.json({ status: "healthy" });
      if (path === "/v1/audio/speech") {
        state.voices.push(((await req.json()) as { voice: string }).voice);
        return new Response(MP3, { headers: { "content-type": "audio/mpeg" } });
      }
      return new Response("not found", { status: 404 });
    },
  });
  state.url = `http://127.0.0.1:${server.port}`;
  state.stop = () => server.stop(true);
  return state;
}
const kokoroA = startFakeKokoro();
const kokoroB = startFakeKokoro();
afterAll(() => {
  kokoroA.stop();
  kokoroB.stop();
});

beforeEach(() => {
  for (const s of [speachesA, speachesB]) {
    s.mode = "ok";
    s.requests = [];
  }
  kokoroA.voices = [];
  kokoroB.voices = [];
});

const note = () => new Blob([new Uint8Array(512).fill(7)], { type: "audio/webm" });
const store = (env: Record<string, string | undefined> = {}) => new InstanceSettings(new Database(":memory:"), env);
/** A row put straight into the table, as if stored before the env var was set. */
const storeRow = (db: Database, key: string, value: unknown) =>
  db.run("INSERT INTO instance_settings (key, value, updatedAt, updatedBy) VALUES (?, ?, ?, ?)", [key, JSON.stringify(value), new Date().toISOString(), "test"]);

function sttOver(s: InstanceSettings): SttClient {
  return new SttClient({ baseUrl: () => s.get("sttUrl"), model: () => s.get("sttModel"), language: () => s.get("sttLanguage") });
}

function ttsOver(s: InstanceSettings, audioDir: string): TtsExecutor {
  return new TtsExecutor({ baseUrl: () => s.get("ttsUrl"), voice: () => s.get("ttsVoice"), audioDir, healthWaitMs: 0 });
}

describe("speech to text reads Settings per request", () => {
  test("defaults stay today's: speaches on 127.0.0.1:8000, faster-whisper small, language detected", () => {
    const c = sttOver(store());
    expect(c.baseUrl).toBe(DEFAULT_STT_URL);
    expect(c.model).toBe(DEFAULT_STT_MODEL);
    expect(c.language).toBeUndefined();
  });

  test("a changed URL, model and language are used on the next note, same client, no restart", async () => {
    const s = store();
    const c = sttOver(s);
    expect(s.set("sttUrl", speachesA.url, "owner").ok).toBe(true);
    await c.transcribe(note(), "a.webm");
    expect(speachesA.requests).toHaveLength(1);
    expect(speachesA.requests[0]).toMatchObject({ model: DEFAULT_STT_MODEL, language: null });

    expect(s.set("sttUrl", speachesB.url + "/", "owner").ok).toBe(true);
    expect(s.set("sttModel", "Systran/faster-whisper-base", "owner").ok).toBe(true);
    expect(s.set("sttLanguage", "de", "owner").ok).toBe(true);
    const t = await c.transcribe(note(), "b.webm");
    expect(t.model).toBe("Systran/faster-whisper-base");
    expect(speachesA.requests).toHaveLength(1);
    expect(speachesB.requests).toHaveLength(1);
    expect(speachesB.requests[0]).toMatchObject({ model: "Systran/faster-whisper-base", language: "de" });

    // Back to the default language: Whisper detects it again.
    expect(s.reset("sttLanguage").ok).toBe(true);
    await c.transcribe(note(), "c.webm");
    expect(speachesB.requests[1]!.language).toBeNull();
  });

  test("the env var still wins when set: a stored value is ignored and set is refused", async () => {
    const db = new Database(":memory:");
    const s = new InstanceSettings(db, { WISSEL_STT_URL: speachesA.url, WISSEL_STT_MODEL: "Systran/faster-whisper-tiny" });
    storeRow(db, "sttUrl", speachesB.url);
    expect(s.set("sttModel", "Systran/faster-whisper-base", "owner")).toEqual({ ok: false, status: 409, error: "set by WISSEL_STT_MODEL at start" });
    await sttOver(s).transcribe(note(), "a.webm");
    expect(speachesB.requests).toHaveLength(0);
    expect(speachesA.requests).toHaveLength(1);
    expect(speachesA.requests[0]!.model).toBe("Systran/faster-whisper-tiny");
  });
});

describe("text to speech reads Settings per request", () => {
  test("defaults stay today's: Kokoro on 127.0.0.1:8880, voice af_heart", () => {
    expect(ttsOver(store(), home).target()).toEqual({ baseUrl: DEFAULT_TTS_URL, voice: DEFAULT_TTS_VOICE });
  });

  test("a changed URL and voice are used on the next synthesis, same executor, no restart", async () => {
    const s = store();
    const tts = ttsOver(s, home);
    expect(s.set("ttsUrl", kokoroA.url, "owner").ok).toBe(true);
    expect((await tts.speak("one", join(home, "one.mp3"))).ok).toBe(true);
    expect(kokoroA.voices).toEqual([DEFAULT_TTS_VOICE]);

    expect(s.set("ttsUrl", kokoroB.url, "owner").ok).toBe(true);
    expect(s.set("ttsVoice", "bf_emma", "owner").ok).toBe(true);
    expect((await tts.speak("two", join(home, "two.mp3"))).ok).toBe(true);
    expect(kokoroA.voices).toEqual([DEFAULT_TTS_VOICE]);
    expect(kokoroB.voices).toEqual(["bf_emma"]);
  });

  test("the env var still wins when set: a stored value is ignored and set is refused", async () => {
    const db = new Database(":memory:");
    const s = new InstanceSettings(db, { WISSEL_TTS_URL: kokoroA.url, WISSEL_TTS_VOICE: "am_adam" });
    storeRow(db, "ttsUrl", kokoroB.url);
    expect(s.set("ttsVoice", "bf_emma", "owner")).toEqual({ ok: false, status: 409, error: "set by WISSEL_TTS_VOICE at start" });
    expect((await ttsOver(s, home).speak("hi", join(home, "env.mp3"))).ok).toBe(true);
    expect(kokoroB.voices).toEqual([]);
    expect(kokoroA.voices).toEqual(["am_adam"]);
  });
});

describe("through the server", () => {
  test("POST /voice and spoken replies use the settings the app was given, changed between requests", async () => {
    const board = new SqliteBoard();
    const settings = new InstanceSettings(board.db, {});
    settings.set("sttUrl", speachesA.url, "owner");
    const app = createApp(board, await Registry.load(), undefined, { instanceSettings: settings, audioDir: join(home, "app-audio"), conciergeHomeDir: home });
    const post = () => {
      const form = new FormData();
      form.append("file", new File([new Uint8Array(256)], "note.webm", { type: "audio/webm" }));
      return app(new Request("http://localhost/voice", { method: "POST", body: form }));
    };

    expect((await post()).status).toBe(200);
    expect(speachesA.requests).toHaveLength(1);

    settings.set("sttUrl", speachesB.url, "owner");
    settings.set("sttModel", "Systran/faster-whisper-base", "owner");
    expect((await post()).status).toBe(200);
    expect(speachesA.requests).toHaveLength(1);
    expect(speachesB.requests.map((r) => r.model)).toEqual(["Systran/faster-whisper-base"]);
  });
});
