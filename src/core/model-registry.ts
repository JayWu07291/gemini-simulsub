/**
 * Declarative Gemini Live capability profiles, models.list filter, setup builder,
 * and automatic field-degradation state machine.
 * Zero chrome.* / DOM / Node dependencies.
 */

import { buildSystemInstructionPayload } from "./instruction.ts";

export type LiveModelKind = "dedicated-translate" | "general-live" | "transcribe-only";

export interface LiveModelProfile {
  readonly id: string; // canonical resource name: "models/..."
  readonly displayName: string;
  readonly kind: LiveModelKind;
  readonly supportsTranslationConfig: boolean;
  readonly supportsSystemInstruction: boolean;
  readonly supportsInputAudioTranscription: boolean;
  readonly supportsOutputAudioTranscription: boolean;
  readonly supportsSessionResumption: boolean;
  readonly supportsVadConfig: boolean;
  readonly responseModality: "AUDIO" | "TEXT";
  readonly builtin?: boolean;
}

export interface SetupDegradation {
  readonly omitSystemInstruction?: boolean;
  readonly omitTranslationConfig?: boolean;
  readonly omitSessionResumption?: boolean;
  readonly omitInputAudioTranscription?: boolean;
  readonly omitOutputAudioTranscription?: boolean;
  readonly omitVadConfig?: boolean;
}

export interface LiveSetupOptions {
  readonly targetLanguageCode: string;
  readonly sourceLanguageHint?: string;
  readonly echoTargetLanguage?: boolean;
  readonly glossaryText?: string;
  readonly styleInstruction?: string;
  readonly resumptionHandle?: string;
  readonly enableInputTranscription?: boolean;
}

export interface ApiModelListItem {
  readonly name?: string;
  readonly displayName?: string;
  readonly supportedGenerationMethods?: readonly string[];
}

export const BUILTIN_MODEL_PROFILES: readonly LiveModelProfile[] = [
  {
    id: "models/gemini-4-live-translate",
    displayName: "Gemini 4 Live Translate (Dedicated)",
    kind: "dedicated-translate",
    supportsTranslationConfig: true,
    supportsSystemInstruction: true,
    supportsInputAudioTranscription: true,
    supportsOutputAudioTranscription: true,
    supportsSessionResumption: true,
    supportsVadConfig: false,
    responseModality: "AUDIO",
    builtin: true,
  },
  {
    id: "models/gemini-2.5-flash-native-audio-preview-12-2025",
    displayName: "Gemini 2.5 Flash Native Audio (12-2025)",
    kind: "general-live",
    supportsTranslationConfig: false,
    supportsSystemInstruction: true,
    supportsInputAudioTranscription: true,
    supportsOutputAudioTranscription: true,
    supportsSessionResumption: true,
    supportsVadConfig: true,
    responseModality: "AUDIO",
    builtin: true,
  },
  {
    id: "models/gemini-2.5-flash-native-audio-preview-09-2025",
    displayName: "Gemini 2.5 Flash Native Audio (09-2025)",
    kind: "general-live",
    supportsTranslationConfig: false,
    supportsSystemInstruction: true,
    supportsInputAudioTranscription: true,
    supportsOutputAudioTranscription: true,
    supportsSessionResumption: true,
    supportsVadConfig: true,
    responseModality: "AUDIO",
    builtin: true,
  },
];

export const DEFAULT_MODEL_ID = BUILTIN_MODEL_PROFILES[0]!.id;

export function normalizeModelId(rawId: string): string {
  const trimmed = rawId.trim();
  if (!trimmed) return DEFAULT_MODEL_ID;
  return trimmed.startsWith("models/") ? trimmed : `models/${trimmed}`;
}

