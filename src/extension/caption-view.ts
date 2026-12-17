/**
 * Shared Bilingual Subtitle View component.
 *  - Strictly interleaved bilingual rows: each Japanese/source line sits directly above
 *    its corresponding translated target line (max 2 bilingual pairs in the window).
 *  - Keyed DOM reconciliation + FLIP smooth rolling animation (old row glides up, new row slides in).
 *  - In-page Overlay (`minimal: true`): zero permanent chrome/buttons; click-through when locked.
 *  - Document PiP (`isPip: true`): clean dark window with hover-only control strip.
 */

import type { BilingualRow, CaptionFrame } from "../core/caption-engine.ts";
import type { RuntimeStatus } from "./protocol.ts";

export interface CaptionViewCallbacks {
  onToggleBilingual: (nextBilingual: boolean) => void;
  onAdjustFontSize: (nextPx: number) => void;
  onTogglePip?: () => void;
  onStop: () => void;
}

export const CAPTION_VIEW_STYLES = `
:host, .gs-root {
  all: initial;
  font-family: "Noto Sans TC", "PingFang TC", "Microsoft JhengHei", "Hiragino Sans", "Yu Gothic", system-ui, -apple-system, sans-serif;
  box-sizing: border-box;
  color: #f8fafc;
}
.gs-card {
  display: flex;
  flex-direction: column;
  width: 100%;
  border-radius: 10px;
  background: rgba(10, 12, 18, var(--gs-opacity, 0.45));
  border: 1px solid rgba(255, 255, 255, var(--gs-border-alpha, 0.08));
  box-shadow: 0 6px 24px rgba(0, 0, 0, var(--gs-shadow-alpha, 0.25));
  backdrop-filter: var(--gs-blur, blur(6px));
  -webkit-backdrop-filter: var(--gs-blur, blur(6px));
  overflow: hidden;
  user-select: none;
  transition: background 0.15s ease, border-color 0.15s ease;
}
.gs-card.gs-borderless {
  background: transparent;
  border-color: transparent;
  box-shadow: none;
  backdrop-filter: none;
  -webkit-backdrop-filter: none;
}
.gs-card.gs-unlocked {
  border: 1px dashed rgba(147, 197, 253, 0.72) !important;
  cursor: grab;
}
.gs-card.gs-unlocked:active {
  cursor: grabbing;
}
.gs-card.gs-pip-mode {
  height: 100vh;
  border-radius: 0;
  border: none;
  box-shadow: none;
  background: #0b0e14;
  backdrop-filter: none;
  -webkit-backdrop-filter: none;
}
.gs-bar {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  padding: 4px 10px;
  background: rgba(15, 23, 42, 0.78);
  border-bottom: 1px solid rgba(255, 255, 255, 0.1);
  font-size: 11px;
  color: #cbd5e1;
}
.gs-card.gs-pip-mode .gs-bar {
  position: fixed;
  top: 0;
  left: 0;
  right: 0;
  opacity: 0;
  transition: opacity 0.18s ease;
  z-index: 2;
}
.gs-card.gs-pip-mode:hover .gs-bar {
  opacity: 1;
}
.gs-edit-strip {
  display: none;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  padding: 4px 10px;
  background: rgba(30, 58, 138, 0.65);
  font-size: 11px;
  color: #dbeafe;
  cursor: grab;
}
.gs-card.gs-unlocked .gs-edit-strip {
  display: flex;
}
.gs-status {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.gs-dot {
  width: 7px;
  height: 7px;
  border-radius: 50%;
  flex-shrink: 0;
  background: #64748b;
}
.gs-dot[data-state="ready"] { background: #22c55e; }
.gs-dot[data-state="connecting"],
.gs-dot[data-state="rotating"],
.gs-dot[data-state="reconnecting"] { background: #f59e0b; }
.gs-dot[data-state="error"] { background: #ef4444; }
.gs-actions {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  flex-shrink: 0;
}
.gs-btn {
  appearance: none;
  border: 1px solid rgba(255, 255, 255, 0.22);
  background: rgba(255, 255, 255, 0.1);
  color: #f1f5f9;
  font-size: 11px;
  line-height: 1;
  padding: 3px 7px;
  border-radius: 5px;
  cursor: pointer;
  font-family: inherit;
}
.gs-btn:hover {
  background: rgba(255, 255, 255, 0.22);
}
.gs-btn.gs-btn-danger {
  border-color: rgba(239, 68, 68, 0.5);
  color: #fecaca;
}
.gs-body {
  position: relative;
  padding: 8px 16px 10px;
  display: flex;
  flex-direction: column;
  justify-content: center;
  align-items: center;
  text-align: center;
  gap: 8px;
  flex: 1;
  min-height: 40px;
  overflow: hidden;
}
.gs-whisper {
  color: rgba(226, 232, 240, 0.78);
  font-size: 12px;
  text-align: center;
  text-shadow:
    0 0 4px rgba(0, 0, 0, 0.95),
    0 1px 3px rgba(0, 0, 0, 0.95);
}
.gs-whisper.gs-whisper-err {
  color: #fca5a5;
}
.gs-row {
  display: flex;
  flex-direction: column;
  align-items: center;
  text-align: center;
  width: 100%;
  gap: 1px;
  will-change: transform, opacity;
  transition: transform 280ms cubic-bezier(0.22, 1, 0.36, 1), opacity 220ms ease;
}
.gs-row.gs-final {
  opacity: 0.92;
}
.gs-row.gs-row-entering {
  opacity: 0;
  transform: translateY(16px);
}
.gs-row.gs-row-exiting {
  position: absolute;
  pointer-events: none;
  opacity: 0;
  transform: translateY(-16px);
}
.gs-source {
  font-size: calc(var(--gs-font-size, 20px) * 0.72);
  line-height: 1.32;
  color: #e2e8f0;
  text-align: center;
  overflow-wrap: break-word;
  text-shadow:
    0 0 4px rgba(0, 0, 0, 0.95),
    0 1px 3px rgba(0, 0, 0, 0.95),
    1px 0 2px rgba(0, 0, 0, 0.85),
    -1px 0 2px rgba(0, 0, 0, 0.85);
}
.gs-target {
  font-size: var(--gs-font-size, 20px);
  font-weight: 700;
  line-height: 1.38;
  color: #ffffff;
  text-align: center;
  overflow-wrap: break-word;
  text-shadow:
    0 0 5px rgba(0, 0, 0, 0.98),
    0 1px 4px rgba(0, 0, 0, 0.98),
    1px 1px 2px rgba(0, 0, 0, 0.9),
    -1px -1px 2px rgba(0, 0, 0, 0.9);
}
.gs-provisional {
  opacity: 0.78;
}
`;

