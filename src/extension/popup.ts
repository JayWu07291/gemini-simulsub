/**
 * Chrome MV3 Popup settings & control script.
 * Communicates strictly with service-worker.ts via chrome.runtime.sendMessage.
 */

import type { LiveModelProfile } from "../core/model-registry.ts";
import {
  type GlossaryPreset,
  NONE_GLOSSARY_PRESET_ID,
  deleteGlossaryPreset,
  upsertGlossaryPreset,
} from "./glossary-presets.ts";
import type {
  ExtMessage,
  ExtensionSettings,
  MaskedKeyInfo,
  RuntimeStatus,
} from "./protocol.ts";

const $ = <T extends HTMLElement>(id: string): T => {
  const el = document.getElementById(id);
  if (!el) throw new Error(`Missing element #${id}`);
  return el as T;
};

const statusDot = $<HTMLSpanElement>("statusDot");
const statusText = $<HTMLSpanElement>("statusText");
const statusMsg = $<HTMLDivElement>("statusMsg");
const toggleStartBtn = $<HTMLButtonElement>("toggleStartBtn");
const openPipBtn = $<HTMLButtonElement>("openPipBtn");

const keyBadge = $<HTMLDivElement>("keyBadge");
const keyBadgeText = $<HTMLSpanElement>("keyBadgeText");
const deleteKeyBtn = $<HTMLButtonElement>("deleteKeyBtn");
const apiKeyInput = $<HTMLInputElement>("apiKeyInput");
const saveKeyBtn = $<HTMLButtonElement>("saveKeyBtn");

const refreshModelsBtn = $<HTMLButtonElement>("refreshModelsBtn");
const modelSelect = $<HTMLSelectElement>("modelSelect");
const customModelInput = $<HTMLInputElement>("customModelInput");
const targetLangSelect = $<HTMLSelectElement>("targetLangSelect");
const sourceHintSelect = $<HTMLSelectElement>("sourceHintSelect");
const bilingualCheck = $<HTMLInputElement>("bilingualCheck");
const fontSizeRange = $<HTMLInputElement>("fontSizeRange");
const fontSizeLabel = $<HTMLSpanElement>("fontSizeLabel");
const opacityRange = $<HTMLInputElement>("opacityRange");
const opacityLabel = $<HTMLSpanElement>("opacityLabel");
const lockOverlayCheck = $<HTMLInputElement>("lockOverlayCheck");
const resetPosBtn = $<HTMLButtonElement>("resetPosBtn");
const glossaryPresetSelect = $<HTMLSelectElement>("glossaryPresetSelect");
const addGlossaryPresetBtn = $<HTMLButtonElement>("addGlossaryPresetBtn");
const advancedDetails = $<HTMLDetailsElement>("advancedDetails");
const glossaryNameInput = $<HTMLInputElement>("glossaryNameInput");
const deleteGlossaryPresetBtn = $<HTMLButtonElement>("deleteGlossaryPresetBtn");
const glossaryInput = $<HTMLTextAreaElement>("glossaryInput");
const styleInput = $<HTMLTextAreaElement>("styleInput");
const saveAdvancedBtn = $<HTMLButtonElement>("saveAdvancedBtn");

let currentStatus: RuntimeStatus | null = null;
let hasApiKey = false;
let glossaryPresets: GlossaryPreset[] = [];
let activeGlossaryPresetId = NONE_GLOSSARY_PRESET_ID;

function showMessage(text: string, isError = false): void {
  statusMsg.textContent = text;
  statusMsg.className = isError ? "msg err" : "msg";
}

function renderKeyInfo(info: MaskedKeyInfo): void {
  hasApiKey = info.hasApiKey;
  if (info.hasApiKey) {
    keyBadge.className = "key-badge";
    keyBadgeText.textContent = `已儲存本機 Key（${info.maskedHint}）`;
    deleteKeyBtn.disabled = false;
  } else {
    keyBadge.className = "key-badge empty";
    keyBadgeText.textContent = "尚未設定 API Key";
    deleteKeyBtn.disabled = true;
  }
}

