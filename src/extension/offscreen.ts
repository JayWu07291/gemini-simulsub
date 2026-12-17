/**
 * Offscreen document host:
 *  - Captures tab MediaStream via chromeMediaSourceId
 *  - Keeps local audio pass-through ALWAYS connected to audioContext.destination
 *    with automatic recovery on `devicechange` and AudioContext state transitions
 *  - Hosts AudioWorkletNode (16kHz Int16 PCM + RMS speech/silence gate)
 *  - Runs GeminiLiveSession + BilingualAligner + CaptionEngine from src/core/
 *  - Purges all in-memory credentials immediately on OFFSCREEN_STOP(purgeApiKey=true)
 */

import { BilingualAligner } from "../core/bilingual-aligner.ts";
import { CaptionEngine } from "../core/caption-engine.ts";
import { GeminiLiveSession } from "../core/live-session.ts";
import { inferModelProfile } from "../core/model-registry.ts";
import {
  DEFAULT_EXTENSION_SETTINGS,
  type ExtMessage,
  type ExtensionSettings,
  INITIAL_RUNTIME_STATUS,
  type RuntimeStatus,
} from "./protocol.ts";

let currentStream: MediaStream | null = null;
let audioContext: AudioContext | null = null;
let sourceNode: MediaStreamAudioSourceNode | null = null;
let workletNode: AudioWorkletNode | null = null;
let liveSession: GeminiLiveSession | null = null;
let aligner: BilingualAligner | null = null;
let captionEngine: CaptionEngine | null = null;
let tickTimer: ReturnType<typeof setInterval> | null = null;
let status: RuntimeStatus = { ...INITIAL_RUNTIME_STATUS };
let deviceChangeRegistered = false;

function broadcastStatus(): void {
  void chrome.runtime
    .sendMessage({
      type: "OFFSCREEN_STATUS_UPDATE",
      status: { ...status },
    } satisfies ExtMessage)
    .catch(() => {
      // Service worker may be waking up; ignore transient send errors.
    });
}

function broadcastCaptions(nowMs = performance.now()): void {
  if (!captionEngine || status.tabId === null) return;
  const frame = captionEngine.tick(nowMs);
  void chrome.runtime
    .sendMessage({
      type: "OFFSCREEN_CAPTION_FRAME",
      tabId: status.tabId,
      frame,
    } satisfies ExtMessage)
    .catch(() => {});
}

async function recoverAudioPassThrough(): Promise<void> {
  if (!audioContext) return;
  try {
    if (audioContext.state === "suspended" || audioContext.state === "interrupted" as AudioContextState) {
      await audioContext.resume();
    }
    // Re-ensure pass-through connection in case the output device changed.
    if (sourceNode && audioContext.state === "running") {
      try {
        sourceNode.disconnect(audioContext.destination);
      } catch {
        // Not connected yet
      }
      sourceNode.connect(audioContext.destination);
    }
  } catch {
    // Best-effort recovery; next statechange will retry.
  }
}

function ensureDeviceChangeListener(): void {
  if (deviceChangeRegistered || !navigator.mediaDevices) return;
  deviceChangeRegistered = true;
  navigator.mediaDevices.addEventListener("devicechange", () => {
    void recoverAudioPassThrough();
  });
}

async function stopPipeline(purgeApiKey: boolean): Promise<void> {
  if (tickTimer !== null) {
    clearInterval(tickTimer);
    tickTimer = null;
  }

  if (liveSession) {
    liveSession.close(purgeApiKey);
    liveSession = null;
  }

  if (workletNode) {
    try {
      workletNode.port.postMessage({ type: "stop" });
      workletNode.disconnect();
    } catch {
      // ignore
    }
    workletNode = null;
  }

  if (sourceNode) {
    try {
      sourceNode.disconnect();
    } catch {
      // ignore
    }
    sourceNode = null;
  }

  if (currentStream) {
    for (const track of currentStream.getTracks()) {
      try {
        track.stop();
      } catch {
        // ignore
      }
    }
    currentStream = null;
  }

  if (audioContext) {
    try {
      await audioContext.close();
    } catch {
      // ignore
    }
    audioContext = null;
  }

  aligner = null;
  captionEngine = null;

  status = {
    ...INITIAL_RUNTIME_STATUS,
    bilingual: status.bilingual,
    fontSizePx: status.fontSizePx,
    overlayOpacity: status.overlayOpacity,
    overlayLocked: status.overlayLocked,
    detail: purgeApiKey ? "API Key deleted" : "Stopped",
  };
  broadcastStatus();
}

