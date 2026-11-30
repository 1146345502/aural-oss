/**
 * Voice relay backed by the Gemini Live API (cloud speech-to-speech).
 *
 * Browser <-> this relay <-> Gemini Live (@google/genai)
 *
 * Speaks the same browser protocol as server/openai-voice-relay.ts, so the
 * existing interview client works unchanged. The API key never leaves this
 * process. Select it explicitly with NEXT_PUBLIC_VOICE_RELAY_PRIMARY=gemini;
 * it is not a failover target for the local relays.
 *
 * Run:  npm run dev:gemini-live
 */

import { config } from "dotenv";
import { type FunctionCall, GoogleGenAI, type LiveServerMessage, type Session } from "@google/genai";
import { WebSocket, WebSocketServer } from "ws";
import { createLogger } from "../src/lib/logger";
import {
  buildLiveConfig,
  countWords,
  evaluateQuestionChange,
  GEMINI_LIVE_INPUT_MIME,
  isUsableGeminiApiKey,
  nextResumeHandle,
  openLiveSession,
  parseImageDataUrl,
  parseInitialRelayMessage,
  pcmRms,
  pickLiveModel,
} from "./gemini-live-helpers";
import {
  buildSystemPrompt,
  type InterviewContext,
  isChineseInterview,
  isFastNextRequest,
  isFastPrevRequest,
  isUserPrevRequest,
  isUserSkipRequest,
  looksLikeFarewell,
} from "./interview-voice-shared";
import {
  DEFAULT_TTS_BARGE_IN_MIN_AUDIO_MS,
  shouldAllowTtsBargeIn,
} from "./openai-voice-relay-helpers";

const log = createLogger("gemini-live-relay");

// Shell environment wins so isolated launches can override ports.
config({ path: ".env.local" });
config({ path: ".env" });

// ── Configuration ───────────────────────────────────────────────────

const RELAY_PORT = Number(process.env.GEMINI_LIVE_RELAY_PORT) || 8768;
const RELAY_HOST = process.env.GEMINI_LIVE_RELAY_HOST || "127.0.0.1";
const MAX_SESSIONS = Number(process.env.GEMINI_LIVE_MAX_SESSIONS) || 4;
const VOICE = process.env.GEMINI_LIVE_VOICE?.trim() || undefined;
const SILENCE_MS = Number(process.env.GEMINI_LIVE_SILENCE_MS) || 1200;
const API_KEY = process.env.GEMINI_API_KEY?.trim();

const TTS_ECHO_COOLDOWN_MS = 1500;
const TTS_BARGE_IN_RMS = 2400;
const TTS_BARGE_IN_FRAME_COUNT = 3;
const USER_TURN_FLUSH_MS = 2500;
const SETUP_TIMEOUT_MS = 10_000;
const MAX_RECONNECTS = 3;
const MAX_HISTORY_ENTRIES = 30;
const MAX_HISTORY_CHARS = 600;
const MAX_QUESTIONS = 100;

function redact(value: unknown): string {
  let text = value instanceof Error ? value.message : String(value ?? "");
  if (API_KEY) text = text.split(API_KEY).join("[redacted]");
  return text.replace(/([?&]key=)[^&\s]+/gi, "$1[redacted]").replace(/AIza[\w-]{20,}/g, "[redacted]");
}

if (!isUsableGeminiApiKey(API_KEY)) {
  log.error(
    "GEMINI_API_KEY is missing or still a placeholder. Set a real Gemini API key " +
      "(Google AI Studio, billing is separate from Google AI Pro) in .env.local.",
  );
  process.exit(1);
}

process.on("unhandledRejection", (reason) => {
  log.error("Unhandled rejection:", redact(reason));
});

const ai = new GoogleGenAI({ apiKey: API_KEY });