function renderModels(models: readonly LiveModelProfile[], selectedId: string): void {
  modelSelect.replaceChildren();
  for (const m of models) {
    const opt = document.createElement("option");
    opt.value = m.id;
    const tag = m.kind === "dedicated-translate" ? "[專用翻譯]" : "[通用 Live]";
    opt.textContent = `${tag} ${m.displayName}`;
    modelSelect.append(opt);
  }
  if (models.some((m) => m.id === selectedId)) {
    modelSelect.value = selectedId;
  }
}

function renderGlossaryPresets(presets: readonly GlossaryPreset[], selectedId: string): void {
  glossaryPresets = [...presets];
  activeGlossaryPresetId = selectedId;

  glossaryPresetSelect.replaceChildren();
  for (const p of glossaryPresets) {
    const opt = document.createElement("option");
    opt.value = p.id;
    opt.textContent = p.name;
    glossaryPresetSelect.append(opt);
  }

  const active = glossaryPresets.find((p) => p.id === activeGlossaryPresetId) ?? glossaryPresets[0];
  if (active) {
    activeGlossaryPresetId = active.id;
    glossaryPresetSelect.value = active.id;
    const isNone = active.id === NONE_GLOSSARY_PRESET_ID;
    glossaryNameInput.value = active.name;
    glossaryNameInput.disabled = isNone;
    glossaryInput.value = active.content;
    glossaryInput.disabled = isNone;
    deleteGlossaryPresetBtn.disabled = isNone;
  }
}

function renderStatus(status: RuntimeStatus): void {
  currentStatus = status;
  statusDot.dataset.state = status.sessionState;

  const stateLabels: Record<RuntimeStatus["sessionState"], string> = {
    idle: "待命",
    connecting: "連線中…",
    ready: status.inputSampleRate
      ? `運作中 (${(status.inputSampleRate / 1000).toFixed(1)}kHz)`
      : "運作中",
    rotating: "無縫輪替中",
    reconnecting: "重連中…",
    closed: "已停止",
    error: "發生錯誤",
  };
  statusText.textContent = stateLabels[status.sessionState] ?? status.sessionState;

  if (status.active) {
    toggleStartBtn.textContent = "停止即時字幕";
    toggleStartBtn.className = "btn-primary btn-stop";
    openPipBtn.disabled = false;
  } else {
    toggleStartBtn.textContent = "開始目前分頁即時字幕";
    toggleStartBtn.className = "btn-primary";
    openPipBtn.disabled = true;
  }

  if (status.sessionState === "error" && status.detail) {
    showMessage(status.detail, true);
  } else if (status.degradedNotes.length > 0 && status.active) {
    showMessage(`已自動相容調整：${status.degradedNotes[status.degradedNotes.length - 1]}`, false);
  }
}

async function sendMsg<T = unknown>(msg: ExtMessage): Promise<T> {
  return (await chrome.runtime.sendMessage(msg)) as T;
}

async function hydrate(): Promise<void> {
  const resp = await sendMsg<{
    settings: ExtensionSettings;
    keyInfo: MaskedKeyInfo;
    status: RuntimeStatus;
  }>({ type: "POPUP_GET_STATE" });

  renderKeyInfo(resp.keyInfo);
  renderModels(resp.settings.discoveredModels, resp.settings.modelId);
  customModelInput.value = resp.settings.customModelId;
  targetLangSelect.value = resp.settings.targetLanguageCode;
  sourceHintSelect.value = resp.settings.sourceLanguageHint;
  bilingualCheck.checked = resp.settings.bilingual;
  fontSizeRange.value = String(resp.settings.fontSizePx);
  fontSizeLabel.textContent = `${resp.settings.fontSizePx}px`;
  const opacityPct = Math.round(resp.settings.overlayOpacity * 100);
  opacityRange.value = String(opacityPct);
  opacityLabel.textContent = `${opacityPct}%`;
  lockOverlayCheck.checked = resp.settings.overlayLocked;
  renderGlossaryPresets(resp.settings.glossaryPresets, resp.settings.activeGlossaryPresetId);
  styleInput.value = resp.settings.styleInstruction;
  renderStatus(resp.status);
}

async function persistSettings(patch: Partial<ExtensionSettings>): Promise<void> {
  await sendMsg({ type: "POPUP_SAVE_SETTINGS", settings: patch });
}