async function startPipeline(
  streamId: string,
  tabId: number,
  apiKey: string,
  rawSettings: Partial<ExtensionSettings>,
): Promise<{ ok: boolean; error?: string }> {
  await stopPipeline(false);
  ensureDeviceChangeListener();

  const settings: ExtensionSettings = {
    ...DEFAULT_EXTENSION_SETTINGS,
    ...rawSettings,
  };
  const effectiveModelId = (settings.customModelId ?? "").trim() || settings.modelId;
  const profile = inferModelProfile(effectiveModelId);

  status = {
    active: true,
    tabId,
    sessionState: "connecting",
    detail: "Capturing tab audio...",
    modelId: profile.id,
    inputSampleRate: null,
    isSpeaking: false,
    keepaliveCount: 0,
    degradedNotes: [],
    bilingual: settings.bilingual,
    fontSizePx: settings.fontSizePx,
    overlayOpacity: settings.overlayOpacity,
    overlayLocked: settings.overlayLocked,
  };
  broadcastStatus();

  try {
    // Capture tab audio via Chrome MV3 tabCapture streamId
    const constraints = {
      audio: {
        mandatory: {
          chromeMediaSource: "tab",
          chromeMediaSourceId: streamId,
        },
      },
      video: false,
    } as unknown as MediaStreamConstraints;

    currentStream = await navigator.mediaDevices.getUserMedia(constraints);

    audioContext = new AudioContext();
    audioContext.addEventListener("statechange", () => {
      if (audioContext && audioContext.state !== "closed" && audioContext.state !== "running") {
        void recoverAudioPassThrough();
      }
    });

    if (audioContext.state === "suspended") {
      await Promise.race([
        audioContext.resume().catch(() => {}),
        new Promise<void>((resolve) => setTimeout(resolve, 600)),
      ]);
    }

    sourceNode = audioContext.createMediaStreamSource(currentStream);
    // CRITICAL: Pass-through to local speakers/headphones so captured tab never mutes!
    sourceNode.connect(audioContext.destination);

    status.inputSampleRate = audioContext.sampleRate;
    broadcastStatus();

    const workletUrl = chrome.runtime.getURL("audio-worklet.js");
    await audioContext.audioWorklet.addModule(workletUrl);
    workletNode = new AudioWorkletNode(audioContext, "simulsub-capture-processor", {
      numberOfInputs: 1,
      numberOfOutputs: 0,
      channelCount: 2,
    });
    sourceNode.connect(workletNode);

    aligner = new BilingualAligner({ agreementN: 2 });
    captionEngine = new CaptionEngine({
      bilingual: settings.bilingual,
      maxVisibleCues: 2,
      maxTotalBilingualLines: 2,
      maxLinesPerTrack: 2,
      finalizedHoldMs: 9000,
    });
    captionEngine.setFontSizePx(settings.fontSizePx);

    liveSession = new GeminiLiveSession(
      {
        apiKey,
        profile,
        wsBaseUrl: settings.wsBaseUrlOverride || undefined,
        setupOptions: {
          targetLanguageCode: settings.targetLanguageCode,
          sourceLanguageHint: settings.sourceLanguageHint,
          glossaryText: settings.glossaryText,
          styleInstruction: settings.styleInstruction,
          echoTargetLanguage: false,
          enableInputTranscription: true,
        },
        keepaliveIntervalMs: 45_000,
        keepaliveFrameMs: 100,
      },
      {
        onStateChange: (nextState, detail) => {
          status.sessionState = nextState;
          status.detail = detail ?? nextState;
          if (nextState === "closed" || nextState === "error") {
            status.isSpeaking = false;
          }
          broadcastStatus();
        },
        onDegraded: (reason) => {
          status.degradedNotes = [...status.degradedNotes, reason];
          status.detail = reason;
          broadcastStatus();
        },
        onKeepaliveSent: (count) => {
          status.keepaliveCount = count;
          broadcastStatus();
        },
        onGoAway: (timeLeft) => {
          status.detail = `Session rotating seamlessly (GoAway ${timeLeft})`;
          broadcastStatus();
        },
        onTranscription: (ev) => {
          if (!aligner || !captionEngine) return;
          const segments = aligner.ingest(ev);
          const frame = captionEngine.update(segments, ev.tMs);
          if (status.tabId !== null) {
            void chrome.runtime
              .sendMessage({
                type: "OFFSCREEN_CAPTION_FRAME",
                tabId: status.tabId,
                frame,
              } satisfies ExtMessage)
              .catch(() => {});
          }
        },
        onError: (message, fatal) => {
          status.detail = message;
          if (fatal) {
            status.sessionState = "error";
          }
          broadcastStatus();
        },
      },
    );

    workletNode.port.onmessage = (event: MessageEvent) => {
      const data = event.data as
        | { type: "ready"; inputSampleRate: number }
        | { type: "pcm"; buffer: ArrayBuffer; speaking: boolean; rmsDb: number };

      if (data.type === "ready") {
        status.inputSampleRate = data.inputSampleRate;
        broadcastStatus();
        return;
      }

      if (data.type === "pcm") {
        if (status.isSpeaking !== data.speaking) {
          status.isSpeaking = data.speaking;
          broadcastStatus();
        }
        // Only send live PCM chunks while speech/hangover is active;
        // during silence, GeminiLiveSession automatically sends sparse 45s keepalive frames!
        if (data.speaking && liveSession) {
          liveSession.sendAudioPcm16(new Int16Array(data.buffer));
        }
      }
    };

    liveSession.start();

    // Periodic tick to expire stale finalized cues during long silence pauses
    tickTimer = setInterval(() => {
      broadcastCaptions(performance.now());
    }, 1000);

    return { ok: true };
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    await stopPipeline(false);
    status.sessionState = "error";
    status.detail = message;
    broadcastStatus();
    return { ok: false, error: message };
  }
}

chrome.runtime.onMessage.addListener((message: ExtMessage, _sender, sendResponse) => {
  if (message.type === "OFFSCREEN_START") {
    void startPipeline(message.streamId, message.tabId, message.apiKey, message.settings).then(
      sendResponse,
    );
    return true;
  }

  if (message.type === "OFFSCREEN_STOP") {
    void stopPipeline(message.purgeApiKey).then(() => sendResponse({ ok: true }));
    return true;
  }

  if (message.type === "OFFSCREEN_UPDATE_DISPLAY") {
    status.bilingual = message.bilingual;
    status.fontSizePx = message.fontSizePx;
    status.overlayOpacity = message.overlayOpacity;
    status.overlayLocked = message.overlayLocked;
    if (captionEngine) {
      captionEngine.setBilingual(message.bilingual);
      captionEngine.setFontSizePx(message.fontSizePx);
      broadcastCaptions();
    }
    broadcastStatus();
    sendResponse({ ok: true });
    return false;
  }

  if (message.type === "OFFSCREEN_GET_STATUS") {
    sendResponse({ status: { ...status } });
    return false;
  }

  return false;
});