interface MountedRowDom {
  el: HTMLDivElement;
  srcEl: HTMLDivElement;
  tgtEl: HTMLDivElement;
}

export class CaptionView {
  readonly root: HTMLElement;
  readonly dragHandle: HTMLElement;
  private readonly dotEl: HTMLElement | null;
  private readonly statusTextEl: HTMLElement | null;
  private readonly bilingualBtn: HTMLButtonElement | null;
  private readonly bodyEl: HTMLElement;
  private readonly isMinimal: boolean;
  private readonly mountedRows = new Map<string, MountedRowDom>();

  private bilingual = true;
  private fontSizePx = 20;
  private opacity = 0.45;
  private locked = true;
  private lastStatus: RuntimeStatus | null = null;
  private lastFrame: CaptionFrame | null = null;

  constructor(
    doc: Document,
    callbacks: CaptionViewCallbacks,
    options: { isPip?: boolean; minimal?: boolean; pipSupported?: boolean } = {},
  ) {
    this.isMinimal = Boolean(options.minimal && !options.isPip);

    const card = doc.createElement("div");
    card.className = options.isPip ? "gs-card gs-pip-mode" : "gs-card";
    this.root = card;

    const stopDrag = (e: Event) => e.stopPropagation();

    if (this.isMinimal) {
      const editStrip = doc.createElement("div");
      editStrip.className = "gs-edit-strip";

      const label = doc.createElement("span");
      label.textContent = "拖曳調整字幕位置・右下角調寬（於擴充彈窗鎖定）";

      const actions = doc.createElement("div");
      actions.className = "gs-actions";
      if (callbacks.onTogglePip && options.pipSupported !== false) {
        const pipBtn = doc.createElement("button");
        pipBtn.type = "button";
        pipBtn.className = "gs-btn";
        pipBtn.textContent = "獨立視窗 PiP";
        pipBtn.addEventListener("pointerdown", stopDrag);
        pipBtn.addEventListener("click", (e) => {
          e.stopPropagation();
          callbacks.onTogglePip?.();
        });
        actions.append(pipBtn);
      }

      editStrip.append(label, actions);
      card.append(editStrip);

      this.dragHandle = card;
      this.dotEl = null;
      this.statusTextEl = null;
      this.bilingualBtn = null;
    } else {
      const bar = doc.createElement("div");
      bar.className = "gs-bar";

      const statusWrap = doc.createElement("div");
      statusWrap.className = "gs-status";

      this.dotEl = doc.createElement("span");
      this.dotEl.className = "gs-dot";
      this.dotEl.dataset.state = "idle";

      this.statusTextEl = doc.createElement("span");
      this.statusTextEl.textContent = "Gemini SimulSub";
      statusWrap.append(this.dotEl, this.statusTextEl);

      const actions = doc.createElement("div");
      actions.className = "gs-actions";

      this.bilingualBtn = doc.createElement("button");
      this.bilingualBtn.type = "button";
      this.bilingualBtn.className = "gs-btn";
      this.bilingualBtn.textContent = "雙語";
      this.bilingualBtn.addEventListener("pointerdown", stopDrag);
      this.bilingualBtn.addEventListener("click", (e) => {
        e.stopPropagation();
        callbacks.onToggleBilingual(!this.bilingual);
      });

      const pipCloseBtn = doc.createElement("button");
      pipCloseBtn.type = "button";
      pipCloseBtn.className = "gs-btn";
      pipCloseBtn.textContent = "回頁內";
      pipCloseBtn.addEventListener("pointerdown", stopDrag);
      pipCloseBtn.addEventListener("click", (e) => {
        e.stopPropagation();
        callbacks.onTogglePip?.();
      });

      const stopBtn = doc.createElement("button");
      stopBtn.type = "button";
      stopBtn.className = "gs-btn gs-btn-danger";
      stopBtn.textContent = "停止";
      stopBtn.addEventListener("pointerdown", stopDrag);
      stopBtn.addEventListener("click", (e) => {
        e.stopPropagation();
        callbacks.onStop();
      });

      actions.append(this.bilingualBtn, pipCloseBtn, stopBtn);
      bar.append(statusWrap, actions);
      card.append(bar);
      this.dragHandle = bar;
    }

    this.bodyEl = doc.createElement("div");
    this.bodyEl.className = "gs-body";
    card.append(this.bodyEl);

    this.applyAppearance();
    this.renderEmptyState();
  }