saveKeyBtn.addEventListener("click", async () => {
  const raw = apiKeyInput.value.trim();
  if (!raw) {
    showMessage("請先輸入 Gemini API Key。", true);
    return;
  }
  const resp = await sendMsg<{ ok: boolean; keyInfo?: MaskedKeyInfo; error?: string }>({
    type: "POPUP_SAVE_API_KEY",
    apiKey: raw,
  });
  if (resp.ok && resp.keyInfo) {
    apiKeyInput.value = "";
    renderKeyInfo(resp.keyInfo);
    showMessage("API Key 已安全儲存於本機瀏覽器（chrome.storage.local）。");
  } else {
    showMessage(resp.error ?? "儲存失敗。", true);
  }
});

deleteKeyBtn.addEventListener("click", async () => {
  const resp = await sendMsg<{ ok: boolean; keyInfo: MaskedKeyInfo; status: RuntimeStatus }>({
    type: "POPUP_DELETE_API_KEY",
  });
  apiKeyInput.value = "";
  renderKeyInfo(resp.keyInfo);
  renderStatus(resp.status);
  showMessage(resp.ok ? "API Key 已徹底刪除，無任何殘留副本。" : "刪除過程發生異常，請再試一次。", !resp.ok);
});

refreshModelsBtn.addEventListener("click", async () => {
  if (!hasApiKey) {
    showMessage("請先儲存 API Key 才能查詢可用模型。", true);
    return;
  }
  refreshModelsBtn.disabled = true;
  showMessage("正在呼叫 models.list 查詢支援 Live API 的模型…");
  try {
    const resp = await sendMsg<{ ok: boolean; models?: LiveModelProfile[]; error?: string }>({
      type: "POPUP_REFRESH_MODELS",
    });
    if (resp.ok && resp.models) {
      renderModels(resp.models, modelSelect.value);
      showMessage(`已更新 ${resp.models.length} 個可用 Live 模型。`);
    } else {
      showMessage(resp.error ?? "刷新模型失敗。", true);
    }
  } finally {
    refreshModelsBtn.disabled = false;
  }
});

toggleStartBtn.addEventListener("click", async () => {
  toggleStartBtn.disabled = true;
  try {
    if (currentStatus?.active) {
      const resp = await sendMsg<{ ok: boolean; status: RuntimeStatus }>({ type: "POPUP_STOP" });
      renderStatus(resp.status);
      showMessage("已停止同步字幕。");
    } else {
      if (!hasApiKey) {
        showMessage("請先輸入並儲存 Gemini API Key。", true);
        return;
      }
      const updatedPresets =
        activeGlossaryPresetId === NONE_GLOSSARY_PRESET_ID
          ? glossaryPresets
          : upsertGlossaryPreset(glossaryPresets, {
              id: activeGlossaryPresetId,
              name: glossaryNameInput.value,
              content: glossaryInput.value,
            });
      await persistSettings({
        modelId: modelSelect.value,
        customModelId: customModelInput.value.trim(),
        targetLanguageCode: targetLangSelect.value,
        sourceLanguageHint: sourceHintSelect.value,
        bilingual: bilingualCheck.checked,
        fontSizePx: Number(fontSizeRange.value),
        overlayOpacity: Number(opacityRange.value) / 100,
        overlayLocked: lockOverlayCheck.checked,
        glossaryPresets: updatedPresets,
        activeGlossaryPresetId,
        styleInstruction: styleInput.value,
      });
      showMessage("正在啟動分頁音訊擷取與 Gemini Live 連線…");
      const resp = await sendMsg<{ ok: boolean; error?: string }>({ type: "POPUP_START_TAB" });
      if (!resp.ok) {
        showMessage(resp.error ?? "啟動失敗。", true);
      } else {
        await hydrate();
        showMessage("字幕已啟動！切換全螢幕也會自動跟隨顯示。");
      }
    }
  } finally {
    toggleStartBtn.disabled = false;
  }
});

openPipBtn.addEventListener("click", async () => {
  const resp = await sendMsg<{ ok: boolean; error?: string }>({ type: "POPUP_OPEN_PIP" });
  if (!resp.ok) {
    showMessage(resp.error ?? "無法開啟 PiP（若瀏覽器要求頁面點擊，請直接點頁內字幕條上的 PiP 按鈕）。", true);
  }
});

