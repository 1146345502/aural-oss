import { GoogleGenAI } from "@google/genai";
import { isUsableGeminiApiKey, pickTtsModel } from "./gemini-live-helpers";

const DEFAULT_VOICE = "Kore";

let client: GoogleGenAI | null = null;
let modelPromise: Promise<string> | null = null;

export function isGeminiTtsConfigured(): boolean {
  return isUsableGeminiApiKey(process.env.GEMINI_API_KEY);
}

function getClient(): GoogleGenAI {
  client ??= new GoogleGenAI({ apiKey: process.env.GEMINI_API_KEY!.trim() });
  return client;
}

/** Discover the TTS model from the account's model list; GEMINI_TTS_MODEL pins one. */
function resolveTtsModel(): Promise<string> {
  const override = process.env.GEMINI_TTS_MODEL?.trim();
  if (override) return Promise.resolve(override.replace(/^models\//, ""));
  modelPromise ??= (async () => {
    const models = [];
    for await (const model of await getClient().models.list()) models.push(model);
    const picked = pickTtsModel(models);
    if (!picked) {
      throw new Error("No Gemini TTS model is available to this API key. Set GEMINI_TTS_MODEL.");
    }
    return picked;
  })().catch((err) => {
    modelPromise = null;
    throw err;
  });
  return modelPromise;
}

export interface GeminiSpeech {
  audio: Buffer;
  /** "wav" is a complete WAV file; "pcm" is raw 16-bit little-endian mono samples. */
  format: "wav" | "pcm";
  sampleRate: number;
  model: string;
}

export async function synthesizeGeminiSpeech(
  text: string,
  signal?: AbortSignal,
): Promise<GeminiSpeech> {
  const model = await resolveTtsModel();
  const response = await getClient().models.generateContent({
    model,
    contents: [{ parts: [{ text }] }],
    config: {
      abortSignal: signal,
      responseModalities: ["AUDIO"],
      speechConfig: {
        voiceConfig: {
          prebuiltVoiceConfig: { voiceName: process.env.GEMINI_TTS_VOICE?.trim() || DEFAULT_VOICE },
        },
      },
    },
  });

  const inline = response.candidates?.[0]?.content?.parts?.find((p) => p.inlineData?.data)?.inlineData;
  if (!inline?.data) throw new Error("Gemini TTS returned no audio");
  const mime = inline.mimeType ?? "";
  const audio = Buffer.from(inline.data, "base64");
  if (/wav|wave/i.test(mime)) return { audio, format: "wav", sampleRate: 24000, model };
  const rate = Number(mime.match(/rate=(\d+)/)?.[1]) || 24000;
  return { audio, format: "pcm", sampleRate: rate, model };
}
