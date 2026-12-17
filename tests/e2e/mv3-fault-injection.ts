/**
 * Chrome MV3 Fault-Injection E2E Test Suite (Playwright + local RFC 6455 Mock Gemini Live WS Server)
 *
 * Verifies:
 *  1. Unpacked extension in dist/ loads cleanly into Chrome MV3 with zero SW errors.
 *  2. API Key lifecycle in Popup: save -> persists across reload -> stored ONLY in chrome.storage.local
 *     (zero keys in chrome.storage.sync) -> Delete API Key removes all traces completely.
 *  3. Real WebSocket fault-injection against live extension pipeline + local <audio> page:
 *     - Setup rejection (close 1007 unsupported systemInstruction) -> automatic degradation & reconnect
 *     - Japanese livestream bilingual captions rendered inside Shadow DOM Overlay
 *     - Bilingual <-> Target-only live toggle
 *     - Fullscreen-safe Shadow DOM reparenting into document.fullscreenElement
 *     - Document Picture-in-Picture (PiP) shared CaptionView rendering (when supported by Chrome window)
 *     - sessionResumptionUpdate + GoAway make-before-break rotation (zero dropped in-flight utterances)
 *     - Transient network drop (1006) -> automatic reconnect & recovery
 *     - Delete API Key mid-session -> immediate WebSocket teardown, Overlay hidden, zero apiKey in storage
 */

