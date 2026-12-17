/**
 * Experiment 4: Sparse Keepalive & Session Resumption Handoff Probe
 *
 * Tests whether sending sparse 16 kHz Int16 silence frames keeps a Gemini Live WebSocket
 * alive past the 120-second inactivity timeout without triggering phantom transcriptions,
 * and validates sessionResumptionUpdate handle capture + reconnection handoff.
 *
 * Usage:
 *   pnpm run exp:keepalive -- --model models/gemini-4-live-translate --interval-sec 45 --duration-sec 140 --frame-ms 100
 *   pnpm run exp:keepalive -- --model models/gemini-4-live-translate --interval-sec 0 --duration-sec 140   # control (expect close 1008 around 120s)
 */

import {
  type ApiVersion,
  buildLiveWsUrl,
  int16ToBase64,
  normalizeModelResource,
  parseCliArgs,
  resolveApiKey,
  sleep,
} from "./common.ts";

async function main(): Promise<void> {
  const args = parseCliArgs(process.argv.slice(2));
  const modelArg = typeof args.model === "string" ? args.model : "";
  if (!modelArg) {
    console.error(
      "Usage: pnpm run exp:keepalive -- --model <model> [--interval-sec 45] [--duration-sec 140] [--frame-ms 100] [--mode translate|prompt] [--target zh-TW] [--test-resume]",
    );
    process.exitCode = 1;
    return;
  }

  const version = (typeof args.version === "string" ? args.version : "v1beta") as ApiVersion;
  const intervalSec = typeof args["interval-sec"] === "string" ? Number(args["interval-sec"]) : 45;
  const durationSec = typeof args["duration-sec"] === "string" ? Number(args["duration-sec"]) : 140;
  const frameMs = typeof args["frame-ms"] === "string" ? Number(args["frame-ms"]) : 100;
  const mode = typeof args.mode === "string" ? args.mode : "translate";
  const targetLang = typeof args.target === "string" ? args.target : "zh-TW";
  const testResume = args["test-resume"] === true;

  const { apiKey } = resolveApiKey(
    typeof args["api-key-env"] === "string" ? args["api-key-env"] : undefined,
  );

  const setup: Record<string, unknown> = {
    model: normalizeModelResource(modelArg),
    generationConfig: { responseModalities: ["AUDIO"] },
    inputAudioTranscription: {},
    outputAudioTranscription: {},
    sessionResumption: {},
  };

  if (mode === "translate") {
    setup.translationConfig = { targetLanguageCode: targetLang, echoTargetLanguage: false };
  } else {
    setup.systemInstruction = {
      parts: [{ text: `Simultaneously translate speech into ${targetLang}. Stay silent during silence.` }],
    };
  }

  console.log(
    `=== Experiment 4: Keepalive Probe (${normalizeModelResource(modelArg)}, interval=${intervalSec}s, frame=${frameMs}ms, window=${durationSec}s) ===`,
  );

  const t0 = performance.now();
  const elapsedSec = () => (performance.now() - t0) / 1000;
  const ws = new WebSocket(buildLiveWsUrl(apiKey, version));

  let setupReadyResolve!: () => void;
  const setupReady = new Promise<void>((res) => {
    setupReadyResolve = res;
  });

  let closed = false;
  let closeInfo: { atSec: number; code: number; reason: string } | null = null;
  let phantomInputCount = 0;
  let phantomOutputCount = 0;
  let latestResumptionHandle: string | null = null;
  let keepalivesSent = 0;

  ws.addEventListener("open", () => {
    ws.send(JSON.stringify({ setup }));
  });

  ws.addEventListener("message", async (event) => {
    const text =
      typeof event.data === "string"
        ? event.data
        : event.data instanceof Blob
          ? await event.data.text()
          : Buffer.from(event.data as ArrayBuffer).toString("utf8");
    const parsed = JSON.parse(text) as Record<string, unknown>;
    if ("setupComplete" in parsed) {
      console.log(`[${elapsedSec().toFixed(1)}s] setupComplete`);
      setupReadyResolve();
    }
    const resumeUpdate = parsed.sessionResumptionUpdate as { newHandle?: string; resumable?: boolean } | undefined;
    if (resumeUpdate?.newHandle) {
      latestResumptionHandle = resumeUpdate.newHandle;
      console.log(`[${elapsedSec().toFixed(1)}s] sessionResumptionUpdate (resumable=${resumeUpdate.resumable})`);
    }
    if ("goAway" in parsed) {
      console.log(`[${elapsedSec().toFixed(1)}s] goAway: ${JSON.stringify(parsed.goAway)}`);
    }
    const sc = parsed.serverContent as Record<string, unknown> | undefined;
    const inText = (sc?.inputTranscription as { text?: string } | undefined)?.text?.trim();
    const outText = (sc?.outputTranscription as { text?: string } | undefined)?.text?.trim();
    if (inText) {
      phantomInputCount++;
      console.log(`[${elapsedSec().toFixed(1)}s] PHANTOM_INPUT: ${JSON.stringify(inText)}`);
    }
    if (outText) {
      phantomOutputCount++;
      console.log(`[${elapsedSec().toFixed(1)}s] PHANTOM_OUTPUT: ${JSON.stringify(outText)}`);
    }
  });

  ws.addEventListener("close", (event) => {
    closed = true;
    closeInfo = { atSec: elapsedSec(), code: event.code, reason: event.reason };
    console.log(`[${closeInfo.atSec.toFixed(1)}s] WebSocket closed: code=${event.code}, reason=${event.reason}`);
  });

  await setupReady;

  const silenceSamples = Math.round((16_000 * frameMs) / 1000);
  const silenceB64 = int16ToBase64(new Int16Array(silenceSamples));
  let nextKeepaliveSec = intervalSec > 0 ? intervalSec : Infinity;

  while (!closed && elapsedSec() < durationSec) {
    if (elapsedSec() >= nextKeepaliveSec) {
      ws.send(
        JSON.stringify({
          realtimeInput: {
            audio: {
              mimeType: "audio/pcm;rate=16000",
              data: silenceB64,
            },
          },
        }),
      );
      keepalivesSent++;
      console.log(`[${elapsedSec().toFixed(1)}s] Sent silence keepalive #${keepalivesSent} (${frameMs}ms)`);
      nextKeepaliveSec += intervalSec;
    }
    await sleep(500);
  }

  const survived = !closed;
  const finalClose = closeInfo as { atSec: number; code: number; reason: string } | null;
  if (survived && ws.readyState === WebSocket.OPEN) {
    ws.close(1000, "keepalive probe complete");
  }

  console.log("\n--- Keepalive Summary ---");
  console.log(
    `Survived ${durationSec}s: ${survived ? "YES" : `NO (closed at ${finalClose?.atSec.toFixed(1)}s, code=${finalClose?.code})`}`,
  );
  console.log(`Keepalive frames sent: ${keepalivesSent}`);
  console.log(`Phantom transcriptions: input=${phantomInputCount}, output=${phantomOutputCount}`);
  console.log(`Captured resumption handle: ${latestResumptionHandle ? "YES" : "NO"}`);

  if (testResume && latestResumptionHandle) {
    console.log("\nTesting session resumption handshake with captured handle...");
    const ws2 = new WebSocket(buildLiveWsUrl(apiKey, version));
    const resumed = await new Promise<{ ok: boolean; detail: string }>((resolve) => {
      const timer = setTimeout(() => resolve({ ok: false, detail: "timeout" }), 10_000);
      ws2.addEventListener("open", () => {
        ws2.send(
          JSON.stringify({
            setup: {
              ...setup,
              sessionResumption: { handle: latestResumptionHandle },
            },
          }),
        );
      });
      ws2.addEventListener("message", async (ev) => {
        const txt = typeof ev.data === "string" ? ev.data : await (ev.data as Blob).text();
        if (txt.includes("setupComplete")) {
          clearTimeout(timer);
          ws2.close(1000, "resume verified");
          resolve({ ok: true, detail: "setupComplete received on resumed session" });
        }
      });
      ws2.addEventListener("close", (ev) => {
        clearTimeout(timer);
        resolve({ ok: false, detail: `closed code=${ev.code} reason=${ev.reason}` });
      });
    });
    console.log(`Resumption handshake: ${resumed.ok ? "PASS" : "FAIL"} (${resumed.detail})`);
  }
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : err);
  process.exitCode = 1;
});
