import assert from "node:assert/strict";
import test from "node:test";

import { isBrowserPlayableTtsContentType } from "../src/lib/voice/tts-content-type";

test("accepts the MP3 response Seed TTS returns for a WAV preference", () => {
  assert.equal(isBrowserPlayableTtsContentType("audio/mpeg"), true);
  assert.equal(isBrowserPlayableTtsContentType("audio/mp3; charset=binary"), true);
});

test("accepts browser-playable WAV variants", () => {
  assert.equal(isBrowserPlayableTtsContentType("audio/wav"), true);
  assert.equal(isBrowserPlayableTtsContentType("audio/x-wav"), true);
  assert.equal(isBrowserPlayableTtsContentType("audio/wave"), true);
});

test("rejects JSON errors and raw PCM", () => {
  assert.equal(isBrowserPlayableTtsContentType("application/json"), false);
  assert.equal(isBrowserPlayableTtsContentType("application/octet-stream"), false);
  assert.equal(isBrowserPlayableTtsContentType(""), false);
});

test("Gemini practice TTS wraps PCM in WAV and surfaces synthesis errors without a fallback", async () => {
  const envKeys = [
    "NEXT_PUBLIC_VOICE_RELAY_PRIMARY",
    "GEMINI_API_KEY",
    "GEMINI_TTS_MODEL",
  ] as const;
  const previous = new Map<string, string | undefined>();
  for (const key of envKeys) previous.set(key, process.env[key]);
  process.env.NEXT_PUBLIC_VOICE_RELAY_PRIMARY = "gemini";
  process.env.GEMINI_API_KEY = "AIzaSy-test-key-for-tts-smoke-check0001";
  process.env.GEMINI_TTS_MODEL = "gemini-3.1-flash-tts";

  const originalFetch = globalThis.fetch;
  const pcm = Buffer.from([0, 0, 1, 0, 2, 0, 3, 0]);
  let withAudio = true;
  globalThis.fetch = async (input) => {
    assert.match(String(input), /generateContent/);
    const parts = withAudio
      ? [{ inlineData: { mimeType: "audio/pcm;rate=24000", data: pcm.toString("base64") } }]
      : [];
    return Response.json({ candidates: [{ content: { parts } }] });
  };

  try {
    const { POST } = await import("../src/app/api/voice/tts-s2s/route");
    const request = () => new Request("http://localhost/api/voice/tts-s2s", {
      method: "POST",
      body: JSON.stringify({ text: "hello", language: "en" }),
    });

    const ok = await POST(request());
    assert.equal(ok.status, 200);
    assert.equal(ok.headers.get("content-type"), "audio/wav");
    const wav = Buffer.from(await ok.arrayBuffer());
    assert.equal(wav.toString("ascii", 0, 4), "RIFF");
    assert.equal(wav.toString("ascii", 8, 12), "WAVE");
    assert.equal(wav.readUInt32LE(24), 24000);
    assert.equal(wav.readUInt32LE(40), pcm.length);
    assert.deepEqual(wav.subarray(44), pcm);

    withAudio = false;
    const failed = await POST(request());
    assert.equal(failed.status, 502);
    const body = await failed.json() as { error?: string; fallback?: string };
    assert.match(body.error ?? "", /Gemini TTS failed.*no audio/);
    assert.equal(body.fallback, undefined);
  } finally {
    globalThis.fetch = originalFetch;
    for (const key of envKeys) {
      const value = previous.get(key);
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
});
