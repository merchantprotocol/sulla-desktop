// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import type Electron from 'electron';

/** The slice of a WebContentsView the repainter drives. */
export interface RepaintableChatView {
  setBounds(bounds: Electron.Rectangle): void;
  readonly webContents: {
    invalidate(): void;
    send(channel: string, ...args: unknown[]): void;
    isDestroyed(): boolean;
  };
}

export interface ChatViewRepaintRequest {
  readonly view: RepaintableChatView;
  /** The tab's live window-relative bounds, read again when the deferred step runs. */
  bounds(): Electron.Rectangle;
  /** True while the tab is still attached and visible with this same view. */
  isShown(): boolean;
}

export type NextTickScheduler = (callback: () => void) => void;

/**
 * Makes macOS composite a fresh frame for a chat view.
 *
 * A view that finished loading while detached can be attached with unchanged bounds, and an
 * invalidate() in the same task as addChildView can be a no-op before the surface is embedded.
 * attachedAfterLoad() forces a real resize and defers the repaint to the next tick.
 */
export class ChatViewRepainter {
  static readonly VISIBILITY_CHANNEL = 'internal-tab-view:visibility';

  constructor(private readonly nextTick: NextTickScheduler = callback => { setImmediate(callback); }) {}

  /** The view was already loaded when it was attached: nudge bounds now, restore and repaint next tick. */
  attachedAfterLoad(request: ChatViewRepaintRequest): void {
    request.view.setBounds(this.nudged(request.bounds()));
    this.nextTick(() => {
      if (request.view.webContents.isDestroyed()) return;
      // Always restore the true bounds so a nudged view never keeps the off-by-one width.
      request.view.setBounds(request.bounds());
      if (!request.isShown()) return;
      this.paint(request.view);
    });
  }

  /** The view finished loading while already attached: its surface is embedded, so repaint now. */
  loadedWhileAttached(view: RepaintableChatView): void {
    if (view.webContents.isDestroyed()) return;
    this.paint(view);
  }

  private paint(view: RepaintableChatView): void {
    view.webContents.invalidate();
    view.webContents.send(ChatViewRepainter.VISIBILITY_CHANNEL, true);
  }

  private nudged(bounds: Electron.Rectangle): Electron.Rectangle {
    return { ...bounds, width: bounds.width > 1 ? bounds.width - 1 : bounds.width + 1 };
  }
}
