import {
  Behavior,
  EndSensitivity,
  type LiveConnectConfig,
  type LiveServerMessage,
  Modality,
  StartSensitivity,
} from "@google/genai";
import { SIGNAL_QUESTION_CHANGE_TOOL } from "./interview-voice-shared";

export const MIN_QUESTION_DWELL_MS = 15_000;
export const MIN_WORDS_BEFORE_TRANSITION = 20;
export const GEMINI_LIVE_INPUT_MIME = "audio/pcm;rate=16000";
export const MAX_INLINE_IMAGE_BYTES = 4 * 1024 * 1024;

const PLACEHOLDER_KEY = /^(?:your[-_ ]|changeme|change[-_]me|placeholder|replace|todo|xxx|<|example)|your[-_]?(?:api[-_]?)?key|^\.{3}$/i;

export function isUsableGeminiApiKey(key: string | undefined): key is string {
  const trimmed = key?.trim() ?? "";
  return trimmed.length >= 20 && !/\s/.test(trimmed) && !PLACEHOLDER_KEY.test(trimmed);
}

interface ModelSummary {
  name?: string;
  supportedActions?: string[];
}

function modelVersion(id: string): number[] {
  const match = id.match(/^gemini-(\d+(?:\.\d+)*)/);
  return match ? match[1].split(".").map(Number) : [];
}

function compareVersionDesc(a: string, b: string): number {
  const va = modelVersion(a);
  const vb = modelVersion(b);
  for (let i = 0; i < Math.max(va.length, vb.length); i++) {
    const diff = (vb[i] ?? 0) - (va[i] ?? 0);
    if (diff) return diff;
  }
  return a.localeCompare(b);
}

/**
 * Pick the Live model from the account's own model list instead of a baked-in
 * id: prefer the newest stable `gemini-X-live`, then other stable Live models,
 * then previews. Extended-thinking variants are never chosen automatically
 * because they add latency to every turn.
 */
