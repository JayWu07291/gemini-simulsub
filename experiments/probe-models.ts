/**
 * Experiment 1: Model Discovery & Capability Probe
 *
 * 1. Queries models.list (v1beta & optionally v1alpha) and filters for bidiGenerateContent.
 * 2. Probes WebSocket setup handshakes across discovered Live models to empirically record
 *    which setup fields are accepted vs rejected and their exact error shapes.
 *
 * Usage:
 *   pnpm run exp:probe
 *   pnpm run exp:probe -- --version v1beta --models gemini-4-live-translate,gemini-2.5-flash-native-audio-preview-12-2025
 */

import { writeFileSync } from "node:fs";
import path from "node:path";
import {
  type ApiVersion,
  buildLiveWsUrl,
  buildModelsListUrl,
  ensureDir,
  normalizeModelResource,
  parseCliArgs,
  resolveApiKey,
} from "./common.ts";

interface ModelInfo {
  name: string;
  displayName?: string;
  description?: string;
  supportedGenerationMethods?: string[];
  inputTokenLimit?: number;
  outputTokenLimit?: number;
}

interface ProbeCase {
  id: string;
  description: string;
  buildSetup: (modelResource: string) => Record<string, unknown>;
}

interface ProbeOutcome {
  caseId: string;
  accepted: boolean;
  latencyMs: number;
  closeCode?: number;
  closeReason?: string;
  firstServerKeys?: string[];
  error?: string;
}

interface ModelProbeReport {
  model: string;
  displayName?: string;
  apiVersion: ApiVersion;
  cases: ProbeOutcome[];
}

const PROBE_CASES: ProbeCase[] = [
  {
    id: "baseline_audio",
    description: "Minimal AUDIO responseModalities",
    buildSetup: (model) => ({
      model,
      generationConfig: { responseModalities: ["AUDIO"] },
    }),
  },
  {
    id: "baseline_text",
    description: "Minimal TEXT responseModalities",
    buildSetup: (model) => ({
      model,
      generationConfig: { responseModalities: ["TEXT"] },
    }),
  },
  {
    id: "audio_plus_transcriptions",
    description: "AUDIO + inputAudioTranscription + outputAudioTranscription",
    buildSetup: (model) => ({
      model,
      generationConfig: { responseModalities: ["AUDIO"] },
      inputAudioTranscription: {},
      outputAudioTranscription: {},
    }),
  },
  {
    id: "translation_config_only",
    description: "AUDIO + translationConfig (targetLanguageCode=zh-TW)",
    buildSetup: (model) => ({
      model,
      generationConfig: { responseModalities: ["AUDIO"] },
      translationConfig: {
        targetLanguageCode: "zh-TW",
        echoTargetLanguage: false,
      },
    }),
  },
  {
    id: "translation_config_plus_transcriptions",
    description: "AUDIO + translationConfig + input/outputAudioTranscription",
    buildSetup: (model) => ({
      model,
      generationConfig: { responseModalities: ["AUDIO"] },
      translationConfig: {
        targetLanguageCode: "zh-TW",
        echoTargetLanguage: false,
      },
      inputAudioTranscription: {},
      outputAudioTranscription: {},
    }),
  },
  {
    id: "translation_config_plus_system_instruction",
    description: "AUDIO + translationConfig + systemInstruction (glossary/style)",
    buildSetup: (model) => ({
      model,
      generationConfig: { responseModalities: ["AUDIO"] },
      translationConfig: {
        targetLanguageCode: "zh-TW",
        echoTargetLanguage: false,
      },
      systemInstruction: {
        parts: [{ text: "Glossary: SimulST -> 同步字幕. Use concise Traditional Chinese." }],
      },
    }),
  },
  {
    id: "system_instruction_plus_transcriptions",
    description: "AUDIO + systemInstruction + input/outputAudioTranscription (general Live model)",
    buildSetup: (model) => ({
      model,
      generationConfig: { responseModalities: ["AUDIO"] },
      systemInstruction: {
        parts: [
          {
            text: "You are a simultaneous translator. Translate all spoken input concisely into Traditional Chinese (zh-TW). Do not answer questions; only translate.",
          },
        ],
      },
      inputAudioTranscription: {},
      outputAudioTranscription: {},
    }),
  },
  {
    id: "session_resumption",
    description: "AUDIO + sessionResumption: {}",
    buildSetup: (model) => ({
      model,
      generationConfig: { responseModalities: ["AUDIO"] },
      sessionResumption: {},
    }),
  },
  {
    id: "realtime_input_vad",
    description: "AUDIO + realtimeInputConfig.automaticActivityDetection",
    buildSetup: (model) => ({
      model,
      generationConfig: { responseModalities: ["AUDIO"] },
      realtimeInputConfig: {
        automaticActivityDetection: {
          disabled: false,
        },
      },
    }),
  },
];

async function listBidiModels(apiKey: string, version: ApiVersion): Promise<ModelInfo[]> {
  const res = await fetch(buildModelsListUrl(apiKey, version));
  if (!res.ok) {
    const body = await res.text();
    throw new Error(`models.list (${version}) failed: HTTP ${res.status} ${body.slice(0, 300)}`);
  }
  const data = (await res.json()) as { models?: ModelInfo[] };
  const all = data.models ?? [];
  return all.filter((m) => m.supportedGenerationMethods?.includes("bidiGenerateContent"));
}

