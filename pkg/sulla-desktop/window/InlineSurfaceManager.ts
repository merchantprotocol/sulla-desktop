// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import type { BrowserWindow, WebContents, WebContentsView } from 'electron';

import { isRecentSyntheticInput } from '@pkg/main/browserTabs/syntheticInput';
import type { InlineBrowserHumanInputSink, InlineBrowserViewSource } from '@pkg/main/browserTabs/InlineBrowserPorts';
import type { InlineBrowserRect } from '@pkg/shared/inlineBrowser';

export interface InlineBrowserWindowLookup {
  fromId(id: number): BrowserWindow | null;
}

interface InlineSurfaceRecord {
  view: WebContentsView;
  owner: BrowserWindow;
  attached: boolean;
  humanInputReported: boolean;
  onDestroyed: () => void;
  onWindowClosed: () => void;
  onInput: (event: Electron.Event, input: { type: string }) => void;
}

/** Places session-owned native browser views without participating in tab focus or activation. */
export class InlineSurfaceManager {
  private readonly surfaces = new Map<string, InlineSurfaceRecord>();

  constructor(
    private readonly views: InlineBrowserViewSource,
    private readonly humanInput: InlineBrowserHumanInputSink,
    private readonly windows: InlineBrowserWindowLookup,
    private readonly isSyntheticInput: (webContents: WebContents) => boolean = isRecentSyntheticInput,
  ) {}

  /** Attach/update or detach one session's view while leaving every tab-focus state untouched. */
  setBounds(sessionId: string, rect: InlineBrowserRect, visible: boolean): boolean {
    const view = this.views.getView(sessionId);
    const ownerId = this.views.ownerWindowId(sessionId);

    if (!view || ownerId === null) {
      this.closeSession(sessionId);
      return false;
    }

    const owner = this.windows.fromId(ownerId);

    if (!owner || owner.isDestroyed() || view.webContents.isDestroyed()) {
      this.closeSession(sessionId);
      return false;
    }

    if (!visible) {
      const current = this.surfaces.get(sessionId);
      if (current?.view === view && current.owner === owner) this.detach(current);
      else {
        if (current) this.closeSession(sessionId);
        try { owner.contentView.removeChildView(view); } catch { /* already detached */ }
      }
      return true;
    }

    if (![rect.x, rect.y, rect.width, rect.height].every(Number.isFinite) || rect.width <= 0 || rect.height <= 0) return false;

    const record = this.recordFor(sessionId, view, owner);

    try {
      if (!record.attached) {
        owner.contentView.addChildView(view);
        record.attached = true;
      }
      view.setBounds({ x: rect.x, y: rect.y, width: rect.width, height: rect.height });
    } catch {
      this.closeSession(sessionId);
      return false;
    }

    return true;
  }

  /** Rearm human-takeover reporting after the session hands control back to its agent. */
  resetHumanInput(sessionId: string): void {
    const record = this.surfaces.get(sessionId);

    if (record) record.humanInputReported = false;
  }

  /** Remove every attachment and event listener when a browser session closes. */
  closeSession(sessionId: string): void {
    const record = this.surfaces.get(sessionId);

    if (!record) return;

    this.detach(record);
    record.view.webContents.removeListener('input-event', record.onInput);
    record.view.webContents.removeListener('destroyed', record.onDestroyed);
    record.owner.removeListener('closed', record.onWindowClosed);
    this.surfaces.delete(sessionId);
  }

  closeView(view: WebContentsView): void {
    for (const [sessionId, record] of this.surfaces) {
      if (record.view === view) this.closeSession(sessionId);
    }
  }

  closeAll(): void {
    for (const sessionId of [...this.surfaces.keys()]) this.closeSession(sessionId);
  }

  ownsView(view: WebContentsView): boolean {
    // Once detached, the view belongs to BrowserTabViewManager's normal
    // offscreen parking path so its renderer remains drawable like any
    // other background agent tab.
    return [...this.surfaces.values()].some(record => record.view === view && record.attached);
  }

  /** Remove all surfaces owned by a closing BrowserWindow. */
  closeWindow(ownerWindowId: number): void {
    for (const [sessionId, record] of this.surfaces) {
      if (record.owner.id === ownerWindowId) this.closeSession(sessionId);
    }
  }

  private recordFor(sessionId: string, view: WebContentsView, owner: BrowserWindow): InlineSurfaceRecord {
    const existing = this.surfaces.get(sessionId);

    if (existing?.view === view && existing.owner === owner) return existing;
    if (existing) this.closeSession(sessionId);

    const webContents = view.webContents;
    const record: InlineSurfaceRecord = {
      view,
      owner,
      attached: false,
      humanInputReported: false,
      onDestroyed: () => this.closeSession(sessionId),
      onWindowClosed: () => this.closeSession(sessionId),
      onInput: (_event, input) => this.onInput(sessionId, record, webContents, input),
    };

    this.surfaces.set(sessionId, record);
    webContents.on('input-event', record.onInput);
    webContents.once('destroyed', record.onDestroyed);
    owner.once('closed', record.onWindowClosed);

    return record;
  }

  private onInput(sessionId: string, record: InlineSurfaceRecord, webContents: WebContents, input: { type: string }): void {
    if (record.humanInputReported || this.isSyntheticInput(webContents)) return;
    if (!['mouseDown', 'rawKeyDown', 'keyDown', 'char'].includes(input.type)) return;

    record.humanInputReported = true;
    this.humanInput.onHumanInput(sessionId);
  }

  private detach(record: InlineSurfaceRecord): void {
    if (!record.attached) return;
    if (!record.owner.isDestroyed()) {
      try { record.owner.contentView.removeChildView(record.view); } catch { /* already detached */ }
    }
    record.attached = false;
  }
}