  private applyAppearance(): void {
    const clampedOpacity = Math.max(0, Math.min(1, this.opacity));
    this.root.style.setProperty("--gs-font-size", `${this.fontSizePx}px`);
    this.root.style.setProperty("--gs-opacity", clampedOpacity.toFixed(2));
    this.root.style.setProperty("--gs-border-alpha", (clampedOpacity * 0.16).toFixed(3));
    this.root.style.setProperty("--gs-shadow-alpha", (clampedOpacity * 0.42).toFixed(3));
    this.root.style.setProperty("--gs-blur", clampedOpacity >= 0.15 ? "blur(6px)" : "none");

    const isBorderless = clampedOpacity <= 0.02;
    this.root.classList.toggle("gs-borderless", isBorderless);
    if (this.isMinimal) {
      this.root.classList.toggle("gs-unlocked", !this.locked);
    }
    if (this.bilingualBtn) {
      this.bilingualBtn.textContent = this.bilingual ? "雙語" : "僅譯文";
    }
  }

  updateAppearance(opts: {
    bilingual: boolean;
    fontSizePx: number;
    overlayOpacity: number;
    overlayLocked: boolean;
  }): void {
    this.bilingual = opts.bilingual;
    this.fontSizePx = opts.fontSizePx;
    this.opacity = opts.overlayOpacity;
    this.locked = opts.overlayLocked;
    this.applyAppearance();
    if (!this.lastFrame || this.lastFrame.rows.length === 0) {
      this.renderEmptyState();
    }
  }