export function inferModelProfile(modelId: string, displayName?: string): LiveModelProfile {
  const canonical = normalizeModelId(modelId);
  const exact = BUILTIN_MODEL_PROFILES.find((p) => p.id === canonical);
  if (exact) {
    return displayName ? { ...exact, displayName } : exact;
  }

  const lower = canonical.toLowerCase();
  if (lower.includes("live-translate") || lower.includes("translate")) {
    return {
      id: canonical,
      displayName: displayName ?? canonical.replace(/^models\//, ""),
      kind: "dedicated-translate",
      supportsTranslationConfig: true,
      supportsSystemInstruction: true,
      supportsInputAudioTranscription: true,
      supportsOutputAudioTranscription: true,
      supportsSessionResumption: true,
      supportsVadConfig: false,
      responseModality: "AUDIO",
    };
  }

  if (lower.includes("transcribe")) {
    return {
      id: canonical,
      displayName: displayName ?? canonical.replace(/^models\//, ""),
      kind: "transcribe-only",
      supportsTranslationConfig: false,
      supportsSystemInstruction: false,
      supportsInputAudioTranscription: true,
      supportsOutputAudioTranscription: false,
      supportsSessionResumption: true,
      supportsVadConfig: false,
      responseModality: "TEXT",
    };
  }

  return {
    id: canonical,
    displayName: displayName ?? canonical.replace(/^models\//, ""),
    kind: "general-live",
    supportsTranslationConfig: false,
    supportsSystemInstruction: true,
    supportsInputAudioTranscription: true,
    supportsOutputAudioTranscription: true,
    supportsSessionResumption: true,
    supportsVadConfig: true,
    responseModality: "AUDIO",
  };
}

/**
 * Filter a Gemini `models.list` response for models supporting `bidiGenerateContent`
 * and merge with built-in profiles (discovered models first, preserving known metadata).
 */
export function mergeDiscoveredBidiModels(
  apiModels: readonly ApiModelListItem[],
): LiveModelProfile[] {
  const byId = new Map<string, LiveModelProfile>();

  for (const item of apiModels) {
    if (!item.name) continue;
    if (!item.supportedGenerationMethods?.includes("bidiGenerateContent")) continue;
    const profile = inferModelProfile(item.name, item.displayName);
    byId.set(profile.id, profile);
  }

  for (const builtin of BUILTIN_MODEL_PROFILES) {
    if (!byId.has(builtin.id)) {
      byId.set(builtin.id, builtin);
    }
  }

  // Sort dedicated translate models first, then newest general live models, then transcribe-only.
  const rank = (kind: LiveModelKind): number =>
    kind === "dedicated-translate" ? 0 : kind === "general-live" ? 1 : 2;

  return Array.from(byId.values()).sort((a, b) => {
    const r = rank(a.kind) - rank(b.kind);
    if (r !== 0) return r;
    return a.id.localeCompare(b.id);
  });
}

/**
 * Build the `BidiGenerateContentSetup` payload for a given profile and degradation state.
 */
export function buildBidiSetupPayload(
  profile: LiveModelProfile,
  options: LiveSetupOptions,
  degradation: SetupDegradation = {},
): Record<string, unknown> {
  const useTranslationConfig =
    profile.supportsTranslationConfig && !degradation.omitTranslationConfig;

  const setup: Record<string, unknown> = {
    model: profile.id,
    generationConfig: {
      responseModalities: [profile.responseModality],
    },
  };

  if (useTranslationConfig) {
    setup.translationConfig = {
      targetLanguageCode: options.targetLanguageCode,
      echoTargetLanguage: options.echoTargetLanguage ?? false,
    };
  }

  const allowSystemInstruction =
    profile.supportsSystemInstruction && !degradation.omitSystemInstruction;
  if (allowSystemInstruction) {
    const sysInstr = buildSystemInstructionPayload({
      targetLanguageCode: options.targetLanguageCode,
      sourceLanguageHint: options.sourceLanguageHint,
      glossaryText: options.glossaryText,
      styleInstruction: options.styleInstruction,
      isDedicatedTranslateModel: useTranslationConfig,
    });
    if (sysInstr) {
      setup.systemInstruction = sysInstr;
    }
  }

  if (
    profile.supportsInputAudioTranscription &&
    !degradation.omitInputAudioTranscription &&
    options.enableInputTranscription !== false
  ) {
    setup.inputAudioTranscription = {};
  }

  if (
    profile.supportsOutputAudioTranscription &&
    !degradation.omitOutputAudioTranscription &&
    profile.responseModality === "AUDIO"
  ) {
    setup.outputAudioTranscription = {};
  }

  if (profile.supportsSessionResumption && !degradation.omitSessionResumption) {
    setup.sessionResumption = options.resumptionHandle
      ? { handle: options.resumptionHandle }
      : {};
  }

  if (profile.supportsVadConfig && !degradation.omitVadConfig) {
    setup.realtimeInputConfig = {
      automaticActivityDetection: {
        disabled: false,
      },
    };
  }

  return { setup };
}

export interface DegradationStep {
  readonly next: SetupDegradation;
  readonly reason: string;
}

/**
 * Compute the next automatic setup degradation when the Live API rejects a setup frame.
 * Returns null if no further safe fallback exists (e.g. auth error, invalid model, or all options exhausted).
 */
export function computeNextSetupDegradation(
  profile: LiveModelProfile,
  current: SetupDegradation,
  closeCode: number,
  closeReason: string,
): DegradationStep | null {
  const lower = closeReason.toLowerCase();

  // Never mask authentication / quota / not-found errors as field-degradation retries.
  if (
    lower.includes("api key") ||
    lower.includes("unauthenticated") ||
    lower.includes("permission") ||
    lower.includes("quota") ||
    lower.includes("not found") ||
    lower.includes("does not exist")
  ) {
    return null;
  }

  // Only attempt field degradation on protocol/invalid-argument close codes (1007, 1008, 1003, or explicit field error).
  const isFieldRejection =
    closeCode === 1007 ||
    closeCode === 1008 ||
    closeCode === 1003 ||
    lower.includes("invalid") ||
    lower.includes("unsupported") ||
    lower.includes("unknown field") ||
    lower.includes("not supported");

  if (!isFieldRejection) return null;

  // 1. Explicit field mentions in server close reason take priority.
  if (lower.includes("systeminstruction") || lower.includes("system_instruction")) {
    if (!current.omitSystemInstruction) {
      return {
        next: { ...current, omitSystemInstruction: true },
        reason: "Model rejected systemInstruction; retrying without glossary/style prompt",
      };
    }
  }

  if (lower.includes("translationconfig") || lower.includes("translation_config")) {
    if (profile.supportsTranslationConfig && !current.omitTranslationConfig) {
      return {
        next: { ...current, omitTranslationConfig: true },
        reason: "Model rejected translationConfig; falling back to prompt-driven translation",
      };
    }
  }

  if (lower.includes("realtimeinputconfig") || lower.includes("automaticactivitydetection") || lower.includes("vad")) {
    if (profile.supportsVadConfig && !current.omitVadConfig) {
      return {
        next: { ...current, omitVadConfig: true },
        reason: "Model rejected realtimeInputConfig; retrying with default VAD",
      };
    }
  }

  if (lower.includes("sessionresumption") || lower.includes("session_resumption")) {
    if (profile.supportsSessionResumption && !current.omitSessionResumption) {
      return {
        next: { ...current, omitSessionResumption: true },
        reason: "Model rejected sessionResumption; retrying without resumption handles",
      };
    }
  }

  if (lower.includes("inputaudiotranscription") || lower.includes("input_audio_transcription")) {
    if (profile.supportsInputAudioTranscription && !current.omitInputAudioTranscription) {
      return {
        next: { ...current, omitInputAudioTranscription: true },
        reason: "Model rejected inputAudioTranscription; retrying with target-only transcription",
      };
    }
  }

  if (lower.includes("outputaudiotranscription") || lower.includes("output_audio_transcription")) {
    if (profile.supportsOutputAudioTranscription && !current.omitOutputAudioTranscription) {
      return {
        next: { ...current, omitOutputAudioTranscription: true },
        reason: "Model rejected outputAudioTranscription; retrying without outputAudioTranscription",
      };
    }
  }

  // 2. Generic ordered fallback if the server gave a terse 1007/1008 without naming the field.
  if (profile.supportsVadConfig && !current.omitVadConfig) {
    return {
      next: { ...current, omitVadConfig: true },
      reason: "Setup rejected; retrying without realtimeInputConfig",
    };
  }
  if (profile.supportsTranslationConfig && !current.omitTranslationConfig && !current.omitSystemInstruction) {
    // Dedicated translate models commonly reject systemInstruction first.
    return {
      next: { ...current, omitSystemInstruction: true },
      reason: "Setup rejected on dedicated translate model; retrying without systemInstruction",
    };
  }
  if (profile.supportsSessionResumption && !current.omitSessionResumption) {
    return {
      next: { ...current, omitSessionResumption: true },
      reason: "Setup rejected; retrying without sessionResumption",
    };
  }
  if (profile.supportsTranslationConfig && !current.omitTranslationConfig) {
    return {
      next: { ...current, omitTranslationConfig: true, omitSystemInstruction: false },
      reason: "Setup rejected; falling back from translationConfig to prompt-driven mode",
    };
  }

  return null;
}
