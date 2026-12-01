import assert from "node:assert/strict";
import test from "node:test";

import {
  buildLiveConfig,
  evaluateQuestionChange,
  type GeminiLiveCallbacks,
  isUsableGeminiApiKey,
  nextResumeHandle,
  openLiveSession,
  parseImageDataUrl,
  parseInitialRelayMessage,
  pcmRms,
  pickLiveModel,
  pickTtsModel,
  type QuestionChangeInput,
} from "../server/gemini-live-helpers";
import {
  MIN_QUESTION_DWELL_MS,
  prematureTransitionReason,
} from "../server/interview-voice-shared";

const live = ["bidiGenerateContent"];

test("pickLiveModel prefers the newest stable Live model and skips extended thinking", () => {
  const picked = pickLiveModel([
    { name: "models/gemini-3.1-flash-live-preview", supportedActions: live },
    { name: "models/gemini-3.8-live", supportedActions: live },
    { name: "models/gemini-3.10-live", supportedActions: live },
    { name: "models/gemini-3.8-live-extended-thinking", supportedActions: live },
    { name: "models/gemini-3.8-flash", supportedActions: ["generateContent"] },
  ]);
  assert.equal(picked, "gemini-3.10-live");
});

test("pickLiveModel falls back to previews and returns null when nothing supports Live", () => {
  assert.equal(
    pickLiveModel([{ name: "models/gemini-3.1-flash-live-preview", supportedActions: live }]),
    "gemini-3.1-flash-live-preview",
  );
  assert.equal(
    pickLiveModel([{ name: "models/gemini-3.8-flash", supportedActions: ["generateContent"] }]),
    null,
  );
});

test("isUsableGeminiApiKey rejects empty and placeholder keys", () => {
  assert.equal(isUsableGeminiApiKey(undefined), false);
  assert.equal(isUsableGeminiApiKey(""), false);
  assert.equal(isUsableGeminiApiKey("your_gemini_api_key_here"), false);
  assert.equal(isUsableGeminiApiKey("changeme-changeme-changeme"), false);
  assert.equal(isUsableGeminiApiKey("AIzaSyA-fake-fake-fake-fake-fake-fake12"), true);
});

test("pcmRms measures int16 energy", () => {
  assert.equal(pcmRms(Buffer.alloc(0)), 0);
  assert.equal(pcmRms(Buffer.alloc(320)), 0);
  const loud = Buffer.alloc(4);
  loud.writeInt16LE(1000, 0);
  loud.writeInt16LE(-1000, 2);
  assert.equal(pcmRms(loud), 1000);
});

test("parseImageDataUrl accepts base64 images only", () => {
  assert.deepEqual(parseImageDataUrl("data:image/png;base64,AAAA"), {
    mimeType: "image/png",
    data: "AAAA",
  });
  assert.equal(parseImageDataUrl("data:text/html;base64,AAAA"), null);
  assert.equal(parseImageDataUrl("https://example.com/a.png"), null);
});

function changeInput(overrides: Partial<QuestionChangeInput> = {}): QuestionChangeInput {
  return {
    currentIndex: 0,
    totalQuestions: 3,
    requestedIndex: 1,
    userRequested: false,
    userHasSpoken: true,
    dwellMs: MIN_QUESTION_DWELL_MS + 1,
    wordsThisQuestion: 40,
    questionText: (i) => `Q${i + 1}`,
    ...overrides,
  };
}

test("evaluateQuestionChange moves forward after a substantive answer", () => {
  const decision = evaluateQuestionChange(changeInput());
  assert.equal(decision.action, "move");
  assert.equal(decision.action === "move" && decision.target, 1);
});

test("evaluateQuestionChange blocks premature forward moves but not explicit requests", () => {
  assert.equal(evaluateQuestionChange(changeInput({ wordsThisQuestion: 3 })).action, "reject");
  assert.equal(evaluateQuestionChange(changeInput({ userHasSpoken: false })).action, "reject");
  assert.equal(evaluateQuestionChange(changeInput({ dwellMs: 1_000 })).action, "reject");
  assert.equal(
    evaluateQuestionChange(changeInput({ wordsThisQuestion: 3, userRequested: true })).action,
    "move",
  );
});

