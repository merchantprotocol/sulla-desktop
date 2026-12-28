// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import type { DesktopTabTimerPort } from './DesktopTabRendererBridge';
import { SystemDesktopTabTimers } from './DesktopTabRendererBridge';

export interface CapturedImageLike {
  isEmpty(): boolean;
  toPNG(): Buffer;
}

export interface CapturableContents {
  isDestroyed(): boolean;
  capturePage(rect?: undefined, options?: { stayHidden?: boolean; stayAwake?: boolean }): Promise<CapturedImageLike>;
  executeJavaScript(code: string, userGesture?: boolean): Promise<unknown>;
}

export interface Rect { x: number; y: number; width: number; height: number }

export interface CapturableView {
  webContents: CapturableContents;
  getBounds(): Rect;
  setBounds(bounds: Rect): void;
  setVisible(visible: boolean): void;
  getVisible?(): boolean;
}

export interface CaptureOwnerWindow {
  isDestroyed(): boolean;
  contentView: { addChildView(view: never, index?: number): void; removeChildView(view: never): void };
}

/** A live per-tab renderer as InternalTabViewManager.captureSurface reports it. */
export interface InternalTabSurface {
  view:     CapturableView;
  owner:    CaptureOwnerWindow;
  visible:  boolean;
  attached: boolean;
  bounds:   Rect;
}

export interface InternalTabSurfacePort {
  captureSurface(tabId: string): InternalTabSurface | null;
}

export type InternalTabCaptureMethod = 'live' | 'hidden-painting' | 'parked-offscreen';

export interface InternalTabCaptureResult {
  png:    Buffer;
  method: InternalTabCaptureMethod;
}

export class InternalTabCaptureError extends Error {
  constructor(message: string, readonly timedOut = false) { super(message); }
}

const DEFAULT_SIZE = { width: 1280, height: 800 };
const PARK_MARGIN = 100;

/**
 * Captures an app tab's own renderer (one WebContentsView per tab) without
 * changing what the human sees and without switching tabs.
 *
 * 1. Shown tab: plain capturePage of its view.
 * 2. Hidden tab: capturePage with stayHidden, which makes Chromium paint the
 *    page for the capture while the document stays `hidden` (no
 *    visibilitychange in the tab).
 * 3. If that yields an empty image (a view that never had layout, or a
 *    platform that won't paint detached views), the view is parked for the
 *    one capture outside the window's bounds, at the bottom of the z-order,
 *    then removed again. It is never on screen, but the tab's renderer may
 *    see itself as visible while parked.
 */
export class InternalTabViewCapture {
  constructor(
    private readonly surfaces: InternalTabSurfacePort,
    private readonly timers: DesktopTabTimerPort = new SystemDesktopTabTimers(),
    private readonly timeoutMs = 8_000,
  ) {}

  async capture(tabId: string): Promise<InternalTabCaptureResult> {
    const surface = this.surfaces.captureSurface(tabId);
    if (!surface) throw new InternalTabCaptureError('This tab has no live renderer to capture.');
    const contents = surface.view.webContents;
    if (surface.visible && surface.attached) return { png: await this.grab(contents, {}), method: 'live' };

    const hidden = await this.grab(contents, { stayHidden: true, stayAwake: true }).catch((error: unknown) => {
      if (error instanceof InternalTabCaptureError && error.timedOut) throw error;
      return null;
    });
    if (hidden) return { png: hidden, method: 'hidden-painting' };
    return { png: await this.captureParked(tabId, surface), method: 'parked-offscreen' };
  }

  private async captureParked(tabId: string, surface: InternalTabSurface): Promise<Buffer> {
    const { view, owner } = surface;
    if (owner.isDestroyed()) throw new InternalTabCaptureError('The tab\'s window is closed.');
    const previousBounds = view.getBounds();
    const previousVisible = view.getVisible?.() ?? false;
    const width = surface.bounds.width > 0 ? surface.bounds.width : DEFAULT_SIZE.width;
    const height = surface.bounds.height > 0 ? surface.bounds.height : DEFAULT_SIZE.height;
    owner.contentView.addChildView(view as never, 0);
    view.setBounds({ x: -(width + PARK_MARGIN), y: 0, width, height });
    view.setVisible(true);
    try {
      return await this.grab(view.webContents, { stayHidden: true, stayAwake: true });
    } finally {
      this.unpark(tabId, surface, previousBounds, previousVisible);
    }
  }

  /** Put a parked view back unless the human opened that tab while it was parked. */
  private unpark(tabId: string, surface: InternalTabSurface, bounds: Rect, visible: boolean): void {
    const now = this.surfaces.captureSurface(tabId);
    if (now && now.view === surface.view && now.visible && now.attached) return;
    if (surface.owner.isDestroyed() || surface.view.webContents.isDestroyed()) return;
    try { surface.owner.contentView.removeChildView(surface.view as never); } catch { /* already detached */ }
    surface.view.setBounds(bounds);
    surface.view.setVisible(visible);
  }

  private grab(contents: CapturableContents, options: { stayHidden?: boolean; stayAwake?: boolean }): Promise<Buffer> {
    if (contents.isDestroyed()) return Promise.reject(new InternalTabCaptureError('The tab\'s renderer is gone.'));
    return new Promise<Buffer>((resolve, reject) => {
      let settled = false;
      const timer = this.timers.setTimeout(() => {
        if (settled) return;
        settled = true;
        reject(new InternalTabCaptureError(`Capture did not finish within ${ this.timeoutMs } ms (the display may be asleep or the screen locked).`, true));
      }, this.timeoutMs);
      contents.capturePage(undefined, options).then((image) => {
        if (settled) return;
        settled = true;
        this.timers.clearTimeout(timer);
        if (image.isEmpty()) reject(new InternalTabCaptureError('The capture came back empty.'));
        else resolve(image.toPNG());
      }, (error: unknown) => {
        if (settled) return;
        settled = true;
        this.timers.clearTimeout(timer);
        reject(new InternalTabCaptureError(error instanceof Error ? error.message : String(error)));
      });
    });
  }
}
