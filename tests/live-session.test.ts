import { describe, expect, it, vi } from "vitest";
import {
  GeminiLiveSession,
  SOCKET_READY_STATE_OPEN,
  type SocketLike,
} from "../src/core/live-session.ts";
import { inferModelProfile } from "../src/core/model-registry.ts";

class MockSocket implements SocketLike {
  readyState = 0; // CONNECTING
  sent: string[] = [];
  closedWith: { code?: number; reason?: string } | null = null;
  onopen: ((ev: unknown) => void) | null = null;
  onmessage: ((ev: { data: unknown }) => void) | null = null;
  onerror: ((ev: unknown) => void) | null = null;
  onclose: ((ev: { code: number; reason: string }) => void) | null = null;

  constructor(readonly url: string) {}

  open(): void {
    this.readyState = SOCKET_READY_STATE_OPEN;
    this.onopen?.({});
  }

  receive(payload: Record<string, unknown>): void {
    this.onmessage?.({ data: JSON.stringify(payload) });
  }

  serverClose(code: number, reason: string): void {
    this.readyState = 3;
    this.onclose?.({ code, reason });
  }

  send(data: string): void {
    this.sent.push(data);
  }

  close(code?: number, reason?: string): void {
    this.readyState = 3;
    this.closedWith = { code, reason };
  }
}