export function pickLiveModel(models: ModelSummary[]): string | null {
  const ids = models
    .filter((m) => m.supportedActions?.some((a) => a.toLowerCase() === "bidigeneratecontent"))
    .map((m) => (m.name ?? "").replace(/^models\//, ""))
    .filter((id) => /live/i.test(id) && !/extended-thinking|translat/i.test(id));
  const tiers = [
    (id: string) => /^gemini-[\d.]+-live$/.test(id),
    (id: string) => !/preview|exp|audio-dialog/i.test(id),
    () => true,
  ];
  for (const inTier of tiers) {
    const match = ids.filter(inTier).sort(compareVersionDesc)[0];
    if (match) return match;
  }
  return null;
}

/** Newest stable Flash TTS model the account can use, preferring non-preview ids. */
export function pickTtsModel(models: ModelSummary[]): string | null {
  const ids = models
    .filter((m) => m.supportedActions?.some((a) => a.toLowerCase() === "generatecontent"))
    .map((m) => (m.name ?? "").replace(/^models\//, ""))
    .filter((id) => /-tts/i.test(id));
  const tiers = [
    (id: string) => /^gemini-[\d.]+-flash-tts$/.test(id),
    (id: string) => !/preview|exp/i.test(id),
    () => true,
  ];
  for (const inTier of tiers) {
    const match = ids.filter(inTier).sort(compareVersionDesc)[0];
    if (match) return match;
  }
  return null;
}

export function pcmRms(pcm: Buffer): number {
  const count = Math.floor(pcm.length / 2);
  if (!count) return 0;
  let sumSq = 0;
  for (let i = 0; i < count; i++) {
    const sample = pcm.readInt16LE(i * 2);
    sumSq += sample * sample;
  }
  return Math.sqrt(sumSq / count);
}

export function parseImageDataUrl(
  url: string,
): { mimeType: string; data: string } | null {
  const match = url.match(/^data:(image\/(?:png|jpeg|webp));base64,([A-Za-z0-9+/=]+)$/);
  if (!match || match[2].length * 0.75 > MAX_INLINE_IMAGE_BYTES) return null;
  return { mimeType: match[1], data: match[2] };
}

export type InitialRelayMessage =
  | { type: "mic_test" }
  | { type: "init"; context: Record<string, unknown> };

/** Only object frames can open a session; malformed frames never reach a handler. */
export function parseInitialRelayMessage(raw: string): InitialRelayMessage | null {
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch {
    return null;
  }
  if (typeof value !== "object" || value === null || Array.isArray(value)) return null;
  const msg = value as Record<string, unknown>;
  if (msg.type === "mic_test") return { type: "mic_test" };
  if (
    msg.type === "init" &&
    typeof msg.context === "object" &&
    msg.context !== null &&
    !Array.isArray(msg.context)
  ) {
    return { type: "init", context: msg.context as Record<string, unknown> };
  }
  return null;
}

/** A non-resumable update invalidates the cached handle for the next reconnect. */
export function nextResumeHandle(
  current: string | null,
  update: { resumable?: unknown; newHandle?: unknown } | undefined,
): string | null {
  if (!update) return current;
  if (update.resumable !== true) return null;
  return typeof update.newHandle === "string" && update.newHandle ? update.newHandle : current;
}

export interface GeminiLiveCallbacks {
  onmessage: (msg: LiveServerMessage) => void;
  onerror: (e: { message?: string }) => void;
  onclose: (e: { reason?: string; code?: number }) => void;
}

/**
 * Open a Live session, bounding both connect() and the setup acknowledgement.
 * The SDK can fire onerror/onclose before connect() settles, so failure races
 * the connect promise instead of relying on it to reject.
 */
export async function openLiveSession<S extends { close(): void }>(
  open: (callbacks: GeminiLiveCallbacks) => Promise<S>,
  handlers: {
    onMessage: (msg: LiveServerMessage) => void;
    onClose: (reason: string) => void;
    describeError: (value: unknown) => string;
    timeoutMs: number;
  },
): Promise<S> {
  let setupDone = false;
  let finished = false;
  let failed = false;
  let failureError: Error | null = null;
  let resolveSetup!: () => void;
  let rejectFailure!: (err: Error) => void;
  const setup = new Promise<void>((resolve) => { resolveSetup = resolve; });
  const failure = new Promise<never>((_, reject) => { rejectFailure = reject; });
  failure.catch(() => {});
  const fail = (err: Error) => {
    if (failed || finished) return;
    failed = true;
    failureError = err;
    rejectFailure(err);
  };
  const timer = setTimeout(() => fail(new Error("Gemini Live setup timed out")), handlers.timeoutMs);

  let session: S | null = null;
  let sessionClosed = false;
  const closeSession = (opened: S) => {
    if (sessionClosed) return;
    sessionClosed = true;
    try { opened.close(); } catch { /* already closed */ }
  };
  const callbacks: GeminiLiveCallbacks = {
    onmessage: (msg) => {
      if (failed) return;
      if (!setupDone) {
        if (msg.setupComplete) {
          setupDone = true;
          resolveSetup();
        }
        return;
      }
      handlers.onMessage(msg);
    },
    onerror: (e) => {
      if (failed || finished) return;
      fail(new Error(handlers.describeError(e?.message) || "websocket error"));
    },
    onclose: (e) => {
      if (failed) return;
      const reason = handlers.describeError(e?.reason) || `code ${e?.code ?? "unknown"}`;
      if (!setupDone) fail(new Error(`closed before setup: ${reason}`));
      else handlers.onClose(reason);
    },
  };

  try {
    const connecting = Promise.resolve().then(() => open(callbacks));
    // A session delivered after failure must be closed rather than leaked.
    void connecting.then((opened) => {
      if (failed) closeSession(opened);
    }, () => {});
    session = await Promise.race([connecting, failure]);
    if (failed) {
      closeSession(session);
      throw failureError ?? new Error("Gemini Live setup failed");
    }
    await Promise.race([setup, failure]);
    finished = true;
    return session;
  } catch (err) {
    finished = true;
    if (session) closeSession(session);
    throw err;
  } finally {
    clearTimeout(timer);
  }
}

export function countWords(text: string): number {
  return text.trim().split(/\s+/).filter(Boolean).length;
}

export interface QuestionChangeInput {
  currentIndex: number;
  totalQuestions: number;
  requestedIndex: number | undefined;
  userRequested: boolean;
  userHasSpoken: boolean;
  dwellMs: number;
  wordsThisQuestion: number;
  questionText: (index: number) => string | undefined;
}

export type QuestionChangeDecision =
  | { action: "stay"; result: string }
  | { action: "reject"; result: string }
  | { action: "end"; result: string }
  | { action: "move"; target: number; result: string };

/**
 * Server-side guard for the model's signal_question_change call. The model can
 * call it too eagerly (after a greeting, or one vague sentence), so forward
 * moves need a spoken answer and some dwell time. Backward moves and explicit
 * participant requests skip the word guard only.
 */
export function evaluateQuestionChange(input: QuestionChangeInput): QuestionChangeDecision {
  const {
    currentIndex, totalQuestions, userRequested, userHasSpoken, dwellMs,
    wordsThisQuestion, questionText,
  } = input;
  const target = Number.isInteger(input.requestedIndex)
    ? (input.requestedIndex as number)
    : currentIndex + 1;

  if (target < 0 || target > totalQuestions) {
    return {
      action: "reject",
      result: `Rejected: question index ${target} is out of range (valid: 0-${totalQuestions}). Continue question ${currentIndex + 1}.`,
    };
  }
  if (target === currentIndex) {
    return {
      action: "stay",
      result: `You are already on question ${target + 1}. Continue the conversation naturally - do NOT call signal_question_change again unless the participant is ready for a different question.`,
    };
  }

  const needsWordGuard = target > currentIndex && target < totalQuestions && !userRequested;
  if (
    target < totalQuestions &&
    (!userHasSpoken ||
      dwellMs < MIN_QUESTION_DWELL_MS ||
      (needsWordGuard && wordsThisQuestion < MIN_WORDS_BEFORE_TRANSITION))
  ) {
    const reason = !userHasSpoken
      ? "the participant has not spoken yet"
      : needsWordGuard && wordsThisQuestion < MIN_WORDS_BEFORE_TRANSITION
        ? `only ${wordsThisQuestion} word(s) from participant (minimum ${MIN_WORDS_BEFORE_TRANSITION})`
        : `only ${Math.round(dwellMs / 1000)}s on this question (minimum ${MIN_QUESTION_DWELL_MS / 1000}s)`;
    return {
      action: "reject",
      result: `Rejected: ${reason}. You MUST continue discussing question ${currentIndex + 1} and wait for a substantive response before calling signal_question_change. Do NOT verbally say you are moving to another question - the transition was blocked.`,
    };
  }

  if (target >= totalQuestions) {
    return { action: "end", result: "Interview is now complete. Please give a brief farewell." };
  }
  return {
    action: "move",
    target,
    result: `Moved to question ${target + 1}: "${questionText(target) ?? ""}". If you have not yet asked it aloud, transition naturally and ask it now. If you already asked it, do NOT repeat it; wait for the participant.`,
  };
}

export interface LiveConfigOptions {
  systemInstruction: string;
  voice?: string;
  resumeHandle?: string | null;
  withTools: boolean;
  silenceDurationMs: number;
}

export function buildLiveConfig(options: LiveConfigOptions): LiveConnectConfig {
  const { parameters, ...declaration } = SIGNAL_QUESTION_CHANGE_TOOL;
  return {
    responseModalities: [Modality.AUDIO],
    systemInstruction: options.systemInstruction,
    inputAudioTranscription: {},
    outputAudioTranscription: {},
    ...(options.voice
      ? { speechConfig: { voiceConfig: { prebuiltVoiceConfig: { voiceName: options.voice } } } }
      : {}),
    realtimeInputConfig: {
      automaticActivityDetection: {
        startOfSpeechSensitivity: StartSensitivity.START_SENSITIVITY_LOW,
        endOfSpeechSensitivity: EndSensitivity.END_SENSITIVITY_LOW,
        silenceDurationMs: options.silenceDurationMs,
      },
    },
    sessionResumption: options.resumeHandle ? { handle: options.resumeHandle } : {},
    contextWindowCompression: { slidingWindow: {} },
    ...(options.withTools
      ? {
          tools: [{
            functionDeclarations: [{
              ...declaration,
              parametersJsonSchema: parameters,
              behavior: Behavior.BLOCKING,
            }],
          }],
        }
      : {}),
  };
}
