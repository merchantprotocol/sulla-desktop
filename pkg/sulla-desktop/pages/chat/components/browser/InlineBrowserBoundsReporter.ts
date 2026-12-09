// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import type { InlineBrowserBoundsRequest, InlineBrowserRect } from '@pkg/shared/inlineBrowser';

export interface InlineBrowserBoundsBox {
  left: number;
  top: number;
  right: number;
  bottom: number;
  width: number;
  height: number;
}

export interface InlineBrowserBoundsState {
  host: InlineBrowserBoundsBox;
  clip: InlineBrowserBoundsBox;
  viewportWidth: number;
  viewportHeight: number;
  intersectionVisible: boolean;
  documentVisible: boolean;
  routeVisible: boolean;
  tabActive: boolean;
}

export type InlineBrowserBoundsSend = (request: InlineBrowserBoundsRequest) => void;

/** Turns a DOM host's logical-pixel geometry into native view bounds and hides clipped surfaces. */
export class InlineBrowserBoundsReporter {
  private lastRequest: InlineBrowserBoundsRequest | null = null;

  constructor(private readonly sessionId: string, private readonly send: InlineBrowserBoundsSend) {}

  report(state: InlineBrowserBoundsState): void {
    const rect: InlineBrowserRect = {
      x:      Math.round(state.host.left),
      y:      Math.round(state.host.top),
      width:  Math.round(state.host.width),
      height: Math.round(state.host.height),
    };
    const visible = this.isVisible(state);
    const request = { sessionId: this.sessionId, rect, visible };

    if (this.sameAsLast(request)) return;
    this.lastRequest = request;
    this.send(request);
  }

  /** Send an explicit hidden state on teardown, even when the final observation was unchanged. */
  hide(): void {
    const rect = this.lastRequest?.rect ?? { x: 0, y: 0, width: 0, height: 0 };
    const request = { sessionId: this.sessionId, rect, visible: false };

    this.lastRequest = request;
    this.send(request);
  }

  private isVisible(state: InlineBrowserBoundsState): boolean {
    const { host, clip } = state;

    if (!state.documentVisible || !state.routeVisible || !state.tabActive || !state.intersectionVisible) return false;
    if (host.width <= 0 || host.height <= 0 || state.viewportWidth <= 0 || state.viewportHeight <= 0) return false;

    // A native view is not clipped by DOM overflow. Only attach it when its whole surface fits inside
    // both the transcript's clipping box and the visible viewport; CSS pixels here are Electron DIP,
    // so the BrowserTab path's logical-pixel coordinates are forwarded without DPR/zoom scaling.
    return host.left >= clip.left && host.top >= clip.top && host.right <= clip.right && host.bottom <= clip.bottom
      && host.left >= 0 && host.top >= 0 && host.right <= state.viewportWidth && host.bottom <= state.viewportHeight;
  }

  private sameAsLast(request: InlineBrowserBoundsRequest): boolean {
    const last = this.lastRequest;

    return !!last && last.visible === request.visible && last.sessionId === request.sessionId
      && last.rect.x === request.rect.x && last.rect.y === request.rect.y
      && last.rect.width === request.rect.width && last.rect.height === request.rect.height;
  }
}
