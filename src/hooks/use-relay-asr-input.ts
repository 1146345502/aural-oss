"use client";

import { micLevelForDisplay } from "@/lib/audio-level-display";
import {
    mergeAsrFinal,
    mergeClientAsrInterim,
} from "@/lib/voice/asr-interim";
import {
    bufferMicAudioChunk,
    createMicFrameChunker,
    encodeMicAudioChunk,
    MIC_AUDIO_CHUNK_SAMPLES,
} from "@/lib/voice/mic-audio";
import {
    buildRelayTargets,
    isGeminiVoiceSelected,
    RelayConnector,
    resolveRelayPrimaryPreference,
} from "@/lib/voice/relay-routing";
import { useCallback, useEffect, useRef } from "react";

function extractAsrText(msg: Record<string, unknown>): string {
  const data = msg.data as { results?: Array<{ text?: unknown }> } | undefined;
  const r0 = data?.results?.[0]?.text;
  if (typeof r0 === "string" && r0.trim()) return r0.trim();
  const top = msg.text ?? msg.transcript;
  if (typeof top === "string" && top.trim()) return top.trim();
  return "";
}

function relayAsrAvailable(): boolean {
  return !!(
    process.env.NEXT_PUBLIC_VOICE_RELAY_URL ||
    process.env.NEXT_PUBLIC_OPENAI_VOICE_RELAY_URL ||
    process.env.NEXT_PUBLIC_GEMINI_LIVE_RELAY_URL ||
    isGeminiVoiceSelected()
  );
}

/**
 * Continuous Volcengine ASR via voice relay `mic_test` mode (same as onboarding).
 */
