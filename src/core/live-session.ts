/**
 * Pure TypeScript Gemini Live WebSocket Session State Machine.
 *
 * Responsibilities:
 *  - Setup handshake + automatic capability field degradation on 1007/1008 rejections
 *  - Sparse silence-frame keepalive during non-speech pauses (>120s inactivity guard)
 *  - sessionResumptionUpdate handle caching
 *  - GoAway make-before-break parallel standby rotation (zero dropped in-flight utterances)
 *  - Exponential-backoff reconnect on transient drops
 *  - Immediate secure credential purge on close()/purge()
 *
 * Zero chrome.* / DOM / Node dependencies (WebSocket & timers are injected or standard global).
 */

import type { TranscriptionServerEvent } from "./bilingual-aligner.ts";
import {
  type LiveModelProfile,
  type LiveSetupOptions,
  type SetupDegradation,
  buildBidiSetupPayload,
  computeNextSetupDegradation,
} from "./model-registry.ts";

export type LiveSessionState =
  | "idle"
  | "connecting"
  | "ready"
  | "rotating"
  | "reconnecting"
  | "closed"
  | "error";

export interface SocketLike {
  readonly readyState: number;
  send(data: string): void;
  close(code?: number, reason?: string): void;
  onopen: ((ev: unknown) => void) | null;
  onmessage: ((ev: { data: unknown }) => void) | null;
  onerror: ((ev: unknown) => void) | null;
  onclose: ((ev: { code: number; reason: string }) => void) | null;
}

export const SOCKET_READY_STATE_OPEN = 1;

export type SocketFactory = (url: string) => SocketLike;

export interface LiveSessionEvents {
  onStateChange?: (state: LiveSessionState, detail?: string) => void;
  onTranscription?: (event: TranscriptionServerEvent) => void;
  onDegraded?: (reason: string, degradation: SetupDegradation) => void;
  onResumptionHandle?: (handle: string) => void;
  onGoAway?: (timeLeft: string) => void;
  onKeepaliveSent?: (count: number) => void;
  onError?: (message: string, fatal: boolean) => void;
}

export interface LiveSessionConfig {
  readonly apiKey: string;
  readonly profile: LiveModelProfile;
  readonly setupOptions: LiveSetupOptions;
  /** Optional WebSocket base URL override (used by E2E fault-injection mock server). */
  readonly wsBaseUrl?: string;
  /** Sparse silence keepalive interval in ms (default: 45_000 ms, well under 120s timeout). */
  readonly keepaliveIntervalMs?: number;
  /** Keepalive silence frame duration in ms at 16 kHz (default: 100 ms = 1600 samples). */
  readonly keepaliveFrameMs?: number;
  /** How long to keep draining an old socket after make-before-break handoff (default: 3500 ms). */
  readonly drainTimeoutMs?: number;
  /** Maximum reconnect attempts on transient network failures (default: 8). */
  readonly maxReconnectAttempts?: number;
  /** Base backoff delay in ms (default: 800 ms). */
  readonly reconnectBaseDelayMs?: number;
  /** Optional custom socket factory (for deterministic tests). */
  readonly createSocket?: SocketFactory;
  /** Optional monotonic clock in ms (defaults to performance.now / Date.now). */
  readonly now?: () => number;
}

export const DEFAULT_LIVE_WS_BASE_URL =
  "wss://generativelanguage.googleapis.com/ws/google.ai.generativelanguage.v1beta.GenerativeService.BidiGenerateContent";

function encodeBytesBase64(bytes: Uint8Array): string {
  // Pure JS/standard encoder working identically in Node, ServiceWorker, Offscreen, and Browser.
  const chars = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
  let out = "";
  const len = bytes.length;
  for (let i = 0; i < len; i += 3) {
    const b0 = bytes[i]!;
    const b1 = i + 1 < len ? bytes[i + 1]! : 0;
    const b2 = i + 2 < len ? bytes[i + 2]! : 0;
    const triplet = (b0 << 16) | (b1 << 8) | b2;
    out += chars[(triplet >> 18) & 0x3f]!;
    out += chars[(triplet >> 12) & 0x3f]!;
    out += i + 1 < len ? chars[(triplet >> 6) & 0x3f]! : "=";
    out += i + 2 < len ? chars[triplet & 0x3f]! : "=";
  }
  return out;
}

