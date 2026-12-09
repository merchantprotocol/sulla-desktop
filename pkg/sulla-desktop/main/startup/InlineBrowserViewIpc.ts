// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import Electron from 'electron';

import { agentWindowFromSender } from '@pkg/window/agentWindowTrust';
import { InlineBrowserChannels, type InlineBrowserBoundsRequest } from '@pkg/shared/inlineBrowser';
import { InlineSurfaceManager, type InlineBrowserHostLayoutSource, type InlineBrowserWindowLookup } from '@pkg/window/InlineSurfaceManager';
import type { InlineBrowserHumanInputSink, InlineBrowserViewSource } from '@pkg/main/browserTabs/InlineBrowserPorts';
import { InternalTabViewManager } from '@pkg/window/internalTabViewManager';

import type { MainProcessIpcContext, MainProcessIpcStep } from './MainProcessIpcContext';

export type InlineBrowserSenderWindow = (sender: Electron.WebContents) => Electron.BrowserWindow | null;

export interface InlineBrowserTabHostLayoutSource {
  hostViewForSender(sender: Electron.WebContents): Electron.WebContentsView | null;
  observeHostLayout(sender: Electron.WebContents, listener: (bounds: Electron.Rectangle | null, raised: boolean) => void): () => void;
  onHostDisposed(sender: Electron.WebContents, listener: () => void): (() => void) | null;
}

/** Owns renderer-to-native bounds placement for session-specific inline browser surfaces. */
export class InlineBrowserViewIpc implements MainProcessIpcStep {
  readonly name = 'inline-browser-views';

  constructor(
    private readonly source?: InlineBrowserViewSource,
    private readonly humanInput?: InlineBrowserHumanInputSink,
    private readonly senderWindow: InlineBrowserSenderWindow = sender => agentWindowFromSender(sender),
    private readonly windows: InlineBrowserWindowLookup = Electron.BrowserWindow,
    private readonly tabHosts: InlineBrowserTabHostLayoutSource = {
      hostViewForSender: sender => InternalTabViewManager.getInstance().hostViewForSender(sender),
      observeHostLayout: (sender, listener) => InternalTabViewManager.getInstance().observeHostLayout(sender, listener),
      onHostDisposed: (sender, listener) => InternalTabViewManager.getInstance().onHostDisposed(sender, listener),
    },
  ) {}

  async register(ctx: MainProcessIpcContext): Promise<void> {
    let source: InlineBrowserViewSource;
    let humanInput: InlineBrowserHumanInputSink;
    if (this.source && this.humanInput) {
      source = this.source;
      humanInput = this.humanInput;
    } else {
      const { inlineBrowserSessionService } = await import('@pkg/main/browserTabs/InlineBrowserSessionService');
      source = this.source ?? inlineBrowserSessionService;
      humanInput = this.humanInput ?? inlineBrowserSessionService;
    }
    const manager = new InlineSurfaceManager(source, humanInput, this.windows);

    ctx.tabs().registerInlineSurfaceManager(manager);

    if (!ctx.ipc.on) throw new Error('Inline browser bounds require the main-process send listener');
    ctx.ipc.on(InlineBrowserChannels.setBounds, (event: Electron.IpcMainEvent, request: InlineBrowserBoundsRequest) => {
      if (!this.isRequest(request)) return;
      const owner = this.senderWindow(event.sender);
      if (!owner || owner.isDestroyed() || source.ownerWindowId(request.sessionId) !== owner.id) return;

      const hostView = this.tabHosts.hostViewForSender(event.sender);
      const hostLayout: InlineBrowserHostLayoutSource | null = hostView ? {
        key: event.sender,
        observe: listener => this.tabHosts.observeHostLayout(event.sender, listener),
        onDisposed: listener => this.tabHosts.onHostDisposed(event.sender, listener),
      } : null;
      manager.setHostLayout(request.sessionId, hostLayout);
      ctx.tabs().setInlineSurfaceBounds(request.sessionId, request.rect, request.visible);
    });
  }

  private isRequest(value: unknown): value is InlineBrowserBoundsRequest {
    if (!value || typeof value !== 'object') return false;
    const request = value as Partial<InlineBrowserBoundsRequest>;
    const rect = request.rect;

    return typeof request.sessionId === 'string' && request.sessionId.length > 0
      && typeof request.visible === 'boolean'
      && !!rect && [rect.x, rect.y, rect.width, rect.height].every(Number.isFinite)
      && (!request.visible || (rect.width > 0 && rect.height > 0));
  }
}
