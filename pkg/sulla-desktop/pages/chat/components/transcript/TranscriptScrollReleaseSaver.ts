// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

export interface ScrollReleaseWindow {
  addEventListener(type: 'pagehide' | 'beforeunload', listener: () => void): void;
  removeEventListener(type: 'pagehide' | 'beforeunload', listener: () => void): void;
}

export interface ScrollReleaseDocument {
  readonly visibilityState: string;
  addEventListener(type: 'visibilitychange', listener: () => void): void;
  removeEventListener(type: 'visibilitychange', listener: () => void): void;
}

export interface ScrollReleaseIpc {
  on(channel: string, listener: (...args: any[]) => void): unknown;
  removeListener(channel: string, listener: (...args: any[]) => void): unknown;
}

/**
 * Saves the transcript scroll anchor before a hidden chat tab is released.
 * S3 release closes the tab's webContents, which fires pagehide/beforeunload
 * but never unmounts Vue, so onBeforeUnmount alone loses the anchor. Hiding
 * (document hidden or the tab host reporting visibility false) is the last
 * moment the layout is known to be live before a release can follow.
 */
export class TranscriptScrollReleaseSaver {
  static readonly VISIBILITY_CHANNEL = 'internal-tab-view:visibility';

  private attached = false;
  private readonly onRelease = (): void => this.save();
  private readonly onDocumentVisibility = (): void => {
    if (this.doc?.visibilityState === 'hidden') this.save();
  };

  private readonly onTabVisibility = (_event: unknown, visible: unknown): void => {
    if (visible === false) this.save();
  };

  constructor(
    private readonly save: () => void,
    private readonly win?: ScrollReleaseWindow,
    private readonly doc?: ScrollReleaseDocument,
    private readonly ipc?: ScrollReleaseIpc,
  ) {}

  attach(): void {
    if (this.attached) return;
    this.attached = true;
    this.win?.addEventListener('pagehide', this.onRelease);
    this.win?.addEventListener('beforeunload', this.onRelease);
    this.doc?.addEventListener('visibilitychange', this.onDocumentVisibility);
    try { this.ipc?.on(TranscriptScrollReleaseSaver.VISIBILITY_CHANNEL, this.onTabVisibility); } catch { /* IPC unavailable outside Electron */ }
  }

  detach(): void {
    if (!this.attached) return;
    this.attached = false;
    this.win?.removeEventListener('pagehide', this.onRelease);
    this.win?.removeEventListener('beforeunload', this.onRelease);
    this.doc?.removeEventListener('visibilitychange', this.onDocumentVisibility);
    try { this.ipc?.removeListener(TranscriptScrollReleaseSaver.VISIBILITY_CHANNEL, this.onTabVisibility); } catch { /* IPC unavailable outside Electron */ }
  }
}