export function int16PcmToBase64(pcm: Int16Array): string {
  return encodeBytesBase64(new Uint8Array(pcm.buffer, pcm.byteOffset, pcm.byteLength));
}

function defaultSocketFactory(url: string): SocketLike {
  const WS = globalThis.WebSocket as unknown as new (u: string) => SocketLike;
  return new WS(url);
}

function defaultNow(): number {
  return typeof performance !== "undefined" ? performance.now() : Date.now();
}

export class GeminiLiveSession {
  private apiKey: string | null;
  private readonly profile: LiveModelProfile;
  private readonly setupOptions: LiveSetupOptions;
  private readonly wsBaseUrl: string;
  private readonly keepaliveIntervalMs: number;
  private readonly keepaliveSilenceB64: string;
  private readonly drainTimeoutMs: number;
  private readonly maxReconnectAttempts: number;
  private readonly reconnectBaseDelayMs: number;
  private readonly createSocket: SocketFactory;
  private readonly now: () => number;
  private readonly events: LiveSessionEvents;

  private state: LiveSessionState = "idle";
  private degradation: SetupDegradation = {};
  private activeSocket: SocketLike | null = null;
  private standbySocket: SocketLike | null = null;
  private drainingSockets = new Set<SocketLike>();
  private resumptionHandle: string | undefined;
  private setupCompleteOnActive = false;
  private lastClientSendMs = 0;
  private keepaliveCount = 0;
  private reconnectAttempts = 0;
  private keepaliveTimer: ReturnType<typeof setInterval> | null = null;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private drainTimers = new Set<ReturnType<typeof setTimeout>>();
  private closedByUser = false;

  constructor(config: LiveSessionConfig, events: LiveSessionEvents = {}) {
    this.apiKey = config.apiKey;
    this.profile = config.profile;
    this.setupOptions = config.setupOptions;
    this.wsBaseUrl = config.wsBaseUrl ?? DEFAULT_LIVE_WS_BASE_URL;
    this.keepaliveIntervalMs = config.keepaliveIntervalMs ?? 45_000;
    const frameSamples = Math.round((16_000 * (config.keepaliveFrameMs ?? 100)) / 1000);
    this.keepaliveSilenceB64 = int16PcmToBase64(new Int16Array(frameSamples));
    this.drainTimeoutMs = config.drainTimeoutMs ?? 3500;
    this.maxReconnectAttempts = config.maxReconnectAttempts ?? 8;
    this.reconnectBaseDelayMs = config.reconnectBaseDelayMs ?? 800;
    this.createSocket = config.createSocket ?? defaultSocketFactory;
    this.now = config.now ?? defaultNow;
    this.events = events;
    this.resumptionHandle = config.setupOptions.resumptionHandle;
  }

  getState(): LiveSessionState {
    return this.state;
  }

  getDegradation(): SetupDegradation {
    return this.degradation;
  }

  getResumptionHandle(): string | undefined {
    return this.resumptionHandle;
  }

  getKeepaliveCount(): number {
    return this.keepaliveCount;
  }

  private setState(next: LiveSessionState, detail?: string): void {
    this.state = next;
    this.events.onStateChange?.(next, detail);
  }

  private buildConnectionUrl(): string {
    if (!this.apiKey) {
      throw new Error("API key is empty or has been cleared");
    }
    const sep = this.wsBaseUrl.includes("?") ? "&" : "?";
    return `${this.wsBaseUrl}${sep}key=${encodeURIComponent(this.apiKey)}`;
  }

  start(): void {
    if (this.closedByUser) this.closedByUser = false;
    if (!this.apiKey) {
      this.setState("error", "Missing API Key");
      this.events.onError?.("Missing API Key", true);
      return;
    }
    this.openPrimarySocket(false);
  }