  updateStatus(status: RuntimeStatus): void {
    this.lastStatus = status;
    this.bilingual = status.bilingual;
    this.fontSizePx = status.fontSizePx;
    this.opacity = status.overlayOpacity;
    this.locked = status.overlayLocked;
    this.applyAppearance();

    if (this.dotEl && this.statusTextEl) {
      this.dotEl.dataset.state = status.sessionState;
      const labels: Record<RuntimeStatus["sessionState"], string> = {
        idle: "待命",
        connecting: "連線中…",
        ready: "即時字幕中",
        rotating: "無縫輪替中…",
        reconnecting: "重連中…",
        closed: "已停止",
        error: `錯誤：${status.detail}`,
      };
      this.statusTextEl.textContent = labels[status.sessionState] ?? status.sessionState;
    }

    if (!this.lastFrame || this.lastFrame.rows.length === 0) {
      this.renderEmptyState();
    }
  }

  private clearMountedRows(): void {
    this.mountedRows.clear();
    this.bodyEl.replaceChildren();
  }

  private renderEmptyState(): void {
    this.clearMountedRows();
    const doc = this.bodyEl.ownerDocument;
    const state = this.lastStatus?.sessionState;

    if (this.isMinimal && this.locked && state === "ready") {
      this.root.style.visibility = "hidden";
      return;
    }

    this.root.style.visibility = "visible";

    let text = "";
    let isErr = false;
    if (state === "error") {
      text = this.lastStatus?.detail ?? "連線錯誤";
      isErr = true;
    } else if (state === "connecting") {
      text = "正在連線 Gemini Live…";
    } else if (state === "reconnecting") {
      text = "斷線重連中…";
    } else if (!this.locked || !this.isMinimal) {
      text = "等待語音輸入中…";
    }

    if (text) {
      const el = doc.createElement("div");
      el.className = isErr ? "gs-whisper gs-whisper-err" : "gs-whisper";
      el.textContent = text;
      this.bodyEl.append(el);
    } else {
      this.root.style.visibility = "hidden";
    }
  }

  private updateRowContent(dom: MountedRowDom, row: BilingualRow, bilingual: boolean): void {
    const doc = dom.el.ownerDocument;
    dom.el.classList.toggle("gs-final", row.isFinal);

    if (bilingual && row.sourceLine) {
      dom.srcEl.style.display = "";
      if (dom.srcEl.textContent !== row.sourceLine) {
        dom.srcEl.textContent = row.sourceLine;
      }
    } else {
      dom.srcEl.style.display = "none";
      dom.srcEl.textContent = "";
    }

    if (row.targetLine) {
      dom.tgtEl.style.display = "";
      const cLen = row.targetCommittedChars;
      if (row.isFinal || cLen >= row.targetLine.length) {
        if (dom.tgtEl.childElementCount > 0 || dom.tgtEl.textContent !== row.targetLine) {
          dom.tgtEl.textContent = row.targetLine;
        }
      } else if (cLen <= 0) {
        dom.tgtEl.replaceChildren();
        const prov = doc.createElement("span");
        prov.className = "gs-provisional";
        prov.textContent = row.targetLine;
        dom.tgtEl.append(prov);
      } else {
        dom.tgtEl.replaceChildren();
        const comm = doc.createElement("span");
        comm.textContent = row.targetLine.slice(0, cLen);
        const prov = doc.createElement("span");
        prov.className = "gs-provisional";
        prov.textContent = row.targetLine.slice(cLen);
        dom.tgtEl.append(comm, prov);
      }
    } else {
      dom.tgtEl.style.display = "none";
      dom.tgtEl.textContent = "";
    }
  }

