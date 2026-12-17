/**
 * Chrome MV3 Service Worker:
 *  - Manages local-only chrome.storage.local settings & API key (strictly never sync, clean delete)
 *  - Refreshes bidiGenerateContent model list via models.list
 *  - Coordinates tabCapture.getMediaStreamId, Offscreen document lifecycle, and content script injection
 *  - Recovers status cleanly after MV3 Service Worker restarts
 */

import {
  type ApiModelListItem,
  mergeDiscoveredBidiModels,
} from "../core/model-registry.ts";
import { normalizeGlossaryState } from "./glossary-presets.ts";
import {
  API_KEY_STORAGE_KEY,
  DEFAULT_EXTENSION_SETTINGS,
  type ExtMessage,
  type ExtensionSettings,
  INITIAL_RUNTIME_STATUS,
  type RuntimeStatus,
  SETTINGS_STORAGE_KEY,
  maskApiKeyForDisplay,
} from "./protocol.ts";

let cachedStatus: RuntimeStatus = { ...INITIAL_RUNTIME_STATUS };
/** Tracks windows that we elevated to OS fullscreen during tabCapture so we can restore them cleanly. */
const managedFullscreenPrevState = new Map<number, NonNullable<chrome.windows.Window["state"]>>();

async function syncWindowFullscreenForCapture(
  windowId: number | undefined,
  isFullscreen: boolean,
): Promise<void> {
  if (typeof windowId !== "number" || !chrome.windows) return;
  try {
    if (isFullscreen) {
      const win = await chrome.windows.get(windowId);
      if (win.state && win.state !== "fullscreen") {
        managedFullscreenPrevState.set(windowId, win.state);
        await chrome.windows.update(windowId, { state: "fullscreen" });
      }
    } else {
      const prev = managedFullscreenPrevState.get(windowId);
      if (prev) {
        managedFullscreenPrevState.delete(windowId);
        await chrome.windows.update(windowId, { state: prev });
      }
    }
  } catch {
    // Best-effort: ignore if window was already closed or OS disallowed state transition
  }
}

async function restoreAllManagedFullscreenWindows(): Promise<void> {
  const entries = Array.from(managedFullscreenPrevState.entries());
  managedFullscreenPrevState.clear();
  for (const [winId, prevState] of entries) {
    try {
      await chrome.windows.update(winId, { state: prevState });
    } catch {
      // ignore
    }
  }
}

async function loadSettings(): Promise<ExtensionSettings> {
  const stored = await chrome.storage.local.get(SETTINGS_STORAGE_KEY);
  const partial = (stored[SETTINGS_STORAGE_KEY] ?? {}) as Partial<ExtensionSettings>;
  const glossary = normalizeGlossaryState({
    glossaryPresets: partial.glossaryPresets,
    activeGlossaryPresetId: partial.activeGlossaryPresetId,
    legacyGlossaryText: partial.glossaryText,
  });
  return {
    ...DEFAULT_EXTENSION_SETTINGS,
    ...partial,
    glossaryPresets: glossary.glossaryPresets,
    activeGlossaryPresetId: glossary.activeGlossaryPresetId,
    glossaryText: partial.glossaryPresets ? glossary.glossaryText : (partial.glossaryText ?? glossary.glossaryText),
  };
}

async function saveSettings(patch: Partial<ExtensionSettings>): Promise<ExtensionSettings> {
  const current = await loadSettings();
  const merged: ExtensionSettings = { ...current, ...patch };
  // Keep glossaryText synced with activeGlossaryPresetId whenever presets or active ID change
  if (patch.glossaryPresets !== undefined || patch.activeGlossaryPresetId !== undefined) {
    const normalized = normalizeGlossaryState({
      glossaryPresets: merged.glossaryPresets,
      activeGlossaryPresetId: merged.activeGlossaryPresetId,
    });
    merged.glossaryPresets = normalized.glossaryPresets;
    merged.activeGlossaryPresetId = normalized.activeGlossaryPresetId;
    merged.glossaryText = normalized.glossaryText;
  }
  await chrome.storage.local.set({ [SETTINGS_STORAGE_KEY]: merged });
  return merged;
}