export function useRelayAsrInput({
  language,
  onTranscript,
  sharedStream,
  onAudioLevel,
  onError,
}: {
  language?: string;
  onTranscript: (text: string) => void;
  /** When set, relay ASR uses this stream instead of opening a second microphone. */
  sharedStream?: MediaStream | null;
  onAudioLevel?: (level: number) => void;
  /** Called once per recording when the explicitly selected Gemini relay fails. */
  onError?: (message: string) => void;
}) {
  const connectorRef = useRef<RelayConnector<Record<string, unknown>> | null>(null);
  const micCtxRef = useRef<AudioContext | null>(null);
  const micStreamRef = useRef<MediaStream | null>(null);
  const workletRef = useRef<AudioWorkletNode | null>(null);
  const listeningRef = useRef(false);
  const baseTextRef = useRef("");
  /** Full session transcript for this recording (excludes baseText). */
  const sessionBufferRef = useRef("");
  const onTranscriptRef = useRef(onTranscript);
  const onAudioLevelRef = useRef(onAudioLevel);
  const onErrorRef = useRef(onError);
  const errorReportedRef = useRef(false);
  const sharedStreamRef = useRef(sharedStream);
  const ownsMicStreamRef = useRef(true);
  const pendingAudioRef = useRef<string[]>([]);
  const micCaptureStartedRef = useRef(false);

  useEffect(() => {
    onTranscriptRef.current = onTranscript;
    onAudioLevelRef.current = onAudioLevel;
    onErrorRef.current = onError;
    sharedStreamRef.current = sharedStream;
  }, [onTranscript, onAudioLevel, onError, sharedStream]);

  const cleanupMic = useCallback(() => {
    workletRef.current?.disconnect();
    workletRef.current = null;
    micCaptureStartedRef.current = false;
    pendingAudioRef.current = [];
    if (ownsMicStreamRef.current) {
      micStreamRef.current?.getTracks().forEach((t) => t.stop());
    }
    micStreamRef.current = null;
    void micCtxRef.current?.close();
    micCtxRef.current = null;
  }, []);

  const flushPendingAudio = useCallback(() => {
    const connector = connectorRef.current;
    if (!connector?.isReady) return;
    while (pendingAudioRef.current.length > 0) {
      const hex = pendingAudioRef.current.shift();
      if (hex) connector.sendJson({ type: "audio", data: hex });
    }
  }, []);

  const sendAudioHex = useCallback(
    (hex: string) => {
      const connector = connectorRef.current;
      if (!connector?.isReady) {
        bufferMicAudioChunk(pendingAudioRef.current, hex);
        return;
      }
      flushPendingAudio();
      connector.sendJson({ type: "audio", data: hex });
    },
    [flushPendingAudio],
  );

  const stop = useCallback(() => {
    listeningRef.current = false;
    connectorRef.current?.close();
    connectorRef.current = null;
    cleanupMic();
  }, [cleanupMic]);

  const startMicCapture = useCallback(async () => {
    if (!listeningRef.current || micCaptureStartedRef.current) return;
    try {
      const external = sharedStreamRef.current;
      const stream =
        external ??
        (await navigator.mediaDevices.getUserMedia({ audio: true }));
      if (!external) micStreamRef.current = stream;

      const ctx = new AudioContext({ sampleRate: 16000 });
      micCtxRef.current = ctx;
      if (ctx.state === "suspended") {
        await ctx.resume();
      }

      const workletCode = `
        class MicProcessor extends AudioWorkletProcessor {
          constructor() { super(); this._buf = new Float32Array(${MIC_AUDIO_CHUNK_SAMPLES}); this._pos = 0; }
          process(inputs) {
            const ch = inputs[0]?.[0];
            if (!ch) return true;
            for (let i = 0; i < ch.length; i++) {
              this._buf[this._pos++] = ch[i];
              if (this._pos >= ${MIC_AUDIO_CHUNK_SAMPLES}) { this.port.postMessage(this._buf); this._buf = new Float32Array(${MIC_AUDIO_CHUNK_SAMPLES}); this._pos = 0; }
            }
            return true;
          }
        }
        registerProcessor('mic-processor', MicProcessor);
      `;
      const blob = new Blob([workletCode], { type: "application/javascript" });
      const workletUrl = URL.createObjectURL(blob);
      await ctx.audioWorklet.addModule(workletUrl);
      URL.revokeObjectURL(workletUrl);

      const source = ctx.createMediaStreamSource(stream);
      const worklet = new AudioWorkletNode(ctx, "mic-processor");
      workletRef.current = worklet;
      const silentGain = ctx.createGain();
      silentGain.gain.value = 0;
      source.connect(worklet);
      worklet.connect(silentGain);
      silentGain.connect(ctx.destination);
      micCaptureStartedRef.current = true;

      // Meter on the small capture chunks so the waveform stays smooth, but batch them into
      // the wider frames the provider expects on the wire.
      const toUplinkFrames = createMicFrameChunker();

      worklet.port.onmessage = (e) => {
        if (!listeningRef.current) return;
        const input = e.data as Float32Array;
        let sumSq = 0;
        for (let i = 0; i < input.length; i++) sumSq += input[i] * input[i];
        const rms = Math.sqrt(sumSq / input.length);
        onAudioLevelRef.current?.(micLevelForDisplay(rms));

        toUplinkFrames(input, (frame) => sendAudioHex(encodeMicAudioChunk(frame)));
      };
    } catch {
      stop();
    }
  }, [sendAudioHex, stop]);

  const start = useCallback(
    async (baseText: string, externalStream?: MediaStream) => {
      if (!relayAsrAvailable() || listeningRef.current) return false;

      stop();
      errorReportedRef.current = false;
      baseTextRef.current = baseText.trim();
      sessionBufferRef.current = "";
      pendingAudioRef.current = [];
      listeningRef.current = true;
      if (externalStream) {
        sharedStreamRef.current = externalStream;
        ownsMicStreamRef.current = false;
      } else {
        ownsMicStreamRef.current = true;
      }

      // Capture mic + waveform immediately; relay connect may take 1–2s on production.
      void startMicCapture();

      const publish = () => {
        const merged = [baseTextRef.current, sessionBufferRef.current]
          .filter(Boolean)
          .join(" ");
        onTranscriptRef.current(merged);
      };

      const reportError = (message: string) => {
        if (!isGeminiVoiceSelected() || errorReportedRef.current) return;
        errorReportedRef.current = true;
        onErrorRef.current?.(message);
      };

      let committedSnapshot = "";
      const mergePartial = (partial: string, transcriptMode?: unknown) => {
        const chunk = partial.trim();
        if (!chunk && transcriptMode !== "replace") return;
        sessionBufferRef.current = transcriptMode === "replace"
          ? [committedSnapshot, chunk].filter(Boolean).join(" ")
          : mergeClientAsrInterim(sessionBufferRef.current, chunk);
        publish();
      };

      const commitUtterance = (finalText: string, transcriptMode?: unknown) => {
        const chunk = finalText.trim();
        if (!chunk && transcriptMode !== "replace") return;
        if (transcriptMode === "replace") {
          committedSnapshot = [committedSnapshot, chunk].filter(Boolean).join(" ");
          sessionBufferRef.current = committedSnapshot;
        } else {
          sessionBufferRef.current = mergeAsrFinal(sessionBufferRef.current, chunk);
          committedSnapshot = sessionBufferRef.current;
        }
        publish();
      };

      const connector = new RelayConnector<Record<string, unknown>>({
        targets: buildRelayTargets({
          language,
          voiceRelayUrl: process.env.NEXT_PUBLIC_VOICE_RELAY_URL,
          openAiRelayUrl: process.env.NEXT_PUBLIC_OPENAI_VOICE_RELAY_URL,
          primaryPreference: resolveRelayPrimaryPreference(
            process.env.NEXT_PUBLIC_VOICE_RELAY_PRIMARY,
          ),
          browserProtocol: window.location.protocol,
          browserHost: window.location.host,
        }),
        buildInitMessage: () => ({ type: "mic_test", language }),
        onConnected: () => {
          flushPendingAudio();
        },
        onJsonMessage: (msg, { connector: activeConnector }) => {
          if (!listeningRef.current) return;
          if (msg.type === "asr") {
            const text = extractAsrText(msg);
            if (text || msg.transcriptMode === "replace") mergePartial(text, msg.transcriptMode);
          } else if (msg.type === "asr_ended") {
            const text = ((msg.text as string) || "").trim();
            if (text || msg.transcriptMode === "replace") {
              commitUtterance(text, msg.transcriptMode);
            } else if (sessionBufferRef.current.trim()) {
              publish();
            }
          } else if (msg.type === "disconnected") {
            if (listeningRef.current && activeConnector.canFailover) {
              void activeConnector.failover("mic test ASR disconnected").catch(() => {
                // onPermanentFailure already surfaces the terminal error.
              });
            }
          } else if (msg.type === "error" && typeof msg.message === "string") {
            reportError(msg.message);
          }
        },
        onPermanentFailure: (error) => {
          if (listeningRef.current) {
            reportError(error.message);
            stop();
          }
        },
      });

      connectorRef.current = connector;
      try {
        await connector.connect();
        flushPendingAudio();
        return listeningRef.current;
      } catch {
        stop();
        return false;
      }
    },
    [flushPendingAudio, language, startMicCapture, stop],
  );

  useEffect(() => {
    return () => {
      if (listeningRef.current) stop();
    };
  }, [stop]);

  return { start, stop, isRelayAvailable: relayAsrAvailable() };
}
