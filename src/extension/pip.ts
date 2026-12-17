/**
 * Document Picture-in-Picture (PiP) host sharing the exact same CaptionView component.
 */

import type { CaptionFrame } from "../core/caption-engine.ts";
import { CAPTION_VIEW_STYLES, CaptionView, type CaptionViewCallbacks } from "./caption-view.ts";
import type { RuntimeStatus } from "./protocol.ts";

interface DocumentPiPApi {
  requestWindow(options?: { width?: number; height?: number }): Promise<Window>;
  readonly window: Window | null;
}

function getDocumentPiP(): DocumentPiPApi | null {
  const api = (window as unknown as { documentPictureInPicture?: DocumentPiPApi })
    .documentPictureInPicture;
  return api && typeof api.requestWindow === "function" ? api : null;
}

export function isDocumentPiPSupported(): boolean {
  return getDocumentPiP() !== null;
}

export class DocumentPiPHost {
  private pipWindow: Window | null = null;
  private view: CaptionView | null = null;
  private onClosedCallback: (() => void) | null = null;

  isOpen(): boolean {
    return this.pipWindow !== null && !this.pipWindow.closed;
  }

  async open(
    callbacks: CaptionViewCallbacks,
    initial: { status: RuntimeStatus | null; frame: CaptionFrame | null },
    onClosed: () => void,
  ): Promise<boolean> {
    const api = getDocumentPiP();
    if (!api) return false;

    if (this.isOpen()) {
      this.pipWindow!.focus();
      return true;
    }

    const win = await api.requestWindow({ width: 640, height: 210 });
    this.pipWindow = win;
    this.onClosedCallback = onClosed;

    win.document.title = "Gemini SimulSub — Live Subtitles";
    win.document.body.style.margin = "0";
    win.document.body.style.padding = "0";
    win.document.body.style.background = "#0b0e14";
    win.document.body.style.overflow = "hidden";

    const style = win.document.createElement("style");
    style.textContent = CAPTION_VIEW_STYLES;
    win.document.head.append(style);

    this.view = new CaptionView(
      win.document,
      {
        ...callbacks,
        onTogglePip: () => this.close(),
      },
      { isPip: true, pipSupported: true },
    );
    win.document.body.append(this.view.root);

    if (initial.status) this.view.updateStatus(initial.status);
    if (initial.frame) this.view.renderFrame(initial.frame);

    win.addEventListener("pagehide", () => {
      this.cleanup();
    });

    return true;
  }

  updateStatus(status: RuntimeStatus): void {
    this.view?.updateStatus(status);
  }

  renderFrame(frame: CaptionFrame): void {
    this.view?.renderFrame(frame);
  }

  close(): void {
    const win = this.pipWindow;
    this.cleanup();
    if (win && !win.closed) {
      win.close();
    }
  }

  private cleanup(): void {
    const cb = this.onClosedCallback;
    this.pipWindow = null;
    this.view = null;
    this.onClosedCallback = null;
    cb?.();
  }
}