  /**
   * Send a 16 kHz mono Int16 PCM chunk when speech is active.
   * Returns true if transmitted on the ready socket.
   */
  sendAudioPcm16(pcm: Int16Array): boolean {
    if (
      !this.activeSocket ||
      !this.setupCompleteOnActive ||
      this.activeSocket.readyState !== SOCKET_READY_STATE_OPEN
    ) {
      return false;
    }
    const msg = {
      realtimeInput: {
        audio: {
          mimeType: "audio/pcm;rate=16000",
          data: int16PcmToBase64(pcm),
        },
      },
    };
    this.activeSocket.send(JSON.stringify(msg));
    this.lastClientSendMs = this.now();
    return true;
  }

  /**
   * Send a single sparse keepalive silence frame if the idle interval has elapsed.
   * Exposed publicly so deterministic unit tests can drive keepalive checks without real timers.
   */
  checkKeepalive(currentNowMs = this.now()): boolean {
    if (
      !this.activeSocket ||
      !this.setupCompleteOnActive ||
      this.activeSocket.readyState !== SOCKET_READY_STATE_OPEN
    ) {
      return false;
    }
    if (currentNowMs - this.lastClientSendMs < this.keepaliveIntervalMs) {
      return false;
    }
    this.activeSocket.send(
      JSON.stringify({
        realtimeInput: {
          audio: {
            mimeType: "audio/pcm;rate=16000",
            data: this.keepaliveSilenceB64,
          },
        },
      }),
    );
    this.lastClientSendMs = currentNowMs;
    this.keepaliveCount++;
    this.events.onKeepaliveSent?.(this.keepaliveCount);
    return true;
  }

  /** Close all sockets, clear all timers, and purge in-memory API key reference. */
  close(purgeApiKey = false): void {
    this.closedByUser = true;
    if (purgeApiKey) {
      this.apiKey = null;
    }
    this.clearTimers();

    const sockets = [this.activeSocket, this.standbySocket, ...this.drainingSockets];
    this.activeSocket = null;
    this.standbySocket = null;
    this.drainingSockets.clear();
    this.setupCompleteOnActive = false;

    for (const sock of sockets) {
      if (!sock) continue;
      sock.onopen = null;
      sock.onmessage = null;
      sock.onerror = null;
      sock.onclose = null;
      try {
        sock.close(1000, "client closed");
      } catch {
        // ignore close errors
      }
    }
    this.setState("closed");
  }

  private clearTimers(): void {
    if (this.keepaliveTimer !== null) {
      clearInterval(this.keepaliveTimer);
      this.keepaliveTimer = null;
    }
    if (this.reconnectTimer !== null) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    for (const t of this.drainTimers) {
      clearTimeout(t);
    }
    this.drainTimers.clear();
  }

  private startKeepaliveLoop(): void {
    if (this.keepaliveTimer !== null) return;
    const pollMs = Math.max(1000, Math.min(5000, Math.floor(this.keepaliveIntervalMs / 4)));
    this.keepaliveTimer = setInterval(() => {
      this.checkKeepalive();
    }, pollMs);
  }

