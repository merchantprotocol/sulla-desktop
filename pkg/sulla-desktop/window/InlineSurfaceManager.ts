// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import type { BrowserWindow, Rectangle, WebContents, WebContentsView } from 'electron';

import { isRecentSyntheticInput } from '@pkg/main/browserTabs/syntheticInput';
import type { InlineBrowserHumanInputSink, InlineBrowserViewSource } from '@pkg/main/browserTabs/InlineBrowserPorts';
import type { InlineBrowserRect } from '@pkg/shared/inlineBrowser';

export interface InlineBrowserWindowLookup {
  fromId(id: number): BrowserWindow | null;
}

interface InlineSurfaceRecord {
  sessionId: string;
  view: WebContentsView;
  owner: BrowserWindow;
  rect: InlineBrowserRect;
  visible: boolean;
  attached: boolean;
  humanInputReported: boolean;
  onDestroyed: () => void;
  onWindowClosed: () => void;
  onInput: (event: Electron.Event, input: { type: string }) => void;
}

export interface InlineBrowserHostLayoutSource {
  key: object;
  observe(listener: (bounds: Rectangle | null, raised: boolean) => void): () => void;
  onDisposed?(listener: () => void): (() => void) | null;
}

export interface InlineSurfaceVisibilityController {
  sleep(sessionId: string, view: WebContentsView): void;
  wake(sessionId: string, view: WebContentsView): void;
}

interface InlineHostLayoutState {
  key: object;
  bounds: Rectangle | null | undefined;
  stopObserving: () => void;
  stopDisposed: () => void;
}

/** Places session-owned native browser views without participating in tab focus or activation. */
export class InlineSurfaceManager {
  private readonly surfaces = new Map<string, InlineSurfaceRecord>();
  private readonly hostLayouts = new Map<string, InlineHostLayoutState>();
  private visibilityController: InlineSurfaceVisibilityController | null = null;

  constructor(
    private readonly views: InlineBrowserViewSource,
    private readonly humanInput: InlineBrowserHumanInputSink,
    private readonly windows: InlineBrowserWindowLookup,
    private readonly isSyntheticInput: (webContents: WebContents) => boolean = isRecentSyntheticInput,
  ) {}

  setVisibilityController(controller: InlineSurfaceVisibilityController | null): void {
    this.visibilityController = controller;
  }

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
      if (current?.view === view && current.owner === owner) {
        current.rect = rect;
        current.visible = false;
        this.detach(current);
      }
      else {
        if (current) this.closeSession(sessionId);
        try { owner.contentView.removeChildView(view); } catch { /* already detached */ }
      }
      return true;
    }

    if (![rect.x, rect.y, rect.width, rect.height].every(Number.isFinite) || rect.width <= 0 || rect.height <= 0) return false;

    const record = this.recordFor(sessionId, view, owner);
    record.rect = rect;
    record.visible = true;
    return this.place(record);
  }

  /** Use the sender's owning tab bounds to translate and clip renderer-local card geometry. */
  setHostLayout(sessionId: string, source: InlineBrowserHostLayoutSource | null): void {
    const existing = this.hostLayouts.get(sessionId);
    if (source && existing?.key === source.key) return;
    if (existing) this.stopObservingHost(sessionId, existing);
    if (!source) {
      const record = this.surfaces.get(sessionId);
      if (record) this.place(record);
      return;
    }

    const state: InlineHostLayoutState = {
      key: source.key,
      bounds: undefined,
      stopObserving: () => undefined,
      stopDisposed: () => undefined,
    };
    this.hostLayouts.set(sessionId, state);
    state.stopObserving = source.observe((bounds, raised) => {
      if (this.hostLayouts.get(sessionId) !== state) return;
      state.bounds = bounds;
      const record = this.surfaces.get(sessionId);
      if (!record) return;
      if (bounds === null) this.detach(record);
      else if (record.visible) this.place(record, raised);
    });
    const stopDisposed = source.onDisposed?.(() => {
      if (this.hostLayouts.get(sessionId) !== state) return;
      state.bounds = null;
      const record = this.surfaces.get(sessionId);
      if (record) this.detach(record);
    });
    if (stopDisposed) state.stopDisposed = stopDisposed;
  }

  /** Rearm human-takeover reporting after the session hands control back to its agent. */
  resetHumanInput(sessionId: string): void {
    const record = this.surfaces.get(sessionId);

    if (record) record.humanInputReported = false;
  }

  /** Remove every attachment and event listener when a browser session closes. */
  closeSession(sessionId: string): void {
    const record = this.surfaces.get(sessionId);
    const hostLayout = this.hostLayouts.get(sessionId);
    if (hostLayout) this.stopObservingHost(sessionId, hostLayout);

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
    for (const sessionId of new Set([...this.surfaces.keys(), ...this.hostLayouts.keys()])) this.closeSession(sessionId);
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
      sessionId,
      view,
      owner,
      rect: { x: 0, y: 0, width: 0, height: 0 },
      visible: false,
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
    this.visibilityController?.sleep(record.sessionId, record.view);
    if (!this.visibilityController && !record.view.webContents.isDestroyed()) {
      record.view.setVisible(false);
      record.view.webContents.setBackgroundThrottling(true);
    }
  }

  private place(record: InlineSurfaceRecord, raised = false): boolean {
    if (!record.visible) {
      this.detach(record);
      return true;
    }
    const hostLayout = this.hostLayouts.get(record.sessionId);
    if (hostLayout && hostLayout.bounds === undefined) {
      this.detach(record);
      return true;
    }
    const hostBounds = hostLayout?.bounds;
    if (hostBounds === null) {
      this.detach(record);
      return true;
    }

    const x = hostBounds ? Math.max(0, record.rect.x) : record.rect.x;
    const y = hostBounds ? Math.max(0, record.rect.y) : record.rect.y;
    const width = hostBounds ? Math.min(hostBounds.width, record.rect.x + record.rect.width) - x : record.rect.width;
    const height = hostBounds ? Math.min(hostBounds.height, record.rect.y + record.rect.height) - y : record.rect.height;
    if (width < 1 || height < 1) {
      this.detach(record);
      return true;
    }

    try {
      record.view.setBounds({ x: x + (hostBounds?.x ?? 0), y: y + (hostBounds?.y ?? 0), width, height });
      this.visibilityController?.wake(record.sessionId, record.view);
      if (!this.visibilityController) {
        record.view.setVisible(true);
        record.view.webContents.setBackgroundThrottling(false);
      }
      if (!record.attached || raised) {
        record.owner.contentView.addChildView(record.view);
        record.attached = true;
      }
    } catch {
      this.closeSession(record.sessionId);
      return false;
    }
    return true;
  }

  private stopObservingHost(sessionId: string, state: InlineHostLayoutState): void {
    state.stopObserving();
    state.stopDisposed();
    if (this.hostLayouts.get(sessionId) === state) this.hostLayouts.delete(sessionId);
  }
}
