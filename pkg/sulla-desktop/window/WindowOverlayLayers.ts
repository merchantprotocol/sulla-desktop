// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

/** A native view that must stay above browser page views while it is open (e.g. the vault popup). */
export interface WindowOverlayLayer {
  /** Re-add the layer's open view on top of the window's child views; no-op when it is not open there. */
  raiseIfOpen(window: Electron.BrowserWindow): void;
}

interface OverlayLog {
  warn(message: string, error?: unknown): void;
}

/**
 * Overlay views that sit above page views. Whoever promotes a page view to the
 * top of a window's z-order calls `raiseAbove` afterwards so an open overlay is
 * never buried by the page it covers.
 */
export class WindowOverlayLayers {
  private readonly layers = new Set<WindowOverlayLayer>();

  constructor(private readonly log: OverlayLog = console) {}

  add(layer: WindowOverlayLayer): () => void {
    this.layers.add(layer);
    return () => { this.layers.delete(layer) };
  }

  raiseAbove(window: Electron.BrowserWindow): void {
    if (window.isDestroyed()) return;
    for (const layer of this.layers) {
      try {
        layer.raiseIfOpen(window);
      } catch (error) {
        this.log.warn('[WindowOverlayLayers] raise failed', error);
      }
    }
  }
}
