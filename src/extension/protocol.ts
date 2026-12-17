/**
 * Shared message contracts and local-only settings schema for the Chrome MV3 shell.
 * Security invariant: apiKey is stored ONLY under storage key "apiKey" in chrome.storage.local
 * and NEVER placed in chrome.storage.sync, localStorage, content scripts, or RuntimeState.
 */

import type { CaptionFrame } from "../core/caption-engine.ts";
import { DEFAULT_JA_LIVESTREAM_STYLE } from "../core/instruction.ts";
import type { LiveSessionState } from "../core/live-session.ts";
import {
  BUILTIN_MODEL_PROFILES,
  DEFAULT_MODEL_ID,
  type LiveModelProfile,
} from "../core/model-registry.ts";

import {
  DEFAULT_GLOSSARY_PRESETS,
  type GlossaryPreset,
  NONE_GLOSSARY_PRESET_ID,
} from "./glossary-presets.ts";

export const API_KEY_STORAGE_KEY = "apiKey";
export const SETTINGS_STORAGE_KEY = "settings";

export interface ExtensionSettings {
  modelId: string;
  customModelId: string;
  targetLanguageCode: string;
  sourceLanguageHint: string;
  bilingual: boolean;
  glossaryText: string;
  glossaryPresets: GlossaryPreset[];
  activeGlossaryPresetId: string;
  styleInstruction: string;
  fontSizePx: number;
  overlayOpacity: number;
  overlayLocked: boolean;
  discoveredModels: LiveModelProfile[];
  /** Optional WebSocket URL override (used only for local fault-injection E2E tests). */
  wsBaseUrlOverride?: string;
}

export const DEFAULT_EXTENSION_SETTINGS: ExtensionSettings = {
  modelId: DEFAULT_MODEL_ID,
  customModelId: "",
  targetLanguageCode: "zh-TW",
  sourceLanguageHint: "Japanese",
  bilingual: true,
  glossaryText: "",
  glossaryPresets: DEFAULT_GLOSSARY_PRESETS.map((p) => ({ ...p })),
  activeGlossaryPresetId: NONE_GLOSSARY_PRESET_ID,
  styleInstruction: DEFAULT_JA_LIVESTREAM_STYLE,
  fontSizePx: 20,
  overlayOpacity: 0.45,
  overlayLocked: true,
  discoveredModels: [...BUILTIN_MODEL_PROFILES],
};

export interface RuntimeStatus {
  active: boolean;
  tabId: number | null;
  sessionState: LiveSessionState;
  detail: string;
  modelId: string;
  inputSampleRate: number | null;
  isSpeaking: boolean;
  keepaliveCount: number;
  degradedNotes: string[];
  bilingual: boolean;
  fontSizePx: number;
  overlayOpacity: number;
  overlayLocked: boolean;
}

export const INITIAL_RUNTIME_STATUS: RuntimeStatus = {
  active: false,
  tabId: null,
  sessionState: "idle",
  detail: "Ready",
  modelId: DEFAULT_MODEL_ID,
  inputSampleRate: null,
  isSpeaking: false,
  keepaliveCount: 0,
  degradedNotes: [],
  bilingual: true,
  fontSizePx: 20,
  overlayOpacity: 0.45,
  overlayLocked: true,
};

export interface MaskedKeyInfo {
  hasApiKey: boolean;
  maskedHint: string;
}

export function maskApiKeyForDisplay(apiKey: string | undefined): MaskedKeyInfo {
  const trimmed = apiKey?.trim() ?? "";
  if (!trimmed) return { hasApiKey: false, maskedHint: "" };
  if (trimmed.length <= 8) {
    return { hasApiKey: true, maskedHint: "••••••••" };
  }
  return {
    hasApiKey: true,
    maskedHint: `${trimmed.slice(0, 4)}••••${trimmed.slice(-4)}`,
  };
}

export type ExtMessage =
  // Popup -> Service Worker
  | { type: "POPUP_GET_STATE" }
  | { type: "POPUP_SAVE_SETTINGS"; settings: Partial<ExtensionSettings> }
  | { type: "POPUP_SAVE_API_KEY"; apiKey: string }
  | { type: "POPUP_DELETE_API_KEY" }
  | { type: "POPUP_REFRESH_MODELS" }
  | { type: "POPUP_START_TAB"; tabId?: number }
  | { type: "POPUP_STOP" }
  | { type: "POPUP_OPEN_PIP"; tabId?: number }
  | { type: "POPUP_RESET_OVERLAY_POSITION"; tabId?: number }
  // Service Worker -> Offscreen
  | {
      type: "OFFSCREEN_START";
      streamId: string;
      tabId: number;
      apiKey: string;
      settings: ExtensionSettings;
    }
  | { type: "OFFSCREEN_STOP"; purgeApiKey: boolean }
  | {
      type: "OFFSCREEN_UPDATE_DISPLAY";
      bilingual: boolean;
      fontSizePx: number;
      overlayOpacity: number;
      overlayLocked: boolean;
    }
  | { type: "OFFSCREEN_GET_STATUS" }
  // Offscreen -> Service Worker
  | { type: "OFFSCREEN_CAPTION_FRAME"; tabId: number; frame: CaptionFrame }
  | { type: "OFFSCREEN_STATUS_UPDATE"; status: RuntimeStatus }
  // Service Worker -> Content Script (Overlay / PiP)
  | { type: "OVERLAY_CAPTION_FRAME"; frame: CaptionFrame }
  | { type: "OVERLAY_STATUS_UPDATE"; status: RuntimeStatus }
  | {
      type: "OVERLAY_UPDATE_APPEARANCE";
      bilingual: boolean;
      fontSizePx: number;
      overlayOpacity: number;
      overlayLocked: boolean;
    }
  | { type: "OVERLAY_RESET_POSITION" }
  | { type: "OVERLAY_OPEN_PIP" }
  | { type: "OVERLAY_HIDE" }
  // Content Script (Overlay / PiP) -> Service Worker
  | { type: "OVERLAY_TOGGLE_BILINGUAL"; bilingual: boolean }
  | { type: "OVERLAY_ADJUST_FONT"; fontSizePx: number }
  | { type: "OVERLAY_FULLSCREEN_CHANGE"; isFullscreen: boolean }
  | { type: "OVERLAY_REQUEST_STOP" };