async function runSingleProbe(
  apiKey: string,
  version: ApiVersion,
  modelResource: string,
  probeCase: ProbeCase,
  timeoutMs = 10_000,
): Promise<ProbeOutcome> {
  const t0 = performance.now();
  const wsUrl = buildLiveWsUrl(apiKey, version);

  return new Promise<ProbeOutcome>((resolve) => {
    let settled = false;
    const finish = (outcome: ProbeOutcome) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try {
        if (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING) {
          ws.close(1000, "probe complete");
        }
      } catch {
        // ignore close errors
      }
      resolve(outcome);
    };

    const ws = new WebSocket(wsUrl);
    const timer = setTimeout(() => {
      finish({
        caseId: probeCase.id,
        accepted: false,
        latencyMs: Math.round(performance.now() - t0),
        error: `Timed out after ${timeoutMs}ms waiting for setupComplete`,
      });
    }, timeoutMs);

    ws.addEventListener("open", () => {
      const setupPayload = { setup: probeCase.buildSetup(modelResource) };
      ws.send(JSON.stringify(setupPayload));
    });

    ws.addEventListener("message", async (event) => {
      const text =
        typeof event.data === "string"
          ? event.data
          : event.data instanceof Blob
            ? await event.data.text()
            : Buffer.from(event.data as ArrayBuffer).toString("utf8");
      try {
        const parsed = JSON.parse(text) as Record<string, unknown>;
        const keys = Object.keys(parsed);
        if ("setupComplete" in parsed) {
          finish({
            caseId: probeCase.id,
            accepted: true,
            latencyMs: Math.round(performance.now() - t0),
            firstServerKeys: keys,
          });
        } else {
          finish({
            caseId: probeCase.id,
            accepted: false,
            latencyMs: Math.round(performance.now() - t0),
            firstServerKeys: keys,
            error: text.slice(0, 300),
          });
        }
      } catch (err) {
        finish({
          caseId: probeCase.id,
          accepted: false,
          latencyMs: Math.round(performance.now() - t0),
          error: `Non-JSON message: ${String(err)}`,
        });
      }
    });

    ws.addEventListener("close", (event) => {
      finish({
        caseId: probeCase.id,
        accepted: false,
        latencyMs: Math.round(performance.now() - t0),
        closeCode: event.code,
        closeReason: event.reason || undefined,
      });
    });

    ws.addEventListener("error", () => {
      // Wait briefly for close event which carries the detailed closeCode/closeReason
    });
  });
}

async function main(): Promise<void> {
  const args = parseCliArgs(process.argv.slice(2));
  const version = (typeof args.version === "string" ? args.version : "v1beta") as ApiVersion;
  const envName = typeof args["api-key-env"] === "string" ? args["api-key-env"] : undefined;
  const { apiKey, envVarName } = resolveApiKey(envName);

  console.log(`=== Experiment 1: Model Discovery & Capability Probe (${version}, key from ${envVarName}) ===\n`);

  const discovered = await listBidiModels(apiKey, version);
  console.log(`Discovered ${discovered.length} model(s) supporting bidiGenerateContent in ${version}:`);
  for (const m of discovered) {
    console.log(`  - ${m.name} (${m.displayName ?? "no displayName"})`);
  }
  console.log();

  let targetModels: { name: string; displayName?: string }[] = discovered;
  if (typeof args.models === "string" && args.models.trim().length > 0) {
    targetModels = args.models
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean)
      .map((s) => ({ name: normalizeModelResource(s) }));
  }

  const reports: ModelProbeReport[] = [];
  for (const m of targetModels) {
    console.log(`Probing ${m.name}...`);
    const outcomes: ProbeOutcome[] = [];
    for (const c of PROBE_CASES) {
      const outcome = await runSingleProbe(apiKey, version, m.name, c);
      outcomes.push(outcome);
      const status = outcome.accepted
        ? `OK (${outcome.latencyMs}ms)`
        : `REJECTED (code=${outcome.closeCode ?? "none"}, reason=${outcome.closeReason ?? outcome.error ?? "unknown"})`;
      console.log(`  [${c.id.padEnd(40)}] ${status}`);
    }
    reports.push({
      model: m.name,
      displayName: m.displayName,
      apiVersion: version,
      cases: outcomes,
    });
    console.log();
  }

  const outDir = path.resolve("experiments/results");
  ensureDir(outDir);
  const outFile = path.join(outDir, `exp1-probe-${version}.json`);
  writeFileSync(
    outFile,
    JSON.stringify(
      {
        recordedAtIso: new Date().toISOString(),
        apiVersion: version,
        discoveredModels: discovered.map((m) => ({
          name: m.name,
          displayName: m.displayName,
          supportedGenerationMethods: m.supportedGenerationMethods,
        })),
        reports,
      },
      null,
      2,
    ),
    "utf8",
  );
  console.log(`Saved capability probe report to ${outFile}`);
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : err);
  process.exitCode = 1;
});