async function loadApiKey(): Promise<string> {
  const stored = await chrome.storage.local.get(API_KEY_STORAGE_KEY);
  const raw = stored[API_KEY_STORAGE_KEY];
  return typeof raw === "string" ? raw.trim() : "";
}

async function hasOffscreenDocument(): Promise<boolean> {
  const offscreenUrl = chrome.runtime.getURL("offscreen.html");
  if ("getContexts" in chrome.runtime) {
    const contexts = await chrome.runtime.getContexts({
      contextTypes: [chrome.runtime.ContextType.OFFSCREEN_DOCUMENT],
      documentUrls: [offscreenUrl],
    });
    return contexts.length > 0;
  }
  return false;
}

async function ensureOffscreenDocument(): Promise<void> {
  if (await hasOffscreenDocument()) return;
  await chrome.offscreen.createDocument({
    url: "offscreen.html",
    reasons: [chrome.offscreen.Reason.USER_MEDIA, chrome.offscreen.Reason.AUDIO_PLAYBACK],
    justification:
      "Capture tab audio with pass-through playback and stream 16kHz PCM to Gemini Live API for real-time subtitles.",
  });
}

async function syncStatusFromOffscreen(): Promise<RuntimeStatus> {
  if (await hasOffscreenDocument()) {
    try {
      const resp = (await chrome.runtime.sendMessage({
        type: "OFFSCREEN_GET_STATUS",
      } satisfies ExtMessage)) as { status?: RuntimeStatus } | undefined;
      if (resp?.status) {
        cachedStatus = resp.status;
      }
    } catch {
      // Offscreen may have just closed
    }
  }
  return cachedStatus;
}

async function ensureOverlayInjected(tabId: number): Promise<void> {
  try {
    await chrome.scripting.executeScript({
      target: { tabId },
      files: ["overlay.js"],
    });
  } catch (err) {
    // Restricted chrome:// pages will reject script injection; surface a clear message.
    throw new Error(
      `Cannot inject subtitle overlay on this page (${err instanceof Error ? err.message : String(err)}). Open a normal web tab such as YouTube or Twitch.`,
    );
  }
}

async function sendToTab(tabId: number, msg: ExtMessage): Promise<void> {
  try {
    await chrome.tabs.sendMessage(tabId, msg);
  } catch {
    // Tab may have navigated or closed
  }
}

async function resolveTargetTabId(explicitTabId?: number): Promise<number> {
  if (typeof explicitTabId === "number") return explicitTabId;
  const tabs = await chrome.tabs.query({ active: true, currentWindow: true });
  const tabId = tabs[0]?.id;
  if (typeof tabId !== "number") {
    throw new Error("No active browser tab found.");
  }
  return tabId;
}

