/**
 * Shared helpers for Phase 1 experiments.
 * Security invariant: API keys are read exclusively from process.env and NEVER written to disk or logged.
 */

import { execFileSync } from "node:child_process";
import { mkdirSync } from "node:fs";
import path from "node:path";
import { AntiAliasedResampler } from "../src/core/resampler.ts";

export type ApiVersion = "v1beta" | "v1alpha";

export const DEFAULT_API_KEY_ENV = "GEMINI_API_KEY";

export function resolveApiKey(envVarName = DEFAULT_API_KEY_ENV): { apiKey: string; envVarName: string } {
  const candidates = envVarName === DEFAULT_API_KEY_ENV
    ? ["GEMINI_API_KEY", "GOOGLE_API_KEY", "GOOGLE_GENERATIVE_AI_API_KEY"]
    : [envVarName];

  for (const name of candidates) {
    const value = process.env[name]?.trim();
    if (value) {
      return { apiKey: value, envVarName: name };
    }
  }

  throw new Error(
    `No Gemini API key found in environment variables (checked: ${candidates.join(", ")}). ` +
      `Set ${envVarName} in your environment before running live API experiments.`,
  );
}

export function buildModelsListUrl(apiKey: string, version: ApiVersion = "v1beta"): string {
  return `https://generativelanguage.googleapis.com/${version}/models?pageSize=1000&key=${encodeURIComponent(apiKey)}`;
}

export function buildLiveWsUrl(apiKey: string, version: ApiVersion = "v1beta"): string {
  return (
    `wss://generativelanguage.googleapis.com/ws/` +
    `google.ai.generativelanguage.${version}.GenerativeService.BidiGenerateContent` +
    `?key=${encodeURIComponent(apiKey)}`
  );
}

export function sanitizeUrl(url: string): string {
  return url.replace(/([?&]key=)[^&]+/gi, "$1<REDACTED>");
}

export function normalizeModelResource(model: string): string {
  return model.startsWith("models/") ? model : `models/${model}`;
}

export function ensureDir(dirPath: string): void {
  mkdirSync(dirPath, { recursive: true });
}

export function parseCliArgs(argv: readonly string[]): Record<string, string | boolean> {
  const result: Record<string, string | boolean> = {};
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    if (!arg.startsWith("--")) continue;
    const eqIdx = arg.indexOf("=");
    if (eqIdx !== -1) {
      result[arg.slice(2, eqIdx)] = arg.slice(eqIdx + 1);
      continue;
    }
    const key = arg.slice(2);
    const next = argv[i + 1];
    if (next && !next.startsWith("--")) {
      result[key] = next;
      i++;
    } else {
      result[key] = true;
    }
  }
  return result;
}

/**
 * Decode any audio file via ffmpeg into mono Float32 PCM at its native sample rate,
 * then resample through our own AntiAliasedResampler -> 16 kHz Int16 PCM.
 */
export function loadAudioAs16kPcm(filePath: string): {
  pcm16k: Int16Array;
  sourceSampleRate: number;
  durationSec: number;
} {
  const absPath = path.resolve(filePath);
  const probeRaw = execFileSync(
    "ffprobe",
    [
      "-v",
      "error",
      "-select_streams",
      "a:0",
      "-show_entries",
      "stream=sample_rate",
      "-of",
      "default=noprint_wrappers=1:nokey=1",
      absPath,
    ],
    { encoding: "utf8" },
  ).trim();

  const sourceSampleRate = Number.parseInt(probeRaw, 10) || 48_000;

  const rawBuf = execFileSync(
    "ffmpeg",
    [
      "-v",
      "error",
      "-i",
      absPath,
      "-ac",
      "1",
      "-f",
      "f32le",
      "-ar",
      String(sourceSampleRate),
      "pipe:1",
    ],
    { maxBuffer: 256 * 1024 * 1024 },
  );

  const floatSamples = new Float32Array(
    rawBuf.buffer,
    rawBuf.byteOffset,
    Math.floor(rawBuf.byteLength / 4),
  );
  const resampler = new AntiAliasedResampler({
    inputSampleRate: sourceSampleRate,
    outputSampleRate: 16_000,
  });

  // Stream in 128-sample AudioWorklet quanta so Phase 1 matches production framing.
  const outChunks: Int16Array[] = [];
  let totalOut = 0;
  for (let offset = 0; offset < floatSamples.length; offset += 128) {
    const chunk = floatSamples.subarray(offset, Math.min(offset + 128, floatSamples.length));
    const resampled = resampler.processInt16(chunk);
    outChunks.push(resampled);
    totalOut += resampled.length;
  }

  const pcm16k = new Int16Array(totalOut);
  let cursor = 0;
  for (const c of outChunks) {
    pcm16k.set(c, cursor);
    cursor += c.length;
  }

  return {
    pcm16k,
    sourceSampleRate,
    durationSec: pcm16k.length / 16_000,
  };
}

export function int16ToBase64(samples: Int16Array): string {
  return Buffer.from(samples.buffer, samples.byteOffset, samples.byteLength).toString("base64");
}

/**
 * Strip binary audio bytes from serverContent.modelTurn.parts[].inlineData.data
 * so JSONL traces remain compact while retaining full timing and metadata.
 */
export function stripAudioPayloadFromServerFrame(frame: unknown): unknown {
  if (!frame || typeof frame !== "object") return frame;
  const clone = structuredClone(frame) as Record<string, unknown>;
  const sc = clone.serverContent as Record<string, unknown> | undefined;
  const mt = sc?.modelTurn as Record<string, unknown> | undefined;
  const parts = mt?.parts;
  if (Array.isArray(parts)) {
    for (const p of parts) {
      if (p && typeof p === "object" && "inlineData" in p) {
        const inline = (p as Record<string, unknown>).inlineData as Record<string, unknown> | undefined;
        if (inline && typeof inline.data === "string") {
          inline.byteLength = Math.floor((inline.data.length * 3) / 4);
          inline.data = "<AUDIO_STRIPPED>";
        }
      }
    }
  }
  return clone;
}

export interface WireTraceHeader {
  type: "header";
  recordedAtIso: string;
  apiVersion: ApiVersion;
  model: string;
  clipPath: string;
  sourceSampleRate: number;
  durationSec: number;
  chunkMs: number;
  setup: Record<string, unknown>;
}

export interface WireTraceEvent {
  type: "ws_open" | "client_setup" | "client_audio" | "client_keepalive" | "server_frame" | "ws_close" | "ws_error";
  tMs: number;
  audioTimeMs?: number;
  chunkIndex?: number;
  sampleCount?: number;
  payload?: unknown;
  closeCode?: number;
  closeReason?: string;
  error?: string;
}

export function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
