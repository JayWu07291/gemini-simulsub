<div align="center">

# Gemini SimulSub

**Real-time bilingual simultaneous subtitles (SimulST) for livestreams and videos — powered by the Google Gemini Live API.**

[English](./README.md) · [繁體中文](./README.zh-TW.md)

[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](./LICENSE)
[![Manifest V3](https://img.shields.io/badge/Chrome%20%26%20Edge-Manifest%20V3-4285F4.svg)](https://developer.chrome.com/docs/extensions/mv3/intro/)
[![TypeScript](https://img.shields.io/badge/TypeScript-Strict-3178C6.svg)](https://www.typescriptlang.org/)
[![Gemini Live API](https://img.shields.io/badge/Powered%20by-Gemini%20Live%20API-8E75B2.svg)](https://ai.google.dev/api/live)

[Features](#-features) · [Quick Start](#-quick-start) · [Privacy & Security](#-privacy--security-byok) · [Architecture](#-architecture) · [Development](#-development--testing)

</div>

---

**Gemini SimulSub** is a lightweight, clean-room Chrome & Microsoft Edge (Manifest V3) extension that captures audio directly from any browser tab—such as YouTube Live, Twitch, Niconico, QloveR, Radiko, or Abema—and renders smooth, centered bilingual subtitles in real time using your own Gemini API key.

No backend server. No account registration. Zero UI clutter over your video.

---

## ✨ Features

- **Paired Interlinear Bilingual Subtitles**: Each source-language line (e.g., Japanese) sits directly above its corresponding translated line (e.g., Traditional Chinese), capped at **2 bilingual pairs** so captions stay compact and easy to scan.
- **Smooth Rolling Animations**: Keyed DOM reconciliation with FLIP transitions smoothly glides older lines upward while new lines fade in from below—no jarring snaps or flicker.
- **Unobtrusive, Click-Through Overlay**: All controls live in the extension popup. The in-page subtitle overlay has zero permanent toolbars, defaults to **mouse click-through** (`pointer-events: none`), and supports **0%–100% background opacity** (set to `0%` for borderless cinema-style subtitles).
- **True Fullscreen Support**: Uses the browser's Top Layer (`popover="manual"`) plus automatic OS fullscreen window elevation during `tabCapture` so subtitles stay crisp above true fullscreen videos (and cleanly restore the window on exit).
- **Document Picture-in-Picture (PiP)**: Pop subtitles out into an always-on-top floating window sharing the exact same subtitle renderer.
- **Built for Multi-Hour Livestreams**:
  - **Automatic Resampling**: Pure-TypeScript Kaiser-windowed polyphase FIR resampler automatically handles 44.1 kHz, 48 kHz, 96 kHz, or any browser audio rate → 16 kHz Int16 PCM (**> 83 dB** aliasing suppression, **~0.006 ms** per 128-sample AudioWorklet quantum) while keeping local tab playback pass-through active.
  - **Zero-Drop `GoAway` Rotation**: Make-before-break standby WebSocket rotation using `sessionResumptionUpdate` handles ensures continuous sessions past the ~10-minute socket lifetime without losing in-flight utterances.
  - **Sparse Silence Keepalive**: Sends minimal 100 ms silence frames every 45 seconds during pauses to stay alive past Gemini Live's 120-second inactivity timeout without paying continuous audio cost.
- **Future-Proof Gemini Live Model Support**: Works with dedicated Live Translate models (e.g., `gemini-4-live-translate`) and general Gemini Live audio models (`gemini-2.5-flash-native-audio-*`), with live `models.list` refresh, custom model ID input, switchable glossary presets & style prompts, and automatic setup-field degradation.

---

## 🚀 Quick Start

### Prerequisites

- **Node.js** `>= 20` and **pnpm** `>= 9`
- **Google Chrome** or **Microsoft Edge** (Chromium-based)
- A **Google Gemini API Key** from [Google AI Studio](https://aistudio.google.com/apikey)

### 1. Build the Extension

```bash
git clone https://github.com/JayWu07291/gemini-simulsub.git
cd gemini-simulsub
pnpm install
pnpm run build
```

This compiles the unpacked Manifest V3 extension into the `dist/` directory.

### 2. Load into Chrome or Microsoft Edge

- **Chrome**: Open `chrome://extensions`, enable **Developer mode** (top right), click **Load unpacked**, and select the `dist/` folder.
- **Edge**: Open `edge://extensions`, enable **Developer mode** (left sidebar), click **Load unpacked**, and select the `dist/` folder.

### 3. Start Watching

1. Open any livestream or video tab (e.g., YouTube Live, Twitch, QloveR, Niconico).
2. Click the **Gemini SimulSub** icon in your browser toolbar.
3. Paste your **Gemini API Key** and click **Save** (stored locally only—no need to re-enter after reboot).
4. *(Optional)* Click **Refresh Models** to query your account's available `bidiGenerateContent` models, or add streamer/game names under **Glossary & Style**.
5. Click **Start Live Subtitles**—enter fullscreen anytime and adjust opacity, font size, or bilingual mode directly from the popup.

---

## 🔒 Privacy & Security (BYOK)

- **100% Direct Client-to-Gemini**: Audio streams directly from your browser to Google's official `generativelanguage.googleapis.com` WebSocket endpoint. There is no intermediary proxy or telemetry server.
- **Local-Only Key Storage**: Your API key is stored exclusively in `chrome.storage.local`. It is **never** written to `chrome.storage.sync`, `localStorage`, OS environment variables, or disk files.
- **One-Click Complete Deletion**: Clicking **Delete Key** in the popup immediately removes the key from `chrome.storage.local`, terminates the active WebSocket & Offscreen audio pipeline, and clears all in-memory references—leaving zero copies behind.
- **Least-Privilege Permissions**: Uses `activeTab`, `tabCapture`, `offscreen`, `storage`, and `scripting` (host permission scoped strictly to `https://generativelanguage.googleapis.com/*`).

---

## 🏗️ Architecture

All core DSP, protocol, alignment, and caption layout logic lives in pure TypeScript under `src/core/` with **zero `chrome.*`, DOM, or Node.js dependencies** (enforced by automated tests), while `src/extension/` acts as a thin Chrome MV3 shell.

```mermaid
flowchart LR
  Tab["Active Browser Tab Audio"] --> Offscreen["Offscreen Document<br/>(Local Audio Pass-Through)"]
  Offscreen --> Worklet["AudioWorkletProcessor<br/>core/resampler.ts (16kHz PCM)"]
  Worklet --> Session["core/live-session.ts<br/>(WebSocket + GoAway + Keepalive)"]
  Session <--> Gemini["Gemini Live API<br/>(BidiGenerateContent WSS)"]
  Session --> Aligner["core/bilingual-aligner.ts<br/>(Dual-Stream + LocalAgreement)"]
  Aligner --> Engine["core/caption-engine.ts<br/>(Paired Rows + CJK Kinsoku)"]
  Engine --> SW["MV3 Service Worker<br/>(Storage + Fullscreen Sync)"]
  SW --> View["Shadow DOM Overlay (Top Layer)<br/>& Document PiP Window"]
```

| Module | Purpose |
| --- | --- |
| `src/core/resampler.ts` | Anti-aliased Kaiser-windowed polyphase FIR resampler (44.1k / 48k / 96k → 16kHz Int16 PCM) |
| `src/core/model-registry.ts` | Gemini Live capability profiles, `models.list` filter, setup builder, and auto-degradation |
| `src/core/instruction.ts` | Glossary parser & simultaneous-translation `systemInstruction` composer |
| `src/core/live-session.ts` | WebSocket state machine (`GoAway` make-before-break, `sessionResumption`, 45s sparse keepalive) |
| `src/core/bilingual-aligner.ts` | Asynchronous dual-stream alignment (`orphanInputDropCount === 0`), clause auto-splitting, `LocalAgreement-2` |
| `src/core/caption-engine.ts` | Balanced CJK/Latin line-breaking, kinsoku rules, and 2-row paired bilingual layout |
| `src/extension/` | Thin MV3 shell (`service-worker`, `offscreen`, `audio-worklet`, `caption-view`, `overlay`, `pip`, `popup`) |

---

## 🧪 Development & Testing

```bash
pnpm run typecheck   # Strict TypeScript type checking across src/, tests/, and experiments/
pnpm test            # Deterministic Vitest unit, replay, DSP, and architecture-boundary tests
pnpm run exp:dsp     # Anti-aliased resampler spectral attenuation & AudioWorklet quantum benchmark
pnpm run build       # Bundle unpacked MV3 extension into dist/
pnpm run test:e2e    # Playwright Chromium MV3 fault-injection E2E suite (mock Live WS server)
```

### DSP Benchmark Snapshot (`pnpm run exp:dsp`)

| Input Rate → 16 kHz | Polyphase Structure | Passband Flatness (300 Hz–6 kHz) | Worst Stopband Attenuation (≥ 8 kHz) | 128-Sample Quantum (P95) |
| --- | --- | --- | --- | --- |
| **44.1 kHz** | Exact `160 × 112` | `±0.000 dB` | **83.6 dB** (Float32) / **83.0 dB** (Int16) | **0.0066 ms** |
| **48 kHz** | Exact `1 × 120` | `±0.001 dB` | **85.2 dB** (Float32) / **84.6 dB** (Int16) | **0.0062 ms** |
| **96 kHz** | Exact `1 × 240` | `±0.001 dB` | **86.6 dB** (Float32) / **87.6 dB** (Int16) | **0.0060 ms** |

---

## ❓ FAQ / Troubleshooting

- **How do I drag or resize the subtitle overlay?**  
  Open the extension popup and uncheck **Lock Overlay (Click-Through)**. Drag the subtitle box anywhere or resize its width from the bottom-right corner, then re-check Lock Overlay to make it click-through again.
- **How do I remove my API Key completely?**  
  Click **Delete Key** in the extension popup. It immediately stops the live session and erases the key from `chrome.storage.local`.
- **A newly released Gemini Live model isn't listed yet.**  
  Click **Refresh Models** in the popup to fetch the latest `bidiGenerateContent` models from Google, or paste the model ID directly into the **Custom Model ID** field.

---

## 📄 License

Distributed under the [MIT License](./LICENSE).
