// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import type Electron from 'electron';

import type { HiddenTabReleaseClock } from '../shared/HiddenTabReleaser';

/** The slice of a WebContentsView the refresher drives. */
export interface ChatViewSurface {
  setBounds(bounds: Electron.Rectangle): void;
  readonly webContents: { isDestroyed(): boolean };
}

/**
 * Returns the bounds the view must end on, or null when the view is no longer
 * the visible, attached view for its tab and the nudge must be abandoned.
 */
export type ChatViewSurfaceBounds = () => Electron.Rectangle | null;

export interface ChatViewSurfaceRefresherOptions {
  /** Delay before each step of the nudge. */
  stepDelayMs?: number;
}

/**
 * Forces macOS to re-embed a chat WebContentsView's compositor surface.
 *
 * Electron 40 can leave an attached, visible view showing only its background
 * colour: WebContents::SetBackgroundThrottling calls WasShown() on a hidden
 * widget, bypassing the RenderWidgetHostView, so the DelegatedFrameHost keeps a
 * stale LocalSurfaceId (electron#52844, issue #42378; fixed in 42.9.2+). A hidden
 * view with throttling disabled can also lose its frame after a few minutes. The
 * renderer keeps painting into a surface nobody shows. invalidate() and
 * same-size setBounds() do not help; only a real resize allocates a new
 * LocalSurfaceId. So shrink the view by one pixel on one tick and restore the
 * live bounds on the next.
 */
export class ChatViewSurfaceRefresher {
  private readonly stepDelayMs: number;
  private readonly pending = new Map<ChatViewSurface, unknown>();

  constructor(
    private readonly clock: Pick<HiddenTabReleaseClock, 'setTimeout' | 'clearTimeout'>,
    options: ChatViewSurfaceRefresherOptions = {},
  ) {
    this.stepDelayMs = Math.max(0, options.stepDelayMs ?? 16);
  }

  /**
   * Nudge the view's size so its surface is re-embedded. A newer refresh of the
   * same view replaces an unfinished one.
   */
  refresh(view: ChatViewSurface, bounds: ChatViewSurfaceBounds): void {
    this.cancel(view);
    this.schedule(view, () => {
      const current = this.liveBounds(view, bounds);
      if (!current) return false;
      view.setBounds(this.nudged(current));
      return true;
    }, () => {
      const current = this.liveBounds(view, bounds);
      if (current) view.setBounds(current);
    });
  }

  /** Drop an unfinished nudge for this view. */
  cancel(view: ChatViewSurface): void {
    const handle = this.pending.get(view);
    if (handle === undefined) return;
    this.clock.clearTimeout(handle);
    this.pending.delete(view);
  }

  private schedule(view: ChatViewSurface, shrink: () => boolean, restore: () => void): void {
    this.pending.set(view, this.clock.setTimeout(() => {
      if (!shrink()) {
        this.pending.delete(view);
        return;
      }
      this.pending.set(view, this.clock.setTimeout(() => {
        this.pending.delete(view);
        restore();
      }, this.stepDelayMs));
    }, this.stepDelayMs));
  }

  private liveBounds(view: ChatViewSurface, bounds: ChatViewSurfaceBounds): Electron.Rectangle | null {
    if (view.webContents.isDestroyed()) return null;
    const current = bounds();
    return current && current.width > 0 && current.height > 0 ? current : null;
  }

  private nudged(bounds: Electron.Rectangle): Electron.Rectangle {
    return { ...bounds, height: bounds.height > 1 ? bounds.height - 1 : bounds.height + 1 };
  }
}
