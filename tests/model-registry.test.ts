import { describe, expect, it } from "vitest";
import {
  buildBidiSetupPayload,
  computeNextSetupDegradation,
  inferModelProfile,
  mergeDiscoveredBidiModels,
} from "../src/core/model-registry.ts";

describe("model-registry", () => {
  it("filters models.list strictly to bidiGenerateContent and merges builtins without duplicates", () => {
    const merged = mergeDiscoveredBidiModels([
      {
        name: "models/gemini-2.5-flash",
        displayName: "Gemini 2.5 Flash",
        supportedGenerationMethods: ["generateContent"],
      },
      {
        name: "models/gemini-4-live-translate",
        displayName: "Gemini 4 Live Translate",
        supportedGenerationMethods: ["bidiGenerateContent"],
      },
      {
        name: "models/gemini-5-live-preview",
        displayName: "Gemini 5 Live Preview",
        supportedGenerationMethods: ["bidiGenerateContent"],
      },
    ]);

    const ids = merged.map((m) => m.id);
    expect(ids).not.toContain("models/gemini-2.5-flash");
    expect(ids).toContain("models/gemini-4-live-translate");
    expect(ids).toContain("models/gemini-5-live-preview");
    // No duplicates
    expect(new Set(ids).size).toBe(ids.length);
    // Dedicated translate sorted first
    expect(merged[0]?.kind).toBe("dedicated-translate");
  });

  it("builds translationConfig setup for dedicated translate models and systemInstruction for general models", () => {
    const dedicated = inferModelProfile("gemini-4-live-translate");
    const dedicatedPayload = buildBidiSetupPayload(dedicated, {
      targetLanguageCode: "zh-TW",
      glossaryText: "草 = 笑死",
    }).setup as Record<string, unknown>;

    expect(dedicatedPayload.translationConfig).toEqual({
      targetLanguageCode: "zh-TW",
      echoTargetLanguage: false,
    });
    expect(dedicatedPayload.systemInstruction).toBeDefined();
    expect(dedicatedPayload.inputAudioTranscription).toEqual({});
    expect(dedicatedPayload.outputAudioTranscription).toEqual({});

    const general = inferModelProfile("gemini-2.5-flash-native-audio-preview-12-2025");
    const generalPayload = buildBidiSetupPayload(general, {
      targetLanguageCode: "zh-TW",
      sourceLanguageHint: "Japanese",
    }).setup as Record<string, unknown>;

    expect(generalPayload.translationConfig).toBeUndefined();
    expect(generalPayload.systemInstruction).toBeDefined();
    expect(generalPayload.realtimeInputConfig).toBeDefined();
  });

  it("degrades unsupported setup fields automatically without masking auth/quota errors", () => {
    const dedicated = inferModelProfile("gemini-4-live-translate");

    // Auth failure must NOT trigger field degradation
    expect(computeNextSetupDegradation(dedicated, {}, 1008, "API key not valid")).toBeNull();
    expect(computeNextSetupDegradation(dedicated, {}, 1008, "Quota exceeded")).toBeNull();

    // Unsupported systemInstruction triggers omitSystemInstruction
    const step1 = computeNextSetupDegradation(
      dedicated,
      {},
      1007,
      "Invalid JSON payload: Unknown name \"systemInstruction\"",
    );
    expect(step1?.next.omitSystemInstruction).toBe(true);

    // Next rejection on translationConfig falls back to prompt-driven mode
    const step2 = computeNextSetupDegradation(
      dedicated,
      step1!.next,
      1007,
      "translationConfig is not supported for this model",
    );
    expect(step2?.next.omitTranslationConfig).toBe(true);
  });
});
