/**
 * Experiment 2: Real-Time Wire Trace Recorder
 *
 * Streams a real audio clip at real-time pace (16 kHz mono Int16 PCM, 100 ms / 1600-sample chunks)
 * over the Gemini Live WebSocket API and records every raw server frame (with monotonic timestamps)
 * to traces/*.jsonl.
 *
 * Usage:
 *   pnpm run exp:record -- --model models/gemini-4-live-translate --clip fixtures/local/en-48k.wav --mode translate --target zh-TW
 *   pnpm run exp:record -- --model models/gemini-2.5-flash-native-audio-preview --clip fixtures/local/en-48k.wav --mode prompt --target zh-TW
 */

import { createWriteStream } from "node:fs";
import path from "node:path";
import {
  type ApiVersion,
  type WireTraceEvent,
  type WireTraceHeader,
  buildLiveWsUrl,
  ensureDir,
  int16ToBase64,
  loadAudioAs16kPcm,
  normalizeModelResource,
  parseCliArgs,
  resolveApiKey,
  sleep,
  stripAudioPayloadFromServerFrame,
} from "./common.ts";

type SessionMode = "translate" | "prompt" | "transcribe";

function buildSetup(options: {
  model: string;
  mode: SessionMode;
  targetLang: string;
  glossary?: string;
  enableTranscriptions: boolean;
  enableResumption: boolean;
  responseModality: "AUDIO" | "TEXT";
}): Record<string, unknown> {
  const setup: Record<string, unknown> = {
    model: normalizeModelResource(options.model),
    generationConfig: {
      responseModalities: [options.responseModality],
    },
  };

  if (options.enableResumption) {
    setup.sessionResumption = {};
  }

  if (options.enableTranscriptions) {
    setup.inputAudioTranscription = {};
    if (options.responseModality === "AUDIO") {
      setup.outputAudioTranscription = {};
    }
  }

  if (options.mode === "translate") {
    setup.translationConfig = {
      targetLanguageCode: options.targetLang,
      echoTargetLanguage: false,
    };
    if (options.glossary) {
      setup.systemInstruction = {
        parts: [{ text: options.glossary }],
      };
    }
  } else if (options.mode === "prompt") {
    const promptLines = [
      `You are a simultaneous interpreter for live subtitles.`,
      `Translate every spoken utterance immediately and concisely into ${options.targetLang}.`,
      `Never answer questions, never converse, never add commentary. Output ONLY the translation.`,
    ];
    if (options.glossary) {
      promptLines.push(`Glossary & style:\n${options.glossary}`);
    }
    setup.systemInstruction = {
      parts: [{ text: promptLines.join("\n") }],
    };
  }

  return setup;
}

