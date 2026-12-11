// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import { BrowserWindow } from 'electron';

/** The part of a renderer's WebContents a broadcast needs. */
export interface BroadcastTarget {
  send(channel: string, ...args: unknown[]): void;
  isDestroyed?(): boolean;
}

/** Where Sulla's own renderers live: shell windows and isolated internal tab hosts. */
export interface InternalRendererSource {
  shellWindows(): readonly { isDestroyed(): boolean; webContents: BroadcastTarget }[];
  tabHosts(): readonly { contents: BroadcastTarget }[];
}

/**
 * Electron-backed source. Tab hosts come only from InternalTabViewManager's
 * registered chat tab renderers (Sulla's own pages), never from external-site
 * webviews.
 */
export class ElectronInternalRendererSource implements InternalRendererSource {
  private warned = false;

  shellWindows(): readonly { isDestroyed(): boolean; webContents: BroadcastTarget }[] {
    return BrowserWindow.getAllWindows();
  }

  tabHosts(): readonly { contents: BroadcastTarget }[] {
    try {
      // Lazy: the tab manager pulls in window code main-process services must not load eagerly.
      const { InternalTabViewManager } = require('@pkg/window/internalTabViewManager');

      return InternalTabViewManager.getInstance().chatTabHosts();
    } catch (err) {
      if (!this.warned) console.warn('[InternalRendererBroadcaster] Internal tab hosts unavailable:', err);
      this.warned = true;

      return [];
    }
  }
}

/**
 * Sends one main-process event to every Sulla renderer. In process-per-tab mode
 * chat tabs run in their own WebContentsView and are not BrowserWindows, so a
 * window-only broadcast never reaches them.
 */
export class InternalRendererBroadcaster {
  constructor(private readonly source: InternalRendererSource = new ElectronInternalRendererSource()) {}

  /** Returns how many renderers were sent the event. */
  send(channel: string, ...args: unknown[]): number {
    const targets = new Set<BroadcastTarget>();
    for (const window of this.source.shellWindows()) if (!window.isDestroyed()) targets.add(window.webContents);
    for (const host of this.source.tabHosts()) targets.add(host.contents);
    let sent = 0;
    for (const target of targets) {
      if (target.isDestroyed?.()) continue;
      try {
        target.send(channel, ...args);
        sent++;
      } catch (err) {
        console.warn(`[InternalRendererBroadcaster] Failed to send ${ channel }:`, err);
      }
    }

    return sent;
  }
}