describe("GeminiLiveSession state machine", () => {
  it("automatically degrades unsupported systemInstruction and succeeds on retry", async () => {
    const sockets: MockSocket[] = [];
    const degradedReasons: string[] = [];

    const session = new GeminiLiveSession(
      {
        apiKey: "test-key",
        profile: inferModelProfile("gemini-4-live-translate"),
        setupOptions: {
          targetLanguageCode: "zh-TW",
          glossaryText: "草 = 笑死",
        },
        createSocket: (url) => {
          const s = new MockSocket(url);
          sockets.push(s);
          return s;
        },
      },
      {
        onDegraded: (reason) => degradedReasons.push(reason),
      },
    );

    session.start();
    expect(sockets).toHaveLength(1);
    sockets[0]!.open();
    const firstSetup = JSON.parse(sockets[0]!.sent[0]!).setup;
    expect(firstSetup.systemInstruction).toBeDefined();

    // Server rejects systemInstruction
    sockets[0]!.serverClose(1007, 'Unknown name "systemInstruction" in BidiGenerateContentSetup');
    expect(degradedReasons).toHaveLength(1);
    expect(sockets).toHaveLength(2);

    sockets[1]!.open();
    const secondSetup = JSON.parse(sockets[1]!.sent[0]!).setup;
    expect(secondSetup.systemInstruction).toBeUndefined();
    expect(secondSetup.translationConfig).toBeDefined();

    sockets[1]!.receive({ setupComplete: {} });
    await Promise.resolve();
    expect(session.getState()).toBe("ready");
    session.close(true);
  });

  it("sends sparse silence keepalive past 120s inactivity window", async () => {
    let clockMs = 1000;
    const sockets: MockSocket[] = [];
    const keepalives: number[] = [];

    const session = new GeminiLiveSession(
      {
        apiKey: "test-key",
        profile: inferModelProfile("gemini-4-live-translate"),
        setupOptions: { targetLanguageCode: "zh-TW" },
        keepaliveIntervalMs: 45_000,
        now: () => clockMs,
        createSocket: (url) => {
          const s = new MockSocket(url);
          sockets.push(s);
          return s;
        },
      },
      { onKeepaliveSent: (count) => keepalives.push(count) },
    );

    session.start();
    sockets[0]!.open();
    sockets[0]!.receive({ setupComplete: {} });
    await Promise.resolve();

    // Simulate 140s of pure silence without sending speech chunks
    clockMs += 40_000;
    expect(session.checkKeepalive(clockMs)).toBe(false);

    clockMs += 5_000; // 45s
    expect(session.checkKeepalive(clockMs)).toBe(true);

    clockMs += 45_000; // 90s
    expect(session.checkKeepalive(clockMs)).toBe(true);

    clockMs += 45_000; // 135s (> 120s)
    expect(session.checkKeepalive(clockMs)).toBe(true);

    expect(keepalives).toEqual([1, 2, 3]);
    // 1 setup frame + 3 sparse silence frames (instead of 1,350 continuous frames!)
    expect(sockets[0]!.sent).toHaveLength(4);
    session.close(true);
  });

  it("performs GoAway make-before-break rotation with zero dropped in-flight utterances", async () => {
    const sockets: MockSocket[] = [];
    const receivedOutputs: string[] = [];

    const session = new GeminiLiveSession(
      {
        apiKey: "test-key",
        profile: inferModelProfile("gemini-4-live-translate"),
        setupOptions: { targetLanguageCode: "zh-TW" },
        createSocket: (url) => {
          const s = new MockSocket(url);
          sockets.push(s);
          return s;
        },
      },
      {
        onTranscription: (ev) => {
          if (ev.outputText) receivedOutputs.push(ev.outputText);
        },
      },
    );

    session.start();
    sockets[0]!.open();
    sockets[0]!.receive({ setupComplete: {} });
    await Promise.resolve();

    // Server sends resumption handle, then goAway
    sockets[0]!.receive({ sessionResumptionUpdate: { newHandle: "handle-abc-123", resumable: true } });
    sockets[0]!.receive({ goAway: { timeLeft: "50s" } });
    await Promise.resolve();

    expect(session.getState()).toBe("rotating");
    expect(sockets).toHaveLength(2);

    // Standby socket opens and sends setup containing the cached resumption handle
    sockets[1]!.open();
    const standbySetup = JSON.parse(sockets[1]!.sent[0]!).setup;
    expect(standbySetup.sessionResumption).toEqual({ handle: "handle-abc-123" });

    // Standby completes setup -> promoted atomically while sockets[0] stays draining!
    sockets[1]!.receive({ setupComplete: {} });
    await Promise.resolve();
    expect(session.getState()).toBe("ready");

    // New audio goes to sockets[1]
    const pcm = new Int16Array(1600);
    expect(session.sendAudioPcm16(pcm)).toBe(true);
    expect(sockets[1]!.sent).toHaveLength(2); // setup + audio

    // Meanwhile, an in-flight utterance finishes arriving on the draining old socket sockets[0]
    sockets[0]!.receive({
      serverContent: {
        outputTranscription: { text: "剛才說到一半的句子完整收到！" },
        turnComplete: true,
      },
    });
    await Promise.resolve();

    // New utterance arrives on sockets[1]
    sockets[1]!.receive({
      serverContent: {
        outputTranscription: { text: "輪替後的新句子也正常收到！" },
        turnComplete: true,
      },
    });
    await Promise.resolve();

    expect(receivedOutputs).toEqual([
      "剛才說到一半的句子完整收到！",
      "輪替後的新句子也正常收到！",
    ]);
    // Draining socket closed cleanly right after its turnComplete
    expect(sockets[0]!.closedWith?.code).toBe(1000);
    session.close(true);
  });

  it("reconnects on transient drop using saved resumption handle and stops immediately on purge", async () => {
    vi.useFakeTimers();
    try {
      const sockets: MockSocket[] = [];
      const session = new GeminiLiveSession({
        apiKey: "test-key",
        profile: inferModelProfile("gemini-2.5-flash-native-audio-preview-12-2025"),
        setupOptions: { targetLanguageCode: "zh-TW" },
        reconnectBaseDelayMs: 500,
        createSocket: (url) => {
          const s = new MockSocket(url);
          sockets.push(s);
          return s;
        },
      });

      session.start();
      sockets[0]!.open();
      sockets[0]!.receive({ setupComplete: {} });
      sockets[0]!.receive({ sessionResumptionUpdate: { newHandle: "resume-999", resumable: true } });
      await Promise.resolve();

      // Sudden network drop (1006)
      sockets[0]!.serverClose(1006, "network drop");
      expect(session.getState()).toBe("reconnecting");

      vi.advanceTimersByTime(500);
      expect(sockets).toHaveLength(2);
      sockets[1]!.open();
      const resumedSetup = JSON.parse(sockets[1]!.sent[0]!).setup;
      expect(resumedSetup.sessionResumption).toEqual({ handle: "resume-999" });

      // User deletes API key -> close(true) purges credentials & prevents further restarts
      session.close(true);
      expect(session.getState()).toBe("closed");
      session.start();
      expect(session.getState()).toBe("error");
    } finally {
      vi.useRealTimers();
    }
  });
});