async function startCaptureOnTab(explicitTabId?: number): Promise<{ ok: boolean; error?: string }> {
  const apiKey = await loadApiKey();
  if (!apiKey) {
    return { ok: false, error: "Please enter and save your Gemini API Key first." };
  }

  let tabId: number;
  try {
    tabId = await resolveTargetTabId(explicitTabId);
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }

  const settings = await loadSettings();

  try {
    await ensureOverlayInjected(tabId);
    await ensureOffscreenDocument();

    const streamId = await new Promise<string>((resolve, reject) => {
      chrome.tabCapture.getMediaStreamId({ targetTabId: tabId }, (id) => {
        const lastErr = chrome.runtime.lastError;
        if (lastErr || !id) {
          reject(new Error(lastErr?.message ?? "Failed to acquire tabCapture mediaStreamId"));
          return;
        }
        resolve(id);
      });
    });

    const resp = (await chrome.runtime.sendMessage({
      type: "OFFSCREEN_START",
      streamId,
      tabId,
      apiKey,
      settings,
    } satisfies ExtMessage)) as { ok?: boolean; error?: string } | undefined;

    if (!resp?.ok) {
      return { ok: false, error: resp?.error ?? "Offscreen audio pipeline failed to start" };
    }

    await syncStatusFromOffscreen();
    await sendToTab(tabId, { type: "OVERLAY_STATUS_UPDATE", status: cachedStatus });
    return { ok: true };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
}

async function stopCapture(purgeApiKey: boolean): Promise<void> {
  const prevTabId = cachedStatus.tabId;
  try {
    await chrome.runtime.sendMessage({
      type: "OFFSCREEN_STOP",
      purgeApiKey,
    } satisfies ExtMessage);
  } catch {
    // No active offscreen receiver
  }
  if (await hasOffscreenDocument()) {
    try {
      await chrome.offscreen.closeDocument();
    } catch {
      // ignore
    }
  }

  cachedStatus = {
    ...INITIAL_RUNTIME_STATUS,
    bilingual: cachedStatus.bilingual,
    fontSizePx: cachedStatus.fontSizePx,
    overlayOpacity: cachedStatus.overlayOpacity,
    overlayLocked: cachedStatus.overlayLocked,
    detail: purgeApiKey ? "API Key deleted" : "Stopped",
  };

  if (prevTabId !== null) {
    await sendToTab(prevTabId, { type: "OVERLAY_HIDE" });
  }
  await restoreAllManagedFullscreenWindows();
}

async function refreshModelsFromApi(): Promise<{
  ok: boolean;
  models?: ExtensionSettings["discoveredModels"];
  error?: string;
}> {
  const apiKey = await loadApiKey();
  if (!apiKey) {
    return { ok: false, error: "Please save your Gemini API Key before refreshing models." };
  }

  try {
    const url = `https://generativelanguage.googleapis.com/v1beta/models?pageSize=1000&key=${encodeURIComponent(apiKey)}`;
    const res = await fetch(url);
    if (!res.ok) {
      const body = await res.text();
      return { ok: false, error: `models.list HTTP ${res.status}: ${body.slice(0, 180)}` };
    }
    const json = (await res.json()) as { models?: ApiModelListItem[] };
    const merged = mergeDiscoveredBidiModels(json.models ?? []);
    await saveSettings({ discoveredModels: merged });
    return { ok: true, models: merged };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
}

// Re-sync live status if Service Worker wakes up while Offscreen is running.
void syncStatusFromOffscreen();

chrome.tabs.onRemoved.addListener((removedTabId) => {
  if (cachedStatus.active && cachedStatus.tabId === removedTabId) {
    void stopCapture(false);
  }
});

chrome.runtime.onMessage.addListener((message: ExtMessage, sender, sendResponse) => {
  switch (message.type) {
    case "POPUP_GET_STATE": {
      void (async () => {
        const [settings, apiKey, status] = await Promise.all([
          loadSettings(),
          loadApiKey(),
          syncStatusFromOffscreen(),
        ]);
        sendResponse({
          settings,
          keyInfo: maskApiKeyForDisplay(apiKey),
          status,
        });
      })();
      return true;
    }

    case "POPUP_SAVE_SETTINGS": {
      void (async () => {
        const next = await saveSettings(message.settings);
        cachedStatus = {
          ...cachedStatus,
          bilingual: next.bilingual,
          fontSizePx: next.fontSizePx,
          overlayOpacity: next.overlayOpacity,
          overlayLocked: next.overlayLocked,
        };
        void chrome.runtime
          .sendMessage({
            type: "OFFSCREEN_UPDATE_DISPLAY",
            bilingual: next.bilingual,
            fontSizePx: next.fontSizePx,
            overlayOpacity: next.overlayOpacity,
            overlayLocked: next.overlayLocked,
          } satisfies ExtMessage)
          .catch(() => {});
        if (cachedStatus.active && cachedStatus.tabId !== null) {
          await sendToTab(cachedStatus.tabId, {
            type: "OVERLAY_UPDATE_APPEARANCE",
            bilingual: next.bilingual,
            fontSizePx: next.fontSizePx,
            overlayOpacity: next.overlayOpacity,
            overlayLocked: next.overlayLocked,
          });
        }
        sendResponse({ ok: true, settings: next });
      })();
      return true;
    }

    case "POPUP_SAVE_API_KEY": {
      void (async () => {
        const cleaned = message.apiKey.trim();
        if (!cleaned) {
          sendResponse({ ok: false, error: "API Key cannot be empty." });
          return;
        }
        // Stored strictly in chrome.storage.local (never chrome.storage.sync).
        await chrome.storage.local.set({ [API_KEY_STORAGE_KEY]: cleaned });
        sendResponse({ ok: true, keyInfo: maskApiKeyForDisplay(cleaned) });
      })();
      return true;
    }

    case "POPUP_DELETE_API_KEY": {
      void (async () => {
        // 1. Remove from chrome.storage.local completely
        await chrome.storage.local.remove(API_KEY_STORAGE_KEY);
        // 2. Stop active capture, close Offscreen document, and purge in-memory references
        await stopCapture(true);
        // 3. Verify storage has zero apiKey remaining
        const verify = await chrome.storage.local.get(API_KEY_STORAGE_KEY);
        const stillPresent = API_KEY_STORAGE_KEY in verify;
        sendResponse({
          ok: !stillPresent,
          keyInfo: maskApiKeyForDisplay(undefined),
          status: cachedStatus,
        });
      })();
      return true;
    }

    case "POPUP_REFRESH_MODELS": {
      void refreshModelsFromApi().then(sendResponse);
      return true;
    }

    case "POPUP_START_TAB": {
      void startCaptureOnTab(message.tabId).then(sendResponse);
      return true;
    }

    case "POPUP_STOP": {
      void stopCapture(false).then(() => sendResponse({ ok: true, status: cachedStatus }));
      return true;
    }

    case "POPUP_OPEN_PIP": {
      void (async () => {
        const tabId = message.tabId ?? cachedStatus.tabId;
        if (tabId === null) {
          sendResponse({ ok: false, error: "Start subtitles on a tab before opening PiP." });
          return;
        }
        await sendToTab(tabId, { type: "OVERLAY_OPEN_PIP" });
        sendResponse({ ok: true });
      })();
      return true;
    }

    case "POPUP_RESET_OVERLAY_POSITION": {
      void (async () => {
        const tabId = message.tabId ?? cachedStatus.tabId;
        if (tabId !== null) {
          await sendToTab(tabId, { type: "OVERLAY_RESET_POSITION" });
        }
        sendResponse({ ok: true });
      })();
      return true;
    }

    case "OFFSCREEN_STATUS_UPDATE": {
      cachedStatus = message.status;
      if (cachedStatus.tabId !== null) {
        void sendToTab(cachedStatus.tabId, {
          type: "OVERLAY_STATUS_UPDATE",
          status: cachedStatus,
        });
      }
      return false;
    }

    case "OFFSCREEN_CAPTION_FRAME": {
      void sendToTab(message.tabId, {
        type: "OVERLAY_CAPTION_FRAME",
        frame: message.frame,
      });
      return false;
    }

    case "OVERLAY_TOGGLE_BILINGUAL": {
      void (async () => {
        const next = await saveSettings({ bilingual: message.bilingual });
        void chrome.runtime
          .sendMessage({
            type: "OFFSCREEN_UPDATE_DISPLAY",
            bilingual: next.bilingual,
            fontSizePx: next.fontSizePx,
            overlayOpacity: next.overlayOpacity,
            overlayLocked: next.overlayLocked,
          } satisfies ExtMessage)
          .catch(() => {});
      })();
      return false;
    }

    case "OVERLAY_ADJUST_FONT": {
      void (async () => {
        const clamped = Math.max(14, Math.min(36, Math.round(message.fontSizePx)));
        const next = await saveSettings({ fontSizePx: clamped });
        void chrome.runtime
          .sendMessage({
            type: "OFFSCREEN_UPDATE_DISPLAY",
            bilingual: next.bilingual,
            fontSizePx: next.fontSizePx,
            overlayOpacity: next.overlayOpacity,
            overlayLocked: next.overlayLocked,
          } satisfies ExtMessage)
          .catch(() => {});
      })();
      return false;
    }

    case "OVERLAY_FULLSCREEN_CHANGE": {
      if (cachedStatus.active) {
        void syncWindowFullscreenForCapture(sender.tab?.windowId, message.isFullscreen);
      }
      return false;
    }

    case "OVERLAY_REQUEST_STOP": {
      void stopCapture(false);
      return false;
    }

    default:
      return false;
  }
});