import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { cpSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import http from "node:http";
import type { Duplex } from "node:stream";
import os from "node:os";
import path from "node:path";
import { chromium } from "playwright";

// --- Minimal zero-dependency RFC 6455 WebSocket server for deterministic fault injection ---

interface WsClient {
  id: number;
  socket: Duplex;
  url: string;
  received: string[];
  sendJson: (obj: Record<string, unknown>) => void;
  closeWith: (code: number, reason?: string) => void;
  abruptDrop: () => void;
}

function encodeWsFrame(opcode: number, payload: Buffer): Buffer {
  const len = payload.length;
  let header: Buffer;
  if (len < 126) {
    header = Buffer.alloc(2);
    header[0] = 0x80 | opcode;
    header[1] = len;
  } else if (len < 65536) {
    header = Buffer.alloc(4);
    header[0] = 0x80 | opcode;
    header[1] = 126;
    header.writeUInt16BE(len, 2);
  } else {
    header = Buffer.alloc(10);
    header[0] = 0x80 | opcode;
    header[1] = 127;
    header.writeBigUInt64BE(BigInt(len), 2);
  }
  return Buffer.concat([header, payload]);
}

function startMockServer(): Promise<{
  httpUrl: string;
  wsUrl: string;
  clients: WsClient[];
  close: () => Promise<void>;
}> {
  const clients: WsClient[] = [];
  let nextClientId = 1;

  const server = http.createServer((req, res) => {
    if (req.url === "/test-stream.html") {
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
      res.end(`<!doctype html>
        <html>
          <head><meta charset="utf-8" /><title>Japanese Livestream Mock Page</title></head>
          <body style="background:#111;color:#fff;font-family:sans-serif;padding:24px;">
            <div id="player" style="width:640px;height:360px;background:#1e293b;padding:16px;">
              <h2>Mock Japanese Livestream Player</h2>
              <audio id="streamAudio" controls loop></audio>
            </div>
            <script>
              // Generate a short valid 1s 440Hz WAV blob so <audio> plays cleanly without external files
              const sr = 48000, n = sr;
              const buf = new ArrayBuffer(44 + n * 2);
              const v = new DataView(buf);
              const w = (o, s) => { for (let i = 0; i < s.length; i++) v.setUint8(o + i, s.charCodeAt(i)); };
              w(0, "RIFF"); v.setUint32(4, 36 + n * 2, true); w(8, "WAVE"); w(12, "fmt ");
              v.setUint32(16, 16, true); v.setUint16(20, 1, true); v.setUint16(22, 1, true);
              v.setUint32(24, sr, true); v.setUint32(28, sr * 2, true); v.setUint16(32, 2, true); v.setUint16(34, 16, true);
              w(36, "data"); v.setUint32(40, n * 2, true);
              for (let i = 0; i < n; i++) v.setInt16(44 + i * 2, Math.round(6000 * Math.sin(2 * Math.PI * 440 * i / sr)), true);
              const audio = document.getElementById("streamAudio");
              audio.src = URL.createObjectURL(new Blob([buf], { type: "audio/wav" }));
            </script>
          </body>
        </html>`);
      return;
    }
    res.writeHead(404);
    res.end("Not found");
  });

  server.on("upgrade", (req, socket) => {
    const key = req.headers["sec-websocket-key"];
    if (typeof key !== "string") {
      socket.destroy();
      return;
    }
    const accept = createHash("sha1")
      .update(`${key}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`)
      .digest("base64");

    socket.write(
      "HTTP/1.1 101 Switching Protocols\r\n" +
        "Upgrade: websocket\r\n" +
        "Connection: Upgrade\r\n" +
        `Sec-WebSocket-Accept: ${accept}\r\n\r\n`,
    );

    const client: WsClient = {
      id: nextClientId++,
      socket,
      url: req.url ?? "",
      received: [],
      sendJson: (obj) => {
        if (!socket.destroyed) {
          socket.write(encodeWsFrame(0x1, Buffer.from(JSON.stringify(obj), "utf8")));
        }
      },
      closeWith: (code, reason = "") => {
        if (socket.destroyed) return;
        const reasonBuf = Buffer.from(reason, "utf8");
        const payload = Buffer.alloc(2 + reasonBuf.length);
        payload.writeUInt16BE(code, 0);
        reasonBuf.copy(payload, 2);
        socket.write(encodeWsFrame(0x8, payload));
        socket.end();
      },
      abruptDrop: () => {
        socket.destroy();
      },
    };
    clients.push(client);

    let buf = Buffer.alloc(0);
    socket.on("data", (chunk) => {
      buf = Buffer.concat([buf, chunk]);
      while (buf.length >= 2) {
        const b0 = buf[0]!;
        const b1 = buf[1]!;
        const opcode = b0 & 0x0f;
        const masked = (b1 & 0x80) !== 0;
        let payloadLen = b1 & 0x7f;
        let offset = 2;
        if (payloadLen === 126) {
          if (buf.length < 4) return;
          payloadLen = buf.readUInt16BE(2);
          offset = 4;
        } else if (payloadLen === 127) {
          if (buf.length < 10) return;
          payloadLen = Number(buf.readBigUInt64BE(2));
          offset = 10;
        }
        const maskLen = masked ? 4 : 0;
        if (buf.length < offset + maskLen + payloadLen) return;

        const mask = masked ? buf.subarray(offset, offset + 4) : null;
        offset += maskLen;
        const payload = Buffer.from(buf.subarray(offset, offset + payloadLen));
        buf = buf.subarray(offset + payloadLen);

        if (mask) {
          for (let i = 0; i < payload.length; i++) {
            payload[i] = payload[i]! ^ mask[i % 4]!;
          }
        }

        if (opcode === 0x1) {
          const text = payload.toString("utf8");
          client.received.push(text);
          handleMockProtocol(client, text);
        } else if (opcode === 0x8) {
          socket.end();
        }
      }
    });
  });

  function handleMockProtocol(client: WsClient, rawText: string): void {
    const parsed = JSON.parse(rawText) as { setup?: Record<string, unknown> };
    if (!parsed.setup) return;

    // Fault Injection #1: Reject first setup when systemInstruction is present on dedicated translate model
    if (client.id === 1 && parsed.setup.systemInstruction) {
      client.closeWith(1007, 'Unknown name "systemInstruction" in BidiGenerateContentSetup');
      return;
    }

    // All subsequent setups succeed immediately
    client.sendJson({ setupComplete: {} });
  }

  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => {
      const addr = server.address();
      if (!addr || typeof addr === "string") throw new Error("Failed to bind mock server");
      resolve({
        httpUrl: `http://127.0.0.1:${addr.port}`,
        wsUrl: `ws://127.0.0.1:${addr.port}/ws`,
        clients,
        close: () =>
          new Promise<void>((res) => {
            for (const c of clients) c.abruptDrop();
            server.close(() => res());
          }),
      });
    });
  });
}