test("evaluateQuestionChange handles duplicate, out of range and final moves", () => {
  assert.equal(evaluateQuestionChange(changeInput({ requestedIndex: 0 })).action, "stay");
  assert.equal(evaluateQuestionChange(changeInput({ requestedIndex: 9 })).action, "reject");
  assert.equal(evaluateQuestionChange(changeInput({ requestedIndex: -1 })).action, "reject");
  assert.equal(
    evaluateQuestionChange(changeInput({ currentIndex: 2, requestedIndex: 3 })).action,
    "end",
  );
  assert.equal(
    evaluateQuestionChange(changeInput({ currentIndex: 2, requestedIndex: 1, wordsThisQuestion: 0 })).action,
    "move",
  );
});

function guardInput(overrides: Partial<Parameters<typeof prematureTransitionReason>[0]> = {}) {
  return {
    target: 1,
    currentIndex: 0,
    totalQuestions: 3,
    userRequested: false,
    userHasSpoken: true,
    dwellMs: 15_000,
    wordsThisQuestion: 20,
    ...overrides,
  };
}

test("prematureTransitionReason allows an answer exactly at the 15s / 20-word boundary", () => {
  assert.equal(prematureTransitionReason(guardInput()), null);
});

test("prematureTransitionReason rejects one millisecond or one word short of the boundary", () => {
  assert.match(
    prematureTransitionReason(guardInput({ dwellMs: 14_999 })) ?? "",
    /only 15s on this question/,
  );
  assert.match(
    prematureTransitionReason(guardInput({ wordsThisQuestion: 19 })) ?? "",
    /only 19 word\(s\) from participant/,
  );
});

test("prematureTransitionReason blocks a transition before the participant speaks", () => {
  assert.equal(
    prematureTransitionReason(guardInput({ userHasSpoken: false })),
    "the participant has not spoken yet",
  );
});

test("prematureTransitionReason only skips the word check for requests and backward moves", () => {
  assert.equal(prematureTransitionReason(guardInput({ userRequested: true, wordsThisQuestion: 0 })), null);
  assert.equal(
    prematureTransitionReason(guardInput({ target: 0, currentIndex: 2, wordsThisQuestion: 0, totalQuestions: 3 })),
    null,
  );
  assert.equal(
    prematureTransitionReason(guardInput({ userRequested: true, userHasSpoken: false })),
    "the participant has not spoken yet",
  );
  assert.equal(
    prematureTransitionReason(guardInput({ target: 0, currentIndex: 2, dwellMs: 1_000 })),
    "only 1s on this question (minimum 15s)",
  );
});

test("prematureTransitionReason bypasses the guard when ending the interview", () => {
  assert.equal(
    prematureTransitionReason(guardInput({
      target: 3,
      currentIndex: 2,
      userHasSpoken: false,
      dwellMs: 0,
      wordsThisQuestion: 0,
    })),
    null,
  );
});

test("buildLiveConfig declares a blocking question tool and transcription", () => {
  const config = buildLiveConfig({
    systemInstruction: "prompt",
    voice: "Kore",
    resumeHandle: "handle-1",
    withTools: true,
    silenceDurationMs: 1200,
  });
  assert.deepEqual(config.responseModalities, ["AUDIO"]);
  assert.deepEqual(config.sessionResumption, { handle: "handle-1" });
  assert.ok(config.inputAudioTranscription && config.outputAudioTranscription);
  const declaration = (config.tools as Array<{ functionDeclarations: Array<Record<string, unknown>> }>)[0]
    .functionDeclarations[0];
  assert.equal(declaration.name, "signal_question_change");
  assert.equal(declaration.behavior, "BLOCKING");

  assert.equal(
    buildLiveConfig({ systemInstruction: "p", withTools: false, silenceDurationMs: 1 }).tools,
    undefined,
  );
});

test("parseInitialRelayMessage ignores non-object and unknown initial frames", () => {
  for (const raw of ["{", "null", "42", '"text"', "[]", "{}", '{"type":"other"}', '{"type":"init"}']) {
    assert.equal(parseInitialRelayMessage(raw), null);
  }
  assert.deepEqual(parseInitialRelayMessage('{"type":"mic_test"}'), { type: "mic_test" });
  assert.deepEqual(parseInitialRelayMessage('{"type":"mic_test","extra":1}'), { type: "mic_test" });
  assert.deepEqual(parseInitialRelayMessage('{"type":"init","context":{"title":"t"}}'), {
    type: "init",
    context: { title: "t" },
  });
});