  private openPrimarySocket(isReconnect: boolean): void {
    if (this.closedByUser || !this.apiKey) return;

    this.setupCompleteOnActive = false;
    this.setState(isReconnect ? "reconnecting" : "connecting");

    const sock = this.createSocket(this.buildConnectionUrl());
    this.activeSocket = sock;

    sock.onopen = () => {
      if (this.activeSocket !== sock || this.closedByUser) return;
      const setup = buildBidiSetupPayload(
        this.profile,
        {
          ...this.setupOptions,
          resumptionHandle: this.resumptionHandle,
        },
        this.degradation,
      );
      sock.send(JSON.stringify(setup));
      this.lastClientSendMs = this.now();
    };

    sock.onmessage = (ev) => {
      void this.handleRawMessage(sock, ev.data, "primary");
    };

    sock.onerror = () => {
      // Rely on onclose which carries the WebSocket close code and reason.
    };

    sock.onclose = (ev) => {
      if (this.drainingSockets.has(sock)) {
        this.drainingSockets.delete(sock);
        return;
      }
      if (this.activeSocket !== sock || this.closedByUser) return;

      this.activeSocket = null;
      const wasSetupDone = this.setupCompleteOnActive;
      this.setupCompleteOnActive = false;

      // Case 1: Rejected during setup -> try automatic capability degradation first.
      if (!wasSetupDone) {
        const step = computeNextSetupDegradation(
          this.profile,
          this.degradation,
          ev.code,
          ev.reason || "",
        );
        if (step) {
          this.degradation = step.next;
          this.events.onDegraded?.(step.reason, this.degradation);
          this.openPrimarySocket(true);
          return;
        }
        const msg = `Setup failed (code=${ev.code}${ev.reason ? `: ${ev.reason}` : ""})`;
        this.setState("error", msg);
        this.events.onError?.(msg, true);
        return;
      }

      // Case 2: Unexpected drop after ready -> reconnect with exponential backoff.
      this.scheduleReconnect(`Connection closed (code=${ev.code}${ev.reason ? `: ${ev.reason}` : ""})`);
    };
  }

  /**
   * Make-before-break rotation triggered by server `goAway`.
   * Opens a standby socket using the cached resumptionHandle, swaps once `setupComplete`,
   * and drains the old socket briefly so zero in-flight utterances are dropped.
   */
  private beginMakeBeforeBreakRotation(): void {
    if (this.closedByUser || !this.apiKey || this.standbySocket) return;
    this.setState("rotating", "GoAway received; warming replacement session");

    const standby = this.createSocket(this.buildConnectionUrl());
    this.standbySocket = standby;

    standby.onopen = () => {
      if (this.standbySocket !== standby || this.closedByUser) return;
      const setup = buildBidiSetupPayload(
        this.profile,
        {
          ...this.setupOptions,
          resumptionHandle: this.resumptionHandle,
        },
        this.degradation,
      );
      standby.send(JSON.stringify(setup));
    };

    standby.onmessage = (ev) => {
      void this.handleRawMessage(standby, ev.data, "standby");
    };

    standby.onclose = () => {
      if (this.standbySocket === standby) {
        this.standbySocket = null;
        if (this.activeSocket && this.setupCompleteOnActive) {
          this.setState("ready");
        }
      }
    };
  }

  private promoteStandbyToActive(standby: SocketLike): void {
    const oldPrimary = this.activeSocket;
    this.standbySocket = null;
    this.activeSocket = standby;
    this.setupCompleteOnActive = true;
    this.lastClientSendMs = this.now();
    this.reconnectAttempts = 0;

    // Rebind callbacks so the promoted socket acts as primary.
    standby.onmessage = (ev) => {
      void this.handleRawMessage(standby, ev.data, "primary");
    };
    standby.onclose = (ev) => {
      if (this.drainingSockets.has(standby)) {
        this.drainingSockets.delete(standby);
        return;
      }
      if (this.activeSocket !== standby || this.closedByUser) return;
      this.activeSocket = null;
      this.setupCompleteOnActive = false;
      this.scheduleReconnect(`Rotated session closed (code=${ev.code}${ev.reason ? `: ${ev.reason}` : ""})`);
    };

    // Drain old primary briefly to collect any in-flight outputTranscription / turnComplete.
    if (oldPrimary) {
      this.drainingSockets.add(oldPrimary);
      oldPrimary.onmessage = (ev) => {
        void this.handleRawMessage(oldPrimary, ev.data, "draining");
      };
      const timer = setTimeout(() => {
        this.drainTimers.delete(timer);
        if (this.drainingSockets.has(oldPrimary)) {
          this.drainingSockets.delete(oldPrimary);
          try {
            oldPrimary.close(1000, "rotation drain complete");
          } catch {
            // ignore
          }
        }
      }, this.drainTimeoutMs);
      this.drainTimers.add(timer);
    }

    this.setState("ready", "Rotated cleanly");
  }