modelSelect.addEventListener("change", () => void persistSettings({ modelId: modelSelect.value }));
customModelInput.addEventListener("change", () =>
  void persistSettings({ customModelId: customModelInput.value.trim() }),
);
targetLangSelect.addEventListener("change", () =>
  void persistSettings({ targetLanguageCode: targetLangSelect.value }),
);
sourceHintSelect.addEventListener("change", () =>
  void persistSettings({ sourceLanguageHint: sourceHintSelect.value }),
);
bilingualCheck.addEventListener("change", () =>
  void persistSettings({ bilingual: bilingualCheck.checked }),
);
fontSizeRange.addEventListener("input", () => {
  const px = Number(fontSizeRange.value);
  fontSizeLabel.textContent = `${px}px`;
  void persistSettings({ fontSizePx: px });
});
opacityRange.addEventListener("input", () => {
  const pct = Number(opacityRange.value);
  opacityLabel.textContent = `${pct}%`;
  void persistSettings({ overlayOpacity: pct / 100 });
});
lockOverlayCheck.addEventListener("change", () => {
  void persistSettings({ overlayLocked: lockOverlayCheck.checked });
  showMessage(
    lockOverlayCheck.checked
      ? "字幕已鎖定並開啟滑鼠穿透（不干擾點擊影片）。"
      : "已解鎖：可在影片畫面上拖曳字幕位置或調寬。",
  );
});
resetPosBtn.addEventListener("click", async () => {
  await sendMsg({ type: "POPUP_RESET_OVERLAY_POSITION" });
  showMessage("字幕位置已重設為底部置中。");
});
glossaryPresetSelect.addEventListener("change", async () => {
  const nextId = glossaryPresetSelect.value;
  renderGlossaryPresets(glossaryPresets, nextId);
  await persistSettings({
    glossaryPresets,
    activeGlossaryPresetId: nextId,
  });
  const chosen = glossaryPresets.find((p) => p.id === nextId);
  showMessage(
    currentStatus?.active
      ? `已切換詞彙表「${chosen?.name ?? ""}」（重新啟動字幕連線後生效）。`
      : `已切換詞彙表「${chosen?.name ?? ""}」。`,
  );
});

addGlossaryPresetBtn.addEventListener("click", async () => {
  const newId = `custom-${Date.now()}`;
  const nextPresets = upsertGlossaryPreset(glossaryPresets, {
    id: newId,
    name: `自訂詞彙表 ${glossaryPresets.length}`,
    content: "",
  });
  renderGlossaryPresets(nextPresets, newId);
  advancedDetails.open = true;
  glossaryNameInput.focus();
  glossaryNameInput.select();
  await persistSettings({
    glossaryPresets: nextPresets,
    activeGlossaryPresetId: newId,
  });
  showMessage("已新增詞彙表，請填寫名稱與內容後按「儲存詞彙與風格」。");
});

deleteGlossaryPresetBtn.addEventListener("click", async () => {
  if (activeGlossaryPresetId === NONE_GLOSSARY_PRESET_ID) return;
  const result = deleteGlossaryPreset(glossaryPresets, activeGlossaryPresetId);
  renderGlossaryPresets(result.glossaryPresets, result.activeGlossaryPresetId);
  await persistSettings({
    glossaryPresets: result.glossaryPresets,
    activeGlossaryPresetId: result.activeGlossaryPresetId,
  });
  showMessage("已刪除該組詞彙表，並切回「不使用詞彙表」。");
});

saveAdvancedBtn.addEventListener("click", async () => {
  const nextPresets =
    activeGlossaryPresetId === NONE_GLOSSARY_PRESET_ID
      ? glossaryPresets
      : upsertGlossaryPreset(glossaryPresets, {
          id: activeGlossaryPresetId,
          name: glossaryNameInput.value,
          content: glossaryInput.value,
        });
  renderGlossaryPresets(nextPresets, activeGlossaryPresetId);
  await persistSettings({
    glossaryPresets: nextPresets,
    activeGlossaryPresetId,
    styleInstruction: styleInput.value,
  });
  showMessage("詞彙表與翻譯風格已儲存（下次啟動連線生效）。");
});

chrome.runtime.onMessage.addListener((msg: ExtMessage) => {
  if (msg.type === "OFFSCREEN_STATUS_UPDATE") {
    renderStatus(msg.status);
  }
});

void hydrate();