test("nextResumeHandle invalidates a handle on a non-resumable update", () => {
  assert.equal(nextResumeHandle("h1", { resumable: true, newHandle: "h2" }), "h2");
  assert.equal(nextResumeHandle("h1", { resumable: false, newHandle: "h2" }), null);
  assert.equal(nextResumeHandle("h1", undefined), "h1");
  assert.equal(nextResumeHandle("h1", { resumable: true }), "h1");
});

type TestSession = { closed: number; close: () => void };
function testSession(): TestSession {
  const session = { closed: 0, close: () => { session.closed++; } };
  return session;
}
type TestMessage = Parameters<GeminiLiveCallbacks["onmessage"]>[0];
async function flush(): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, 0));
}

test("openLiveSession waits for setup, then forwards messages and close", async () => {
  let callbacks!: GeminiLiveCallbacks;
  const session = testSession();
  const messages: TestMessage[] = [];
  const closeReasons: string[] = [];
  const opened = openLiveSession(
    async (cb) => { callbacks = cb; return session; },
    {
      onMessage: (msg) => messages.push(msg),
      onClose: (reason) => closeReasons.push(reason),
      describeError: String,
      timeoutMs: 100,
    },
  );
  await flush();
  callbacks.onmessage({ setupComplete: {} } as TestMessage);
  assert.equal(await opened, session);

  callbacks.onmessage({ serverContent: {} } as TestMessage);
  callbacks.onclose({ reason: "bye" });
  assert.equal(messages.length, 1);
  assert.deepEqual(closeReasons, ["bye"]);
  assert.equal(session.closed, 0);
});

test("openLiveSession rejects a pre-open error and closes a session that arrives late", async () => {
  let callbacks!: GeminiLiveCallbacks;
  let resolveConnect!: (session: TestSession) => void;
  const session = testSession();
  const closeReasons: string[] = [];
  const opened = openLiveSession(
    (cb) => {
      callbacks = cb;
      return new Promise<TestSession>((resolve) => { resolveConnect = resolve; });
    },
    {
      onMessage: () => {},
      onClose: (reason) => closeReasons.push(reason),
      describeError: String,
      timeoutMs: 100,
    },
  );
  await flush();
  callbacks.onerror({ message: "pre-open failed" });
  await assert.rejects(opened, /pre-open failed/);
  resolveConnect(session);
  await flush();
  assert.equal(session.closed, 1);
  callbacks.onmessage({ setupComplete: {} } as TestMessage);
  callbacks.onclose({ reason: "too late" });
  await flush();
  assert.deepEqual(closeReasons, []);
});

test("openLiveSession rejects a stalled connect at the deadline and closes the late session", async () => {
  let resolveConnect!: (session: TestSession) => void;
  const session = testSession();
  const opened = openLiveSession(
    () => new Promise<TestSession>((resolve) => { resolveConnect = resolve; }),
    {
      onMessage: () => {},
      onClose: () => {},
      describeError: String,
      timeoutMs: 5,
    },
  );
  await assert.rejects(opened, /setup timed out/);
  resolveConnect(session);
  await flush();
  assert.equal(session.closed, 1);
});

test("openLiveSession rejects a failed setup acknowledgement and closes the session", async () => {
  let callbacks!: GeminiLiveCallbacks;
  const session = testSession();
  const opened = openLiveSession(
    async (cb) => { callbacks = cb; return session; },
    {
      onMessage: () => {},
      onClose: () => {},
      describeError: String,
      timeoutMs: 100,
    },
  );
  await flush();
  callbacks.onclose({ reason: "dropped", code: 1006 });
  await assert.rejects(opened, /closed before setup/);
  assert.equal(session.closed, 1);
});

test("pickTtsModel prefers the newest stable Flash TTS model", () => {
  const generate = ["generateContent"];
  assert.equal(
    pickTtsModel([
      { name: "models/gemini-3.1-flash-tts-preview", supportedActions: generate },
      { name: "models/gemini-3.8-flash-lite-tts", supportedActions: generate },
      { name: "models/gemini-3.8-flash-tts", supportedActions: generate },
      { name: "models/gemini-3.8-live", supportedActions: ["bidiGenerateContent"] },
    ]),
    "gemini-3.8-flash-tts",
  );
  assert.equal(
    pickTtsModel([{ name: "models/gemini-3.8-live", supportedActions: ["bidiGenerateContent"] }]),
    null,
  );
});