  renderFrame(frame: CaptionFrame): void {
    this.lastFrame = frame;
    this.bilingual = frame.bilingual;
    this.applyAppearance();

    const rows = frame.rows;
    if (rows.length === 0) {
      this.renderEmptyState();
      return;
    }

    this.root.style.visibility = "visible";
    const doc = this.bodyEl.ownerDocument;
    const win = doc.defaultView ?? window;

    // Remove any whisper placeholder before mounting rows
    for (const child of Array.from(this.bodyEl.children)) {
      if (child.classList.contains("gs-whisper")) {
        child.remove();
      }
    }

    // 1. FLIP FIRST: measure current vertical position of staying rows
    const nextKeySet = new Set(rows.map((r) => r.key));
    const beforeTops = new Map<string, number>();
    for (const [key, dom] of this.mountedRows.entries()) {
      if (nextKeySet.has(key)) {
        beforeTops.set(key, dom.el.getBoundingClientRect().top);
      }
    }

    // 2. Smoothly float exiting rows upward out of flow so staying rows glide seamlessly into place
    for (const [key, dom] of Array.from(this.mountedRows.entries())) {
      if (nextKeySet.has(key)) continue;
      this.mountedRows.delete(key);

      const topPx = dom.el.offsetTop;
      const leftPx = dom.el.offsetLeft;
      const widthPx = dom.el.offsetWidth;
      dom.el.style.top = `${topPx}px`;
      dom.el.style.left = `${leftPx}px`;
      dom.el.style.width = `${widthPx}px`;
      dom.el.classList.remove("gs-row-entering");
      // Force layout before applying exit transition
      void dom.el.offsetHeight;
      dom.el.classList.add("gs-row-exiting");
      win.setTimeout(() => {
        dom.el.remove();
      }, 300);
    }

    // 3. Reconcile staying & entering rows in exact order
    const newlyEntered: HTMLDivElement[] = [];
    for (const row of rows) {
      let dom = this.mountedRows.get(row.key);
      if (!dom) {
        const el = doc.createElement("div");
        el.className = "gs-row gs-row-entering";
        el.dataset.rowKey = row.key;

        const srcEl = doc.createElement("div");
        srcEl.className = "gs-source";
        const tgtEl = doc.createElement("div");
        tgtEl.className = "gs-target";

        el.append(srcEl, tgtEl);
        dom = { el, srcEl, tgtEl };
        this.mountedRows.set(row.key, dom);
        newlyEntered.push(el);
      }

      this.updateRowContent(dom, row, frame.bilingual);
      this.bodyEl.append(dom.el);
    }

    // 4. FLIP INVERT + PLAY for staying rows that rolled upward
    for (const [key, beforeTop] of beforeTops.entries()) {
      const dom = this.mountedRows.get(key);
      if (!dom) continue;
      const afterTop = dom.el.getBoundingClientRect().top;
      const deltaY = beforeTop - afterTop;
      if (Math.abs(deltaY) > 1) {
        dom.el.style.transition = "none";
        dom.el.style.transform = `translateY(${deltaY}px)`;
        void dom.el.offsetHeight;
        dom.el.style.transition = "";
        dom.el.style.transform = "";
      }
    }

    // 5. Trigger enter slide-up animation on next animation frame
    if (newlyEntered.length > 0) {
      win.requestAnimationFrame(() => {
        for (const el of newlyEntered) {
          el.classList.remove("gs-row-entering");
        }
      });
    }
  }

  getLastState(): { status: RuntimeStatus | null; frame: CaptionFrame | null } {
    return { status: this.lastStatus, frame: this.lastFrame };
  }
}
