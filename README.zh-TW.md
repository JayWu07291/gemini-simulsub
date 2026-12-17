<div align="center">

# Gemini SimulSub

**基於 Google Gemini Live API 的 Chrome / Edge 即時雙語同步字幕擴充功能（SimulST）**

[English](./README.md) · [繁體中文](./README.zh-TW.md)

[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](./LICENSE)
[![Manifest V3](https://img.shields.io/badge/Chrome%20%26%20Edge-Manifest%20V3-4285F4.svg)](https://developer.chrome.com/docs/extensions/mv3/intro/)
[![TypeScript](https://img.shields.io/badge/TypeScript-Strict-3178C6.svg)](https://www.typescriptlang.org/)

</div>

---

**Gemini SimulSub** 是一款輕量、無後端的 Chrome 與 Microsoft Edge（Manifest V3）擴充功能，專為即時收看日文/外語直播（YouTube Live、Twitch、QloveR、Niconico、Radiko、Abema 等）設計。只需填入自己的 Gemini API Key，即可直接擷取分頁音訊並在影片上呈現平滑、置中的雙語同步字幕。

## ✨ 核心特色

- **日文緊貼對應中文（最多兩組雙語字幕）**：每組字幕將原文置於對應譯文的正上方，並自動針對長段連續直播獨白進行子句切分與平衡斷行（支援中日文禁則處理與英文單字邊界）。
- **平滑捲動動畫**：採用 Keyed DOM + FLIP 補間動畫，新句從下方淡入滑上、舊句平順往上推升，避免生硬跳行或閃爍。
- **極致無感的真全螢幕字幕**：
  - 所有控制皆收於外掛彈窗，頁內字幕無常駐工具列，預設啟用**滑鼠穿透鎖定**，不干擾點擊影片或操作進度條。
  - 支援 **0%～100% 背景透明度**（調至 `0%` 即為無底框純浮動字幕）。
  - 結合瀏覽器 **Top Layer（Popover API）** 與 `tabCapture` 全螢幕視窗同步，點選播放器全螢幕即可進入**真正的系統全螢幕**（退出時自動還原視窗）。
- **獨立子母畫面（Document PiP）**：可隨時彈出獨立置頂字幕視窗，與頁內字幕共用同一渲染元件。
- **專為數小時長直播打造**：
  - 內建純 TypeScript Kaiser 窗多相 FIR 抗混疊重取樣，自動適配 44.1 kHz / 48 kHz / 96 kHz 轉 16 kHz Int16 PCM（阻帶抑制 > 83 dB、耗時 ~0.006 ms），同時維持分頁本地音效直通播放不靜音。
  - 支援 `GoAway` 雙連線 make-before-break 無縫輪替與 45 秒稀疏靜音保活（避免 120 秒靜默斷線與無謂費用）。
- **多模型相容與可切換詞彙表**：支援專用 Live Translate 模型與通用 Gemini Live 語音模型，內建 `models.list` 一鍵更新、自訂模型 ID、設定欄位自動降級，以及可快速切換的多組自訂詞彙表（支援新增、改名、編輯、刪除，並保留簡稱／暱稱原稱呼不強制展開）。

## 🚀 快速安裝與使用

### 環境需求
- **Node.js** `>= 20` 與 **pnpm** `>= 9`
- **Google Chrome** 或 **Microsoft Edge**
- 於 [Google AI Studio](https://aistudio.google.com/apikey) 申請的 Gemini API Key

### 1. 建置擴充功能

```bash
git clone https://github.com/JayWu07291/gemini-simulsub.git
cd gemini-simulsub
pnpm install
pnpm run build
```

### 2. 載入瀏覽器
- **Microsoft Edge**：開啟 `edge://extensions` → 開啟左側**開發人員模式** → 點選**載入解壓縮的擴充功能** → 選擇 `dist/` 資料夾。
- **Google Chrome**：開啟 `chrome://extensions` → 開啟右上角**開發人員模式** → 點選**載入未封裝項目** → 選擇 `dist/` 資料夾。

### 3. 開始看直播
1. 打開任意直播或影片分頁，點擊工具列的 **Gemini SimulSub** 圖示。
2. 輸入您的 Gemini API Key 並按下**儲存**（重開瀏覽器或重開機不需重填）。
3. 視需要於「詞彙表與翻譯風格」填入實況主名稱或梗詞（例如 `草 = 笑死`）。
4. 按下**開始目前分頁即時字幕**即可使用；需要調整字幕位置時，暫時取消勾選「鎖定字幕」拖曳完成後再勾回即可。

## 🔒 隱私與金鑰安全（BYOK）

- **零中轉伺服器**：音訊僅由您的瀏覽器直連 Google 官方 `generativelanguage.googleapis.com`。
- **僅存本機隔離空間**：API Key 只儲存在 `chrome.storage.local`，絕不寫入 `chrome.storage.sync` 雲端同步、系統環境變數或任何檔案。
- **一鍵徹底清除**：點擊彈窗內的**刪除 Key**會立即移除 `chrome.storage.local` 內的金鑰、中止 WebSocket 與音訊管線並清除記憶體參照，不留任何殘留副本。

## 🧪 開發與驗證

```bash
pnpm run typecheck   # TypeScript 嚴格型別檢查
pnpm test            # 核心單元測試、回放測試、DSP 與架構邊界測試
pnpm run exp:dsp     # 抗混疊重取樣頻譜與延遲基準測試
pnpm run build       # 打包未封裝 MV3 擴充功能至 dist/
pnpm run test:e2e    # Playwright Chromium MV3 故障注入端對端測試
```

## 📄 授權

本專案採用 [MIT License](./LICENSE) 授權。
