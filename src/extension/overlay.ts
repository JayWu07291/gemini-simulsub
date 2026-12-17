/**
 * In-page Shadow DOM Overlay host:
 *  - Ultra-minimal zero-chrome centered subtitles (all daily controls live in Popup)
 *  - True Fullscreen Top-Layer support: uses HTML Popover API (`popover="manual"` + showPopover())
 *    AND fullscreenElement reparenting (handles container fullscreen, <video> fullscreen, and F11!)
 *  - Click-through (`pointer-events: none`) by default when locked; unlock from Popup to drag/resize
 *  - Coordinates seamlessly with DocumentPiPHost sharing the exact same CaptionView
 */

import { CAPTION_VIEW_STYLES, CaptionView } from "./caption-view.ts";
import { DocumentPiPHost, isDocumentPiPSupported } from "./pip.ts";
import type { ExtMessage, RuntimeStatus } from "./protocol.ts";

const HOST_ID = "gemini-simulsub-overlay-host";
const GUARD_KEY = "__GEMINI_SIMULSUB_OVERLAY_INITIALIZED__";

function initOverlay(): void {
  const winRecord = window as unknown as Record<string, unknown>;
  if (winRecord[GUARD_KEY]) return;
  winRecord[GUARD_KEY] = true;

  let hostEl: HTMLDivElement | null = null;
  let wrapperEl: HTMLDivElement | null = null;
  let resizeHandleEl: HTMLDivElement | null = null;
  let view: CaptionView | null = null;
  const pipHost = new DocumentPiPHost();

  let isVisible = false;
  let isLocked = true;
  let customPosition = false;
  let posX = 0;
  let posY = 0;
  let widthPx = Math.min(720, Math.max(360, window.innerWidth - 48));

  const getFullscreenElement = (): Element | null => {
    const doc = document as Document & { webkitFullscreenElement?: Element | null };
    return document.fullscreenElement ?? doc.webkitFullscreenElement ?? null;
  };

  const resetPosition = () => {
    customPosition = false;
    widthPx = Math.min(720, Math.max(360, window.innerWidth - 48));
    clampPosition();
  };

  const clampPosition = () => {
    if (!wrapperEl) return;
    const vw = window.innerWidth;
    const vh = window.innerHeight;
    const maxW = Math.max(320, vw - 24);
    widthPx = Math.min(widthPx, maxW);

    if (!customPosition) {
      // Default: perfectly centered horizontally near the bottom safe area
      posX = Math.max(12, Math.floor((vw - widthPx) / 2));
      wrapperEl.style.left = `${posX}px`;
      wrapperEl.style.top = "auto";
      wrapperEl.style.bottom = "44px";
      wrapperEl.style.width = `${widthPx}px`;
      return;
    }

    const maxX = Math.max(8, vw - widthPx - 8);
    const maxY = Math.max(8, vh - 72);
    posX = Math.min(Math.max(8, posX), maxX);
    posY = Math.min(Math.max(8, posY), maxY);
    wrapperEl.style.left = `${posX}px`;
    wrapperEl.style.top = `${posY}px`;
    wrapperEl.style.bottom = "auto";
    wrapperEl.style.width = `${widthPx}px`;
  };

  const applyLockState = () => {
    if (!wrapperEl || !resizeHandleEl) return;
    wrapperEl.style.pointerEvents = isLocked ? "none" : "auto";
    resizeHandleEl.style.display = isLocked ? "none" : "block";
  };

  /**
   * Promote host element to the top of the browser's Top Layer so subtitles render cleanly
   * ABOVE true fullscreen videos (both container fullscreen AND raw <video> fullscreen).
   */
  const promoteToTopLayer = () => {
    if (!hostEl || !isVisible || pipHost.isOpen()) return;
    const fsEl = getFullscreenElement();

    // Reparent inside fullscreen container when possible (skip void/media elements like <video>/<iframe>)
    const canContainChildren =
      fsEl !== null &&
      fsEl.tagName !== "VIDEO" &&
      fsEl.tagName !== "IFRAME" &&
      fsEl.tagName !== "IMG";
    const targetParent = canContainChildren ? fsEl : document.documentElement;

    if (hostEl.parentElement !== targetParent) {
      targetParent.appendChild(hostEl);
    }

    // Use HTML Popover API (Chrome/Edge 114+) to re-stack above fullscreenElement in the Top Layer
    const popEl = hostEl as HTMLElement & {
      showPopover?: () => void;
      hidePopover?: () => void;
    };
    if (typeof popEl.showPopover === "function") {
      try {
        if (hostEl.matches(":popover-open")) {
          popEl.hidePopover?.();
        }
      } catch {
        // ignore if not currently open
      }
      try {
        popEl.showPopover();
      } catch {
        // Fallback to fixed z-index when Popover API is unavailable
      }
    }
    clampPosition();
  };

  const callbacks = {
    onToggleBilingual: (bilingual: boolean) => {
      void chrome.runtime.sendMessage({
        type: "OVERLAY_TOGGLE_BILINGUAL",
        bilingual,
      } satisfies ExtMessage);
    },
    onAdjustFontSize: (fontSizePx: number) => {
      void chrome.runtime.sendMessage({
        type: "OVERLAY_ADJUST_FONT",
        fontSizePx,
      } satisfies ExtMessage);
    },
    onTogglePip: () => {
      void togglePiP();
    },
    onStop: () => {
      pipHost.close();
      void chrome.runtime.sendMessage({
        type: "OVERLAY_REQUEST_STOP",
      } satisfies ExtMessage);
      hideOverlay();
    },
  };

  const ensureMounted = (): CaptionView => {
    isVisible = true;
    if (hostEl && view) {
      hostEl.style.display = pipHost.isOpen() ? "none" : "block";
      promoteToTopLayer();
      return view;
    }

    const existing = document.getElementById(HOST_ID);
    existing?.remove();

    hostEl = document.createElement("div");
    hostEl.id = HOST_ID;
    hostEl.setAttribute("popover", "manual");
    // Reset default browser [popover] UA styles (margin: auto, border, background, padding)
    hostEl.style.cssText =
      "position:fixed;inset:0;width:100vw;height:100vh;margin:0;padding:0;border:none;background:transparent;overflow:visible;pointer-events:none;z-index:2147483647;";

    const shadow = hostEl.attachShadow({ mode: "open" });

    const style = document.createElement("style");
    style.textContent = `
      ${CAPTION_VIEW_STYLES}
      .gs-overlay-wrap {
        position: fixed;
        pointer-events: none;
        min-width: 300px;
        max-width: calc(100vw - 16px);
      }
      .gs-resize-handle {
        position: absolute;
        right: 0;
        bottom: 0;
        width: 16px;
        height: 16px;
        cursor: ew-resize;
        background: linear-gradient(135deg, transparent 50%, rgba(147,197,253,0.7) 50%);
        border-bottom-right-radius: 9px;
      }
    `;

    wrapperEl = document.createElement("div");
    wrapperEl.className = "gs-overlay-wrap";

    view = new CaptionView(document, callbacks, {
      isPip: false,
      minimal: true,
      pipSupported: isDocumentPiPSupported(),
    });

    resizeHandleEl = document.createElement("div");
    resizeHandleEl.className = "gs-resize-handle";
    resizeHandleEl.title = "拖曳調整字幕寬度";

    wrapperEl.append(view.root, resizeHandleEl);
    shadow.append(style, wrapperEl);

    // Dragging (active only when unlocked via Popup)
    let dragging = false;
    let dragOffsetX = 0;
    let dragOffsetY = 0;
    view.dragHandle.addEventListener("pointerdown", (e) => {
      if (isLocked || e.button !== 0) return;
      const rect = wrapperEl!.getBoundingClientRect();
      if (!customPosition) {
        posX = rect.left;
        posY = rect.top;
        customPosition = true;
      }
      dragging = true;
      dragOffsetX = e.clientX - posX;
      dragOffsetY = e.clientY - posY;
      view?.dragHandle.setPointerCapture(e.pointerId);
    });
    view.dragHandle.addEventListener("pointermove", (e) => {
      if (!dragging || isLocked) return;
      posX = e.clientX - dragOffsetX;
      posY = e.clientY - dragOffsetY;
      clampPosition();
    });
    view.dragHandle.addEventListener("pointerup", () => {
      dragging = false;
    });

    // Horizontal resizing (active only when unlocked via Popup)
    let resizing = false;
    let resizeStartX = 0;
    let resizeStartWidth = widthPx;
    resizeHandleEl.addEventListener("pointerdown", (e) => {
      if (isLocked || e.button !== 0) return;
      e.stopPropagation();
      resizing = true;
      resizeStartX = e.clientX;
      resizeStartWidth = widthPx;
      resizeHandleEl?.setPointerCapture(e.pointerId);
    });
    resizeHandleEl.addEventListener("pointermove", (e) => {
      if (!resizing || isLocked) return;
      widthPx = Math.max(300, resizeStartWidth + (e.clientX - resizeStartX));
      clampPosition();
    });
    resizeHandleEl.addEventListener("pointerup", () => {
      resizing = false;
    });

    applyLockState();
    promoteToTopLayer();
    return view;
  };

  const hideOverlay = () => {
    isVisible = false;
    pipHost.close();
    if (hostEl) {
      const popEl = hostEl as HTMLElement & { hidePopover?: () => void };
      try {
        if (hostEl.matches(":popover-open")) popEl.hidePopover?.();
      } catch {
        // ignore
      }
      hostEl.style.display = "none";
    }
  };

  const togglePiP = async () => {
    const activeView = ensureMounted();
    if (pipHost.isOpen()) {
      pipHost.close();
      if (hostEl) {
        hostEl.style.display = "block";
        promoteToTopLayer();
      }
      return;
    }

    try {
      const opened = await pipHost.open(callbacks, activeView.getLastState(), () => {
        if (hostEl && isVisible) {
          hostEl.style.display = "block";
          promoteToTopLayer();
        }
      });
      if (opened && hostEl) {
        hostEl.style.display = "none";
      }
    } catch {
      if (hostEl && isVisible) {
        hostEl.style.display = "block";
        promoteToTopLayer();
      }
    }
  };

  let lastReportedFullscreen = false;

  const handleFullscreenChange = () => {
    const isFs = getFullscreenElement() !== null;
    if (isFs !== lastReportedFullscreen) {
      lastReportedFullscreen = isFs;
      // Chromium confines requestFullscreen() to the tab viewport while tabCapture is active;
      // ask the Service Worker to elevate the browser window into true OS fullscreen (and restore on exit).
      void chrome.runtime
        .sendMessage({
          type: "OVERLAY_FULLSCREEN_CHANGE",
          isFullscreen: isFs,
        } satisfies ExtMessage)
        .catch(() => {});
    }
    // Re-stack in Top Layer on the next animation frame after the browser completes fullscreen transition
    promoteToTopLayer();
    requestAnimationFrame(() => promoteToTopLayer());
  };

  document.addEventListener("fullscreenchange", handleFullscreenChange);
  document.addEventListener("webkitfullscreenchange", handleFullscreenChange);
  window.addEventListener("resize", () => {
    clampPosition();
  });

  chrome.runtime.onMessage.addListener((message: ExtMessage) => {
    if (message.type === "OVERLAY_STATUS_UPDATE") {
      const status = message.status as RuntimeStatus;
      isLocked = status.overlayLocked;
      const activeView = ensureMounted();
      applyLockState();
      activeView.updateStatus(status);
      pipHost.updateStatus(status);
      return;
    }

    if (message.type === "OVERLAY_UPDATE_APPEARANCE") {
      isLocked = message.overlayLocked;
      const activeView = ensureMounted();
      applyLockState();
      activeView.updateAppearance(message);
      return;
    }

    if (message.type === "OVERLAY_CAPTION_FRAME") {
      const activeView = ensureMounted();
      activeView.renderFrame(message.frame);
      pipHost.renderFrame(message.frame);
      return;
    }

    if (message.type === "OVERLAY_RESET_POSITION") {
      resetPosition();
      return;
    }

    if (message.type === "OVERLAY_OPEN_PIP") {
      void togglePiP();
      return;
    }

    if (message.type === "OVERLAY_HIDE") {
      hideOverlay();
    }
  });
}

initOverlay();