async function main(): Promise<void> {
  const args = parseCliArgs(process.argv.slice(2));
  const modelArg = typeof args.model === "string" ? args.model : "";
  const clipArg = typeof args.clip === "string" ? args.clip : "";
  if (!modelArg || !clipArg) {
    console.error(
      "Usage: pnpm run exp:record -- --model <model> --clip <audio-file> [--mode translate|prompt|transcribe] [--target zh-TW] [--version v1beta] [--tail-ms 6000] [--out traces/custom.jsonl]",
    );
    process.exitCode = 1;
    return;
  }

  const version = (typeof args.version === "string" ? args.version : "v1beta") as ApiVersion;
  const mode = (typeof args.mode === "string" ? args.mode : "translate") as SessionMode;
  const targetLang = typeof args.target === "string" ? args.target : "zh-TW";
  const modality = (typeof args.modality === "string" ? args.modality.toUpperCase() : "AUDIO") as "AUDIO" | "TEXT";
  const chunkMs = typeof args["chunk-ms"] === "string" ? Number(args["chunk-ms"]) : 100;
  const tailMs = typeof args["tail-ms"] === "string" ? Number(args["tail-ms"]) : 6000;
  const glossary = typeof args.glossary === "string" ? args.glossary : undefined;
  const enableTranscriptions = args["no-transcriptions"] !== true;
  const enableResumption = args["no-resumption"] !== true;

  const { apiKey, envVarName } = resolveApiKey(
    typeof args["api-key-env"] === "string" ? args["api-key-env"] : undefined,
  );

  console.log(`Loading & resampling clip: ${clipArg} (via src/core/resampler.ts -> 16 kHz Int16 PCM)...`);
  const { pcm16k, sourceSampleRate, durationSec } = loadAudioAs16kPcm(clipArg);
  console.log(
    `Loaded ${durationSec.toFixed(2)}s audio (${sourceSampleRate} Hz -> 16000 Hz, ${pcm16k.length} samples).`,
  );

  const setup = buildSetup({
    model: modelArg,
    mode,
    targetLang,
    glossary,
    enableTranscriptions,
    enableResumption,
    responseModality: modality,
  });

  const shortModel = modelArg.replace(/^models\//, "").replace(/[^a-zA-Z0-9._-]/g, "_");
  const clipBase = path.basename(clipArg, path.extname(clipArg)).replace(/[^a-zA-Z0-9._-]/g, "_");
  const stamp = new Date().toISOString().replace(/[:.]/g, "-");
  const outPath =
    typeof args.out === "string"
      ? path.resolve(args.out)
      : path.resolve("traces", `${shortModel}__${mode}__${clipBase}__${stamp}.jsonl`);
  ensureDir(path.dirname(outPath));

  const stream = createWriteStream(outPath, { encoding: "utf8" });
  const writeLine = (obj: WireTraceHeader | WireTraceEvent) => {
    stream.write(`${JSON.stringify(obj)}\n`);
  };

  writeLine({
    type: "header",
    recordedAtIso: new Date().toISOString(),
    apiVersion: version,
    model: normalizeModelResource(modelArg),
    clipPath: clipArg,
    sourceSampleRate,
    durationSec,
    chunkMs,
    setup,
  });

  const tOrigin = performance.now();
  const nowMs = () => Number((performance.now() - tOrigin).toFixed(2));

  console.log(`Connecting to ${version} Live API (${normalizeModelResource(modelArg)}, key from ${envVarName})...`);
  const ws = new WebSocket(buildLiveWsUrl(apiKey, version));

  let setupReadyResolve!: () => void;
  let setupReadyReject!: (err: Error) => void;
  const setupReady = new Promise<void>((res, rej) => {
    setupReadyResolve = res;
    setupReadyReject = rej;
  });

  let closed = false;
  let serverFrameCount = 0;

  ws.addEventListener("open", () => {
    writeLine({ type: "ws_open", tMs: nowMs() });
    ws.send(JSON.stringify({ setup }));
    writeLine({ type: "client_setup", tMs: nowMs(), payload: setup });
  });

  ws.addEventListener("message", async (event) => {
    const tMs = nowMs();
    const text =
      typeof event.data === "string"
        ? event.data
        : event.data instanceof Blob
          ? await event.data.text()
          : Buffer.from(event.data as ArrayBuffer).toString("utf8");
    const parsed = JSON.parse(text) as Record<string, unknown>;
    const sanitized = stripAudioPayloadFromServerFrame(parsed);
    serverFrameCount++;
    writeLine({ type: "server_frame", tMs, payload: sanitized });

    if ("setupComplete" in parsed) {
      setupReadyResolve();
    }

    const sc = parsed.serverContent as Record<string, unknown> | undefined;
    const interim = (sc?.interimInputTranscription as { text?: string } | undefined)?.text;
    const inputTr = (sc?.inputTranscription as { text?: string } | undefined)?.text;
    const outputTr = (sc?.outputTranscription as { text?: string } | undefined)?.text;
    if (interim) process.stdout.write(`[${tMs.toFixed(0)}ms INTERIM] ${interim}\n`);
    if (inputTr) process.stdout.write(`[${tMs.toFixed(0)}ms INPUT  ] ${inputTr}\n`);
    if (outputTr) process.stdout.write(`[${tMs.toFixed(0)}ms OUTPUT ] ${outputTr}\n`);
    if (sc?.turnComplete) process.stdout.write(`[${tMs.toFixed(0)}ms TURN_COMPLETE]\n`);
    if ("goAway" in parsed) process.stdout.write(`[${tMs.toFixed(0)}ms GO_AWAY] ${JSON.stringify(parsed.goAway)}\n`);
  });

  ws.addEventListener("close", (event) => {
    closed = true;
    writeLine({
      type: "ws_close",
      tMs: nowMs(),
      closeCode: event.code,
      closeReason: event.reason || undefined,
    });
    setupReadyReject(new Error(`WebSocket closed before setupComplete (code=${event.code}, reason=${event.reason})`));
  });

  ws.addEventListener("error", (event) => {
    writeLine({ type: "ws_error", tMs: nowMs(), error: String(event) });
  });

  await setupReady;
  console.log(`setupComplete received. Streaming ${durationSec.toFixed(2)}s in ${chunkMs}ms chunks...`);

  const samplesPerChunk = Math.round((16_000 * chunkMs) / 1000);
  const streamStart = performance.now();
  let chunkIndex = 0;

  for (let offset = 0; offset < pcm16k.length && !closed; offset += samplesPerChunk) {
    const slice = pcm16k.subarray(offset, Math.min(offset + samplesPerChunk, pcm16k.length));
    const audioTimeMs = Math.round((offset / 16_000) * 1000);
    const msg = {
      realtimeInput: {
        audio: {
          mimeType: "audio/pcm;rate=16000",
          data: int16ToBase64(slice),
        },
      },
    };
    ws.send(JSON.stringify(msg));
    writeLine({
      type: "client_audio",
      tMs: nowMs(),
      audioTimeMs,
      chunkIndex,
      sampleCount: slice.length,
    });
    chunkIndex++;

    const targetElapsed = chunkIndex * chunkMs;
    const waitMs = targetElapsed - (performance.now() - streamStart);
    if (waitMs > 1) {
      await sleep(waitMs);
    }
  }

  // Send trailing silence so VAD closes the final utterance cleanly
  const trailingChunks = Math.ceil(tailMs / chunkMs);
  const zeroChunk = new Int16Array(samplesPerChunk);
  const zeroB64 = int16ToBase64(zeroChunk);
  for (let i = 0; i < trailingChunks && !closed; i++) {
    ws.send(
      JSON.stringify({
        realtimeInput: {
          audio: {
            mimeType: "audio/pcm;rate=16000",
            data: zeroB64,
          },
        },
      }),
    );
    writeLine({
      type: "client_keepalive",
      tMs: nowMs(),
      sampleCount: zeroChunk.length,
    });
    await sleep(chunkMs);
  }

  if (!closed && ws.readyState === WebSocket.OPEN) {
    ws.close(1000, "recording finished");
    await sleep(250);
  }

  await new Promise<void>((resolve) => stream.end(() => resolve()));
  console.log(`\nTrace saved to ${outPath} (${serverFrameCount} server frames recorded).`);
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : err);
  process.exitCode = 1;
});