async function resolveModel(): Promise<string> {
  const override = process.env.GEMINI_LIVE_MODEL?.trim();
  if (override) return override.replace(/^models\//, "");
  const models = [];
  for await (const model of await ai.models.list()) models.push(model);
  const picked = pickLiveModel(models);
  if (!picked) {
    throw new Error(
      "No Live-capable model (bidiGenerateContent) is available to this API key. " +
        "Set GEMINI_LIVE_MODEL explicitly.",
    );
  }
  return picked;
}

// ── Relay server ────────────────────────────────────────────────────

let MODEL = "";
let activeSessions = 0;

async function main() {
  MODEL = await resolveModel();
  const wss = new WebSocketServer({ port: RELAY_PORT, host: RELAY_HOST });
  log.info(`Gemini Live relay listening on ws://${RELAY_HOST}:${RELAY_PORT} (model: ${MODEL}, voice: ${VOICE ?? "model default"})`);

  wss.on("connection", (browserWs) => {
    const timeout = setTimeout(() => {
      log.error("No init message received within 10s");
      browserWs.close();
    }, 10_000);

    const handler = (data: Buffer) => {
      const msg = parseInitialRelayMessage(data.toString());
      if (!msg) return;
      clearTimeout(timeout);
      browserWs.removeListener("message", handler);

      if (activeSessions >= MAX_SESSIONS) {
        browserWs.send(JSON.stringify({ type: "error", message: "Gemini Live relay is at capacity" }));
        browserWs.close();
        return;
      }
      activeSessions++;
      browserWs.once("close", () => { activeSessions--; });

      const run = msg.type === "mic_test"
        ? handleMicTest(browserWs)
        : handleInterview(browserWs, msg.context as unknown as InterviewContext);
      run.catch((err) => {
        log.error("Session crashed:", redact(err));
        if (browserWs.readyState === WebSocket.OPEN) {
          browserWs.send(JSON.stringify({ type: "error", message: `Gemini Live connection failed: ${redact(err)}` }));
          browserWs.close();
        }
      });
    };
    browserWs.on("message", handler);
    browserWs.once("close", () => clearTimeout(timeout));
  });
}

/** Open a Live session and resolve once the server confirms setup. */
function connectLive(
  liveConfig: ReturnType<typeof buildLiveConfig>,
  onMessage: (msg: LiveServerMessage) => void,
  onClose: (reason: string) => void,
): Promise<Session> {
  return openLiveSession(
    (callbacks) => ai.live.connect({ model: MODEL, config: liveConfig, callbacks }),
    {
      onMessage,
      onClose,
      describeError: redact,
      timeoutMs: SETUP_TIMEOUT_MS,
    },
  );
}

// ── Mic test (ASR only) ─────────────────────────────────────────────

async function handleMicTest(browserWs: WebSocket) {
  log.info("Mic test mode");
  let session: Session | null = null;
  let transcript = "";
  let closed = false;

  const autoTimeout = setTimeout(() => {
    if (browserWs.readyState === WebSocket.OPEN) browserWs.send(JSON.stringify({ type: "timeout" }));
    cleanup();
  }, 10 * 60 * 1000);

  function cleanup() {
    closed = true;
    clearTimeout(autoTimeout);
    try { session?.close(); } catch { /* already closed */ }
    session = null;
  }
  browserWs.on("close", cleanup);

  const send = (msg: Record<string, unknown>) => {
    if (browserWs.readyState === WebSocket.OPEN) browserWs.send(JSON.stringify(msg));
  };
  const endUtterance = () => {
    const text = transcript.trim();
    transcript = "";
    if (text) send({ type: "asr_ended", text });
  };

  session = await connectLive(
    buildLiveConfig({
      systemInstruction: "You are a silent transcription endpoint. Never answer or speak; the user's words are only being transcribed.",
      withTools: false,
      silenceDurationMs: SILENCE_MS,
    }),
    (msg) => {
      const sc = msg.serverContent;
      if (sc?.inputTranscription?.text) {
        transcript += sc.inputTranscription.text;
        send({ type: "asr", data: { results: [{ text: transcript.trim() }] } });
      }
      // Any model output means the participant's utterance is over.
      if (sc?.modelTurn || sc?.outputTranscription || sc?.turnComplete || sc?.generationComplete) endUtterance();
    },
    () => {
      if (closed) return;
      send({ type: "disconnected" });
      // The browser connector recovers on socket close; a JSON notice alone
      // would leave a ready mic test attached to a dead upstream session.
      cleanup();
      browserWs.close();
    },
  );

  if (closed) {
    cleanup();
    return;
  }
  send({ type: "ready" });
  browserWs.on("message", (data) => {
    try {
      const msg = JSON.parse(data.toString());
      if (msg.type !== "audio" || !msg.data || !session) return;
      session.sendRealtimeInput({
        audio: { data: Buffer.from(msg.data, "hex").toString("base64"), mimeType: GEMINI_LIVE_INPUT_MIME },
      });
    } catch { /* ignore malformed frames */ }
  });
}

// ── Interview ───────────────────────────────────────────────────────

async function handleInterview(browserWs: WebSocket, ctx: InterviewContext) {
  if (!Array.isArray(ctx.questions) || ctx.questions.length === 0 || ctx.questions.length > MAX_QUESTIONS) {
    throw new Error("Interview context has no valid questions");
  }
  ctx.language = typeof ctx.language === "string" && ctx.language ? ctx.language : "en";
  ctx.followUpDepth = typeof ctx.followUpDepth === "string" ? ctx.followUpDepth : "MODERATE";
  const sortedQuestions = ctx.questions.sort((a, b) => a.order - b.order);
  const isZh = isChineseInterview(ctx);

  let currentQuestionIndex = Math.min(
    Math.max(Number(ctx.startQuestionIndex) || 0, 0),
    sortedQuestions.length - 1,
  );
  let questionEnteredAt = Date.now();
  let userWordsThisQuestion = 0;
  let userHasSpoken = false;

  let session: Session | null = null;
  let serial = 0;
  let resumeHandle: string | null = null;
  let reconnecting = false;
  let browserClosed = false;

  let userBuffer = "";
  let userFlushTimer: ReturnType<typeof setTimeout> | null = null;
  let modelText = "";
  let pendingTtsText: string[] = [];
  let audioBytesThisTurn = 0;
  let audioStarted = false;
  let lastTtsAudioTime = 0;
  let audioStartedAt = 0;
  let bargeInFrames = 0;
  let isTransitioning = false;
  let transitionTimer: ReturnType<typeof setTimeout> | null = null;
  let interviewDone = false;
  let pendingInterviewComplete = false;
  let completeTimer: ReturnType<typeof setTimeout> | null = null;
  let greetingRetries = 0;
  const history: Array<{ role: "user" | "assistant"; text: string }> = [];

  const send = (msg: Record<string, unknown>) => {
    if (browserWs.readyState === WebSocket.OPEN) browserWs.send(JSON.stringify(msg));
  };

  function pushHistory(role: "user" | "assistant", text: string) {
    const trimmed = text.trim();
    if (!trimmed) return;
    history.push({ role, text: trimmed.slice(0, MAX_HISTORY_CHARS) });
    while (history.length > MAX_HISTORY_ENTRIES) history.shift();
  }

  function systemInstruction(withHistory: boolean): string {
    const base = buildSystemPrompt(ctx, currentQuestionIndex);
    if (!withHistory || history.length === 0) return base;
    const transcript = history
      .map((h) => `${h.role === "user" ? "Participant" : "Interviewer"}: ${h.text}`)
      .join("\n");
    return `${base}\n\n## Conversation so far\nThe connection was interrupted and restored. You are on question ${currentQuestionIndex + 1}. Continue naturally from here; do NOT greet or re-introduce yourself.\n${transcript}`;
  }

  function sendText(text: string) {
    try {
      session?.sendRealtimeInput({ text });
    } catch (err) {
      log.warn("Failed to send text to Gemini Live:", redact(err));
    }
  }

  function resetModelTurn() {
    modelText = "";
    pendingTtsText = [];
    audioBytesThisTurn = 0;
    audioStarted = false;
    audioStartedAt = 0;
  }

  // ── User transcript ──

  function commitUserTurn(): string {
    if (userFlushTimer) { clearTimeout(userFlushTimer); userFlushTimer = null; }
    const text = userBuffer.trim();
    userBuffer = "";
    if (!text) return "";
    userHasSpoken = true;
    userWordsThisQuestion += countWords(text);
    pushHistory("user", text);
    send({ type: "asr_ended", text });
    log.info(`Committed user turn (${text.length} chars)`);
    log.debug(`User: ${JSON.stringify(text)}`);
    tryHandleExplicitUserNavigation(text);
    return text;
  }

  function onUserTranscript(chunk: string) {
    userBuffer += chunk;
    send({ type: "asr", data: { results: [{ text: userBuffer.trim() }] } });
    if (userFlushTimer) clearTimeout(userFlushTimer);
    userFlushTimer = setTimeout(() => { userFlushTimer = null; commitUserTurn(); }, USER_TURN_FLUSH_MS);
  }

  // ── Model output ──

  function onModelAudio(base64: string) {
    commitUserTurn();
    if (isTransitioning) return;
    const pcm = Buffer.from(base64, "base64");
    if (!audioStarted) {
      audioStarted = true;
      audioStartedAt = Date.now();
      for (const t of pendingTtsText) send({ type: "tts_text", data: { text: t } });
      pendingTtsText = [];
    }
    lastTtsAudioTime = Date.now();
    audioBytesThisTurn += pcm.length;
    if (browserWs.readyState === WebSocket.OPEN) browserWs.send(pcm, { binary: true });
  }

  function onModelTranscript(chunk: string) {
    commitUserTurn();
    if (isTransitioning) return;
    modelText += chunk;
    if (audioStarted) send({ type: "tts_text", data: { text: chunk } });
    else pendingTtsText.push(chunk);
  }

  function onInterrupted() {
    log.debug("Model turn interrupted");
    resetModelTurn();
    send({ type: "interrupt" });
  }

  function onTurnComplete() {
    commitUserTurn();
    const heardAudio = audioBytesThisTurn > 0;
    const text = modelText.trim();
    resetModelTurn();

    if (!heardAudio) {
      // Greeting that produced no audio is retried; other empty turns are
      // normal (e.g. the model finished a tool-call-only turn).
      if (!userHasSpoken && !interviewDone && greetingRetries < 2 && session) {
        greetingRetries++;
        log.warn(`Greeting produced no audio - retrying (${greetingRetries}/2)`);
        sendGreeting();
      }
      return;
    }

    if (text) pushHistory("assistant", text);
    send({ type: "tts_ended" });

    if (
      !pendingInterviewComplete &&
      !interviewDone &&
      currentQuestionIndex >= sortedQuestions.length - 1 &&
      text &&
      looksLikeFarewell(text, isZh)
    ) {
      interviewDone = true;
      pendingInterviewComplete = true;
      log.warn("Inferred interview completion from farewell text on final question");
    }
    if (pendingInterviewComplete) markInterviewComplete("farewell finished");
  }

  function beginInterviewEnd(reason: string) {
    if (interviewDone) return;
    interviewDone = true;
    pendingInterviewComplete = true;
    log.info(`Interview ending (${reason}) - waiting for farewell`);
    completeTimer = setTimeout(() => markInterviewComplete("timeout fallback"), 15_000);
  }

  function markInterviewComplete(reason: string) {
    if (!pendingInterviewComplete) return;
    pendingInterviewComplete = false;
    if (completeTimer) { clearTimeout(completeTimer); completeTimer = null; }
    send({ type: "interview_complete" });
    log.info(`Interview complete (${reason})`);
  }

  // ── Question changes ──

  function enterQuestion(index: number, auto: boolean) {
    currentQuestionIndex = index;
    questionEnteredAt = Date.now();
    userWordsThisQuestion = 0;
    pushHistory("user", `[Moved to question ${index + 1}: "${sortedQuestions[index]?.text}"]`);
    send({
      type: "question_change",
      questionIndex: index,
      totalQuestions: sortedQuestions.length,
      ...(auto ? { auto: true } : {}),
    });
  }

  function handleToolCall(calls: FunctionCall[] | undefined) {
    const responses = [];
    for (const call of calls ?? []) {
      if (call.name !== "signal_question_change") {
        responses.push({ id: call.id, name: call.name, response: { error: "Unknown function" } });
        continue;
      }
      const args = (call.args ?? {}) as { questionIndex?: unknown; userRequested?: unknown };
      const decision = evaluateQuestionChange({
        currentIndex: currentQuestionIndex,
        totalQuestions: sortedQuestions.length,
        requestedIndex: typeof args.questionIndex === "number" ? args.questionIndex : undefined,
        userRequested: args.userRequested === true,
        userHasSpoken,
        dwellMs: Date.now() - questionEnteredAt,
        wordsThisQuestion: userWordsThisQuestion,
        questionText: (i) => sortedQuestions[i]?.text,
      });
      log.info(`signal_question_change -> ${decision.action}`);

      if (decision.action === "end") {
        beginInterviewEnd("model signal");
      } else if (decision.action === "move") {
        send({ type: "transitioning", auto: true, direction: decision.target > currentQuestionIndex ? "next" : "previous" });
        enterQuestion(decision.target, true);
      }
      responses.push({ id: call.id, name: call.name, response: { output: decision.result } });
    }
    if (responses.length === 0) return;
    try {
      session?.sendToolResponse({ functionResponses: responses });
    } catch (err) {
      log.warn("Failed to send tool response:", redact(err));
    }
  }

  function requestTransition(target: number, label: string, reason: "button" | "user_request" = "button") {
    if (transitionTimer) clearTimeout(transitionTimer);
    resetModelTurn();
    isTransitioning = true;
    send({ type: "transitioning", direction: target > currentQuestionIndex ? "next" : "previous" });

    transitionTimer = setTimeout(() => {
      transitionTimer = null;
      isTransitioning = false;
      if (target === currentQuestionIndex) return;
      if (target >= sortedQuestions.length) {
        beginInterviewEnd("navigation");
        sendText("[SYSTEM] The participant ended the interview. Give a brief farewell now.");
        return;
      }
      enterQuestion(target, false);
      const questionText = sortedQuestions[target]?.text;
      sendText(
        reason === "user_request"
          ? `[SYSTEM] The participant explicitly asked to go ${label.toLowerCase()}. We are now on question ${target + 1}: "${questionText}". Briefly acknowledge the transition and introduce this question now.`
          : `[SYSTEM] The participant clicked "${label}". We are now on question ${target + 1}: "${questionText}". Briefly introduce this question now.`,
      );
    }, 500);
  }

  function tryHandleExplicitUserNavigation(text: string): boolean {
    const userText = text.trim();
    if (!userText || isTransitioning || interviewDone) return false;

    if (isFastPrevRequest(userText) || isUserPrevRequest(userText)) {
      if (currentQuestionIndex <= 0) return false;
      requestTransition(currentQuestionIndex - 1, "Previous Question", "user_request");
      return true;
    }
    if (isFastNextRequest(userText) || isUserSkipRequest(userText)) {
      requestTransition(Math.min(currentQuestionIndex + 1, sortedQuestions.length), "Next Question", "user_request");
      return true;
    }
    return false;
  }

  // ── Upstream session ──

  function onServerMessage(thisSerial: number, msg: LiveServerMessage) {
    if (thisSerial !== serial) return;

    resumeHandle = nextResumeHandle(resumeHandle, msg.sessionResumptionUpdate);

    if (msg.goAway) {
      log.info(`Gemini Live goAway (time left: ${msg.goAway.timeLeft ?? "unknown"}) - reconnecting`);
      void reconnect("goAway");
      return;
    }
    if (msg.toolCall) handleToolCall(msg.toolCall.functionCalls);

    const sc = msg.serverContent;
    if (!sc) return;
    if (sc.inputTranscription?.text) onUserTranscript(sc.inputTranscription.text);
    if (sc.interrupted) onInterrupted();
    for (const part of sc.modelTurn?.parts ?? []) {
      if (part.inlineData?.data && /^audio\//.test(part.inlineData.mimeType ?? "audio/")) {
        onModelAudio(part.inlineData.data);
      }
    }
    if (sc.outputTranscription?.text) onModelTranscript(sc.outputTranscription.text);
    if (sc.turnComplete) onTurnComplete();
  }

  async function openSession(withHistory: boolean): Promise<Session> {
    const thisSerial = ++serial;
    const opened = await connectLive(
      buildLiveConfig({
        systemInstruction: systemInstruction(withHistory),
        voice: VOICE,
        resumeHandle,
        withTools: true,
        silenceDurationMs: SILENCE_MS,
      }),
      (msg) => onServerMessage(thisSerial, msg),
      (reason) => {
        if (thisSerial !== serial || browserClosed) return;
        log.warn(`Gemini Live closed: ${reason}`);
        void reconnect(reason);
      },
    );
    if (thisSerial !== serial) {
      try { opened.close(); } catch { /* superseded */ }
    }
    return opened;
  }

  async function reconnect(reason: string) {
    if (reconnecting || browserClosed) return;
    reconnecting = true;
    send({ type: "session_reconnecting" });
    const previous = session;
    session = null;
    resetModelTurn();
    serial++;
    try { previous?.close(); } catch { /* already closed */ }

    for (let attempt = 1; attempt <= MAX_RECONNECTS && !browserClosed; attempt++) {
      try {
        session = await openSession(!resumeHandle);
        reconnecting = false;
        send({ type: "session_reconnected" });
        log.info(`Reconnected to Gemini Live (${reason}, attempt ${attempt}${resumeHandle ? ", resumed" : ", fresh"})`);
        return;
      } catch (err) {
        log.warn(`Reconnect attempt ${attempt} failed:`, redact(err));
        // A stale handle must not block a fresh session seeded from history.
        resumeHandle = null;
        await new Promise((r) => setTimeout(r, 1000 * attempt));
      }
    }
    reconnecting = false;
    if (!browserClosed) {
      send({ type: "disconnected" });
      browserWs.close();
    }
  }

  function sendGreeting() {
    sendText(
      currentQuestionIndex > 0
        ? `[SYSTEM] The participant is returning to the interview. Continue from question ${currentQuestionIndex + 1}.`
        : "[SYSTEM] The participant has just joined. Please greet them and begin with question 1.",
    );
  }

  browserWs.on("close", () => {
    log.info("Browser disconnected");
    browserClosed = true;
    serial++;
    if (userFlushTimer) clearTimeout(userFlushTimer);
    if (transitionTimer) clearTimeout(transitionTimer);
    if (completeTimer) clearTimeout(completeTimer);
    try { session?.close(); } catch { /* already closed */ }
    session = null;
  });
  browserWs.on("error", (err) => log.error("Browser WS error:", err.message));

  session = await openSession(false);
  if (browserClosed) {
    try { session.close(); } catch { /* already closed */ }
    session = null;
    return;
  }
  log.info(`Interview: "${ctx.title}" (${sortedQuestions.length} questions, lang=${ctx.language}, startQ=${currentQuestionIndex})`);
  send({ type: "ready", sessionId: "gemini-live-session" });
  send({ type: "question_change", questionIndex: currentQuestionIndex, totalQuestions: sortedQuestions.length });

  // Let the browser finish creating its AudioContext before audio arrives.
  await new Promise((r) => setTimeout(r, 1_500));
  if (!browserClosed) sendGreeting();

  // ── Browser -> Gemini Live ──

  browserWs.on("message", (data) => {
    try {
      const msg = JSON.parse(data.toString());

      if (msg.type === "next_question") {
        const next = Math.min(currentQuestionIndex + 1, sortedQuestions.length);
        if (next !== currentQuestionIndex) requestTransition(next, "Next Question");
        return;
      }
      if (msg.type === "prev_question") {
        const prev = Math.max(currentQuestionIndex - 1, 0);
        if (prev !== currentQuestionIndex) requestTransition(prev, "Previous Question");
        return;
      }
      if (msg.type === "ping") {
        send({ type: "pong" });
        return;
      }
      if (reconnecting || !session) return;

      if (msg.type === "audio" && typeof msg.data === "string") {
        if (isTransitioning) return;
        forwardAudio(Buffer.from(msg.data, "hex"));
      } else if (msg.type === "text_input" && typeof msg.content === "string") {
        const text = msg.content.trim();
        if (!text) return;
        userHasSpoken = true;
        userWordsThisQuestion += countWords(text);
        pushHistory("user", text);
        if (tryHandleExplicitUserNavigation(text)) return;
        resetModelTurn();
        send({ type: "interrupt" });
        sendText(text);
      } else if (msg.type === "code_update" && typeof msg.content === "string" && msg.content) {
        const language = typeof msg.language === "string" ? msg.language.slice(0, 32) : "plaintext";
        // turnComplete:false adds context without triggering a spoken reply.
        session.sendClientContent({
          turns: [{
            role: "user",
            parts: [{ text: `[CODE_UPDATE] The participant's current code (${language}):\n\`\`\`${language}\n${msg.content}\n\`\`\`` }],
          }],
          turnComplete: false,
        });
      } else if (msg.type === "whiteboard_update" && typeof msg.imageDataUrl === "string") {
        const image = parseImageDataUrl(msg.imageDataUrl);
        if (image) {
          session.sendRealtimeInput({ video: { data: image.data, mimeType: image.mimeType } });
          log.info("Whiteboard image sent to Gemini Live");
        }
      } else if (msg.type === "text" && typeof msg.content === "string" && msg.content) {
        sendText(`[SYSTEM] Please say the following aloud: ${msg.content}`);
      }
    } catch (err) {
      log.error("Error handling browser message:", redact(err));
    }
  });

  function forwardAudio(pcm16k: Buffer) {
    const nowMs = Date.now();
    const rms = pcmRms(pcm16k);
    const inEchoCooldown = nowMs - lastTtsAudioTime < TTS_ECHO_COOLDOWN_MS;
    const modelIsSpeaking = audioStarted;

    bargeInFrames =
      inEchoCooldown &&
      modelIsSpeaking &&
      nowMs - audioStartedAt >= DEFAULT_TTS_BARGE_IN_MIN_AUDIO_MS &&
      rms >= TTS_BARGE_IN_RMS
        ? bargeInFrames + 1
        : 0;
    const allowBargeIn = shouldAllowTtsBargeIn({
      inEchoCooldown,
      modelIsSpeaking,
      responseAudioStarted: audioStarted,
      ttsAudioStartedAt: audioStartedAt,
      nowMs,
      responseTtsBytes: audioBytesThisTurn,
      rms,
      thresholdRms: TTS_BARGE_IN_RMS,
      consecutiveFrames: bargeInFrames,
      thresholdFrames: TTS_BARGE_IN_FRAME_COUNT,
    });

    if (allowBargeIn) {
      log.info(`Allowing TTS barge-in (rms=${Math.round(rms)})`);
      bargeInFrames = 0;
      lastTtsAudioTime = 0;
      resetModelTurn();
      send({ type: "interrupt" });
    }
    if (inEchoCooldown && !allowBargeIn) return;

    try {
      session?.sendRealtimeInput({
        audio: { data: pcm16k.toString("base64"), mimeType: GEMINI_LIVE_INPUT_MIME },
      });
    } catch {
      // Socket is mid-reconnect; the dropped frame is not worth a log line per 16ms.
    }
  }
}

main().catch((err) => {
  log.error("Gemini Live relay failed to start:", redact(err));
  process.exit(1);
});