  private scheduleReconnect(reason: string): void {
    if (this.closedByUser || !this.apiKey) return;
    if (this.reconnectAttempts >= this.maxReconnectAttempts) {
      this.setState("error", `${reason} (max retries exceeded)`);
      this.events.onError?.(`${reason} (max retries exceeded)`, true);
      return;
    }

    const delay = Math.min(15_000, this.reconnectBaseDelayMs * Math.pow(2, this.reconnectAttempts));
    this.reconnectAttempts++;
    this.setState("reconnecting", `${reason}; retrying in ${delay}ms`);

    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      this.openPrimarySocket(true);
    }, delay);
  }

  private async decodePayloadText(data: unknown): Promise<string | null> {
    if (typeof data === "string") return data;
    if (typeof Blob !== "undefined" && data instanceof Blob) {
      return data.text();
    }
    if (data instanceof ArrayBuffer) {
      return new TextDecoder().decode(new Uint8Array(data));
    }
    if (ArrayBuffer.isView(data)) {
      return new TextDecoder().decode(new Uint8Array(data.buffer, data.byteOffset, data.byteLength));
    }
    return null;
  }

  private async handleRawMessage(
    sock: SocketLike,
    rawData: unknown,
    role: "primary" | "standby" | "draining",
  ): Promise<void> {
    if (this.closedByUser) return;
    const text = await this.decodePayloadText(rawData);
    if (!text) return;

    let parsed: Record<string, unknown>;
    try {
      parsed = JSON.parse(text) as Record<string, unknown>;
    } catch {
      return;
    }

    if ("setupComplete" in parsed) {
      if (role === "primary" && sock === this.activeSocket) {
        this.setupCompleteOnActive = true;
        this.reconnectAttempts = 0;
        this.lastClientSendMs = this.now();
        this.setState("ready");
        this.startKeepaliveLoop();
      } else if (role === "standby" && sock === this.standbySocket) {
        this.promoteStandbyToActive(sock);
      }
      return;
    }

    const resumeUpdate = parsed.sessionResumptionUpdate as
      | { newHandle?: string; resumable?: boolean }
      | undefined;
    if (resumeUpdate?.newHandle && resumeUpdate.resumable !== false) {
      this.resumptionHandle = resumeUpdate.newHandle;
      this.events.onResumptionHandle?.(resumeUpdate.newHandle);
    }

    if ("goAway" in parsed && role === "primary") {
      const goAway = parsed.goAway as { timeLeft?: string } | undefined;
      this.events.onGoAway?.(goAway?.timeLeft ?? "unknown");
      this.beginMakeBeforeBreakRotation();
    }

    const sc = parsed.serverContent as Record<string, unknown> | undefined;
    if (!sc) return;

    const interim = sc.interimInputTranscription as { text?: string } | undefined;
    const inputTr = sc.inputTranscription as { text?: string; finished?: boolean } | undefined;
    const outputTr = sc.outputTranscription as { text?: string; finished?: boolean } | undefined;

    let outputText = outputTr?.text;
    if (!outputText) {
      const modelTurn = sc.modelTurn as { parts?: { text?: string }[] } | undefined;
      if (Array.isArray(modelTurn?.parts)) {
        const textParts = modelTurn.parts.map((p) => p.text ?? "").filter(Boolean);
        if (textParts.length > 0) outputText = textParts.join("");
      }
    }

    const turnComplete = Boolean(sc.turnComplete);
    const interrupted = Boolean(sc.interrupted);

    if (interim?.text || inputTr?.text || outputText || turnComplete || interrupted) {
      this.events.onTranscription?.({
        tMs: this.now(),
        interimInputText: interim?.text,
        inputText: inputTr?.text,
        inputFinished: inputTr?.finished,
        outputText,
        outputFinished: outputTr?.finished,
        turnComplete,
        interrupted,
      });
    }

    // If a draining socket finishes its in-flight turn early, close it cleanly right away.
    if (role === "draining" && turnComplete && this.drainingSockets.has(sock)) {
      this.drainingSockets.delete(sock);
      try {
        sock.close(1000, "draining turn complete");
      } catch {
        // ignore
      }
    }
  }
}