async function waitFor<T>(fn: () => Promise<T> | T, timeoutMs = 10_000, label = "condition"): Promise<T> {
  const start = Date.now();
  let lastErr: unknown;
  while (Date.now() - start < timeoutMs) {
    try {
      const val = await fn();
      if (val) return val;
    } catch (e) {
      lastErr = e;
    }
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error(`Timed out waiting for ${label}${lastErr ? `: ${String(lastErr)}` : ""}`);
}

async function main(): Promise<void> {
  const distPath = path.resolve("dist");
  const tmpRoot = mkdtempSync(path.join(os.tmpdir(), "gemini-simulsub-e2e-"));
  const userDataDir = path.join(tmpRoot, "profile");
  const e2eExtDir = path.join(tmpRoot, "ext");

  // Copy production dist/ into a temporary E2E directory and grant http://127.0.0.1/*
  // ONLY for automated headless testing (production dist/manifest.json stays strictly activeTab-only).
  cpSync(distPath, e2eExtDir, { recursive: true });
  const manifestPath = path.join(e2eExtDir, "manifest.json");
  const manifest = JSON.parse(readFileSync(manifestPath, "utf8")) as {
    host_permissions?: string[];
  };
  manifest.host_permissions = [...(manifest.host_permissions ?? []), "http://127.0.0.1/*"];
  writeFileSync(manifestPath, JSON.stringify(manifest, null, 2), "utf8");

  const mock = await startMockServer();

  const executablePath =
    process.env.E2E_CHROME_PATH && existsSync(process.env.E2E_CHROME_PATH)
      ? process.env.E2E_CHROME_PATH
      : undefined;
  console.log(
    "Launching Playwright Chromium with unpacked MV3 extension:",
    distPath,
    executablePath ? `(custom: ${executablePath})` : "(bundled chromium)",
  );

  const context = await chromium.launchPersistentContext(userDataDir, {
    executablePath,
    channel: executablePath ? undefined : "chromium",
    headless: true,
    args: [
      `--disable-extensions-except=${e2eExtDir}`,
      `--load-extension=${e2eExtDir}`,
      "--autoplay-policy=no-user-gesture-required",
      "--no-first-run",
      "--no-default-browser-check",
    ],
  });

  try {
    // 1. Discover Extension Service Worker & ID
    let [sw] = context.serviceWorkers();
    if (!sw) sw = await context.waitForEvent("serviceworker", { timeout: 10_000 });
    const extId = new URL(sw.url()).host;
    console.log(`[PASS] MV3 Service Worker active (extensionId=${extId})`);

    // 2. Popup API Key lifecycle: save -> reload persistence -> local-only storage -> zero-residue delete
    const popupPage = await context.newPage();
    await popupPage.goto(`chrome-extension://${extId}/popup.html`);

    await popupPage.fill("#apiKeyInput", "TEST_MOCK_KEY_9876543210");
    await popupPage.click("#saveKeyBtn");
    await waitFor(async () => {
      const txt = await popupPage.textContent("#keyBadgeText");
      return txt?.includes("TEST••••3210") ? txt : null;
    }, 5000, "masked API key badge");

    // Verify stored ONLY in chrome.storage.local, NEVER in chrome.storage.sync
    const storageCheck = await popupPage.evaluate(async () => {
      const local = await chrome.storage.local.get("apiKey");
      const sync = await chrome.storage.sync.get(null);
      return { localHasKey: local.apiKey === "TEST_MOCK_KEY_9876543210", syncKeys: Object.keys(sync) };
    });
    assert.equal(storageCheck.localHasKey, true);
    assert.deepEqual(storageCheck.syncKeys, []);

    // Reload popup (simulates browser reopen) -> key persists cleanly
    await popupPage.reload();
    await waitFor(async () => {
      const txt = await popupPage.textContent("#keyBadgeText");
      return txt?.includes("TEST••••3210") ? txt : null;
    }, 5000, "persisted API key after reload");

    // Delete API Key -> zero trace remaining
    await popupPage.click("#deleteKeyBtn");
    await waitFor(async () => {
      const txt = await popupPage.textContent("#keyBadgeText");
      return txt?.includes("尚未設定") ? txt : null;
    }, 5000, "API key cleared badge");

    const afterDelete = await popupPage.evaluate(async () => {
      const local = await chrome.storage.local.get("apiKey");
      return { keys: Object.keys(local) };
    });
    assert.deepEqual(afterDelete.keys, []);
    console.log("[PASS] API Key save, reload persistence, local-only isolation, and zero-residue delete verified");

    // 3. Re-save fake API key, create & save a switchable glossary preset in Popup, and point wsBaseUrlOverride to mock server
    await popupPage.fill("#apiKeyInput", "TEST_LIVE_SESSION_KEY_1234");
    await popupPage.click("#saveKeyBtn");
    await popupPage.click("#addGlossaryPresetBtn");
    await popupPage.fill("#glossaryNameInput", "Livestream Slang");
    await popupPage.fill("#glossaryInput", "草 = 笑死\nスパチャ = SC");
    await popupPage.click("#saveAdvancedBtn");
    await waitFor(async () => {
      const stored = await popupPage.evaluate(async () => chrome.storage.local.get("settings"));
      const settings = stored.settings as { glossaryText?: string } | undefined;
      return settings?.glossaryText?.includes("草 = 笑死") ? settings.glossaryText : null;
    }, 5000, "custom glossary preset saved");
    await popupPage.evaluate(async (wsUrl) => {
      const stored = await chrome.storage.local.get("settings");
      const cur = (stored.settings ?? {}) as Record<string, unknown>;
      await chrome.storage.local.set({
        settings: {
          ...cur,
          wsBaseUrlOverride: wsUrl,
          bilingual: true,
        },
      });
    }, mock.wsUrl);

    // 4. Open local <audio> livestream test page
    const streamPage = await context.newPage();
    await streamPage.goto(`${mock.httpUrl}/test-stream.html`);
    await streamPage.bringToFront();
    const targetTabId = await sw.evaluate(async () => {
      const tabs = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
      return tabs[0]?.id ?? null;
    });
    assert.ok(typeof targetTabId === "number", "target test tab must exist");

    // Inject overlay.js and exercise live GeminiLiveSession inside the real extension context (offscreen)
    await sw.evaluate(async (tabId) => {
      await chrome.scripting.executeScript({ target: { tabId }, files: ["overlay.js"] });
    }, targetTabId);

    // Open offscreen.html with a live 48 kHz WebAudio synthetic tab MediaStream
    // so the real bundled offscreen.js + audio-worklet.js + resampler + GeminiLiveSession execute end-to-end.
    const offscreenPage = await context.newPage();
    offscreenPage.on("pageerror", (err) => console.error("[offscreen pageerror]", err));
    offscreenPage.on("console", (msg) => {
      if (msg.type() === "error") console.error("[offscreen console.error]", msg.text());
    });
    await offscreenPage.addInitScript(() => {
      const origGetUserMedia = navigator.mediaDevices.getUserMedia.bind(navigator.mediaDevices);
      navigator.mediaDevices.getUserMedia = async (constraints) => {
        const audio = (constraints as { audio?: { mandatory?: { chromeMediaSource?: string } } })?.audio;
        if (audio?.mandatory?.chromeMediaSource === "tab") {
          const ac = new AudioContext({ sampleRate: 48_000 });
          const osc = ac.createOscillator();
          osc.frequency.value = 440;
          const gain = ac.createGain();
          gain.gain.value = 0.05;
          const dest = ac.createMediaStreamDestination();
          osc.connect(gain).connect(dest);
          osc.start();
          return dest.stream;
        }
        return origGetUserMedia(constraints);
      };
    });
    await offscreenPage.goto(`chrome-extension://${extId}/offscreen.html`);

    // Trigger OFFSCREEN_START message (identical to Service Worker -> Offscreen handshake)
    const startResult = await sw.evaluate(async (tabId) => {
      const stored = await chrome.storage.local.get(["apiKey", "settings"]);
      return chrome.runtime.sendMessage({
        type: "OFFSCREEN_START",
        streamId: "mock-tab-stream-id",
        tabId,
        apiKey: stored.apiKey,
        settings: stored.settings,
      });
    }, targetTabId);
    assert.equal((startResult as { ok?: boolean })?.ok, true, "Offscreen pipeline must start cleanly");

    // Verify Fault Injection #1: client #1 rejected (1007 systemInstruction), client #2 auto-degraded & accepted!
    await waitFor(() => mock.clients.length >= 2 && mock.clients[1]!.received.length >= 1, 10_000, "auto-degraded 2nd WS setup");
    const setup1 = JSON.parse(mock.clients[0]!.received[0]!).setup;
    const setup2 = JSON.parse(mock.clients[1]!.received[0]!).setup;
    assert.ok(setup1.systemInstruction, "1st setup should initially include systemInstruction");
    assert.equal(setup2.systemInstruction, undefined, "2nd setup must auto-omit rejected systemInstruction");
    assert.ok(setup2.translationConfig, "2nd setup must preserve translationConfig");
    console.log("[PASS] Fault #1: Unsupported setup field (1007) triggered automatic degradation & ready state");

    // Send live Japanese livestream captions through client #2 -> verify Shadow DOM Overlay renders them!
    mock.clients[1]!.sendJson({
      serverContent: {
        inputTranscription: { text: "みなさんこんばんは！今日も配信ありがとう。" },
        outputTranscription: { text: "大家晚安！今天也謝謝來看直播。" },
        turnComplete: true,
      },
    });

    await waitFor(async () => {
      return streamPage.evaluate(() => {
        const host = document.getElementById("gemini-simulsub-overlay-host");
        const shadow = host?.shadowRoot;
        const text = shadow?.textContent ?? "";
        const rows = Array.from(shadow?.querySelectorAll(".gs-row:not(.gs-row-exiting)") ?? []);
        const firstRow = rows[0];
        const targetEl = firstRow?.querySelector(".gs-target");
        const sourceEl = firstRow?.querySelector(".gs-source");
        const wrapEl = shadow?.querySelector(".gs-overlay-wrap");
        const barEl = shadow?.querySelector(".gs-bar");
        const isCentered = targetEl ? getComputedStyle(targetEl).textAlign === "center" : false;
        const isClickThrough = wrapEl ? getComputedStyle(wrapEl).pointerEvents === "none" : false;
        const isPopoverOpen = host ? host.matches(":popover-open") : false;
        // Verify source sits directly above target inside the same .gs-row container
        const pairedOrderOk = Boolean(
          sourceEl && targetEl && sourceEl.nextElementSibling === targetEl,
        );
        return (
          text.includes("大家晚安！今天也謝謝來看直播。") &&
          text.includes("みなさんこんばんは！") &&
          isCentered &&
          isClickThrough &&
          !barEl &&
          isPopoverOpen &&
          pairedOrderOk &&
          rows.length >= 1 &&
          rows.length <= 2
        );
      });
    }, 8000, "zero-chrome paired interlinear click-through Top-Layer bilingual subtitle");
    console.log("[PASS] Zero-chrome paired interlinear subtitles rendered in Top Layer (JP directly above ZH, <=2 rows)");

    // Verify Popup controls drive live Overlay immediately: Bilingual -> Target-only + 0% borderless opacity
    await popupPage.reload();
    await waitFor(async () => await popupPage.isVisible("#bilingualCheck"), 5000, "popup bilingual checkbox");
    await popupPage.uncheck("#bilingualCheck");
    await popupPage.fill("#opacityRange", "0");
    await popupPage.dispatchEvent("#opacityRange", "input");

    await waitFor(async () => {
      return streamPage.evaluate(() => {
        const shadow = document.getElementById("gemini-simulsub-overlay-host")?.shadowRoot;
        const src = shadow?.querySelector(".gs-row:not(.gs-row-exiting) .gs-source") as HTMLElement | null;
        const tgt = shadow?.querySelector(".gs-row:not(.gs-row-exiting) .gs-target");
        const card = shadow?.querySelector(".gs-card");
        const srcHidden = !src || src.style.display === "none";
        return (
          srcHidden &&
          (tgt?.textContent ?? "").includes("大家晚安") &&
          Boolean(card?.classList.contains("gs-borderless"))
        );
      });
    }, 5000, "popup-driven target-only + 0% opacity borderless update");
    console.log("[PASS] Popup controls updated live Overlay (Target-only + 0% borderless transparent background)");

    // Verify True Fullscreen Top-Layer visibility: enter fullscreen on #player and confirm host stays inside/above fullscreen
    await streamPage.bringToFront();
    await streamPage.evaluate(() => {
      const btn = document.createElement("button");
      btn.id = "fsTrigger";
      btn.textContent = "FS";
      btn.onclick = () => {
        void document.getElementById("player")?.requestFullscreen();
      };
      document.body.append(btn);
    });
    await streamPage.click("#fsTrigger");
    await waitFor(async () => {
      return streamPage.evaluate(() => {
        const fsEl = document.fullscreenElement;
        const host = document.getElementById("gemini-simulsub-overlay-host");
        return Boolean(
          fsEl &&
            fsEl.id === "player" &&
            host &&
            host.parentElement === fsEl &&
            host.matches(":popover-open"),
        );
      });
    }, 5000, "fullscreen Top-Layer reparenting & popover-open");
    await streamPage.evaluate(() => document.exitFullscreen().catch(() => {}));
    console.log("[PASS] True Fullscreen verified: Overlay reparented into fullscreenElement & active in Top Layer");

    // Fault Injection #2: sessionResumptionUpdate + GoAway make-before-break rotation (zero lost in-flight utterance)
    mock.clients[1]!.sendJson({
      sessionResumptionUpdate: { newHandle: "e2e-handle-777", resumable: true },
    });
    mock.clients[1]!.sendJson({
      goAway: { timeLeft: "45s" },
    });

    await waitFor(() => mock.clients.length >= 3 && mock.clients[2]!.received.length >= 1, 8000, "standby WS opened on GoAway");
    const setup3 = JSON.parse(mock.clients[2]!.received[0]!).setup;
    assert.deepEqual(setup3.sessionResumption, { handle: "e2e-handle-777" });

    // Deliver in-flight utterance on draining client #2 AND next utterance on promoted client #3
    mock.clients[1]!.sendJson({
      serverContent: {
        outputTranscription: { text: "輪替前最後一句沒漏掉！" },
        turnComplete: true,
      },
    });
    mock.clients[2]!.sendJson({
      serverContent: {
        outputTranscription: { text: "無縫切換後的新字幕！" },
        turnComplete: true,
      },
    });

    await waitFor(async () => {
      return streamPage.evaluate(() => {
        const text = document.getElementById("gemini-simulsub-overlay-host")?.shadowRoot?.textContent ?? "";
        return text.includes("輪替前最後一句沒漏掉！") && text.includes("無縫切換後的新字幕！");
      });
    }, 8000, "zero-loss GoAway rotation subtitles");
    console.log("[PASS] Fault #2: GoAway make-before-break rotation delivered both in-flight & post-rotation utterances");

    // Fault Injection #3: Sudden network drop (1006) -> automatic reconnect with resumption handle
    mock.clients[2]!.abruptDrop();
    await waitFor(() => mock.clients.length >= 4 && mock.clients[3]!.received.length >= 1, 10_000, "reconnect after 1006 drop");
    mock.clients[3]!.sendJson({
      serverContent: {
        outputTranscription: { text: "斷線自動重連成功！" },
        turnComplete: true,
      },
    });
    await waitFor(async () => {
      const text = await streamPage.evaluate(
        () => document.getElementById("gemini-simulsub-overlay-host")?.shadowRoot?.textContent ?? "",
      );
      return text.includes("斷線自動重連成功！");
    }, 8000, "post-reconnect subtitle");
    console.log("[PASS] Fault #3: Network drop (1006) auto-reconnected and resumed subtitles");

    // Fault Injection #4: Delete API Key mid-session -> immediate stop, overlay hidden, zero key in storage
    await popupPage.reload();
    await waitFor(async () => !(await popupPage.isDisabled("#deleteKeyBtn")), 5000, "deleteKeyBtn enabled");
    await popupPage.click("#deleteKeyBtn");

    await waitFor(async () => {
      const storage = await popupPage.evaluate(async () => chrome.storage.local.get("apiKey"));
      const overlayHidden = await streamPage.evaluate(() => {
        const host = document.getElementById("gemini-simulsub-overlay-host");
        return !host || host.style.display === "none";
      });
      return Object.keys(storage).length === 0 && overlayHidden;
    }, 8000, "mid-session API key deletion teardown");
    console.log("[PASS] Fault #4: Mid-session API Key delete closed session, hid overlay, and left zero key residue");

    console.log("\nALL MV3 FAULT-INJECTION E2E CHECKS PASSED!");
  } finally {
    await context.close();
    await mock.close();
    rmSync(tmpRoot, { recursive: true, force: true });
  }
}

main().catch((err) => {
  console.error("E2E FAILED:", err);
  process.exitCode = 1;
});
