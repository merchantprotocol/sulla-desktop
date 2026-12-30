// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Praxeic Inc.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import type { WebContents, WebFrameMain } from 'electron';

import { INTEGRATION_PANEL_FRAME_NAME } from '../agent/extensions/IntegrationPanelFrameContract';

type FrameIdentity = Pick<WebFrameMain, 'name' | 'frameTreeNodeId'> &
  Partial<Pick<WebFrameMain, 'parent' | 'url'>> & { origin?: string };

interface FrameTrackingState {
  readonly pluginFrameIds: Set<number>;
}

export interface IntegrationPanelWindowOpenDetails {
  url?: string;
  referrer?: { url?: string };
  frame?: FrameIdentity | null;
}

/** Main-process containment for plugin `srcdoc` iframes. */
export class IntegrationPanelFrameNavigationGuard {
  private readonly frameTracking = new WeakMap<object, FrameTrackingState>();

  attach(webContents: Pick<WebContents, 'mainFrame' | 'on' | 'setWebRTCIPHandlingPolicy'>): void {
    webContents.setWebRTCIPHandlingPolicy('disable_non_proxied_udp');

    const state: FrameTrackingState = {
      pluginFrameIds: new Set<number>(),
    };
    this.frameTracking.set(webContents as object, state);

    // Capture the renderer-provided name before plugin code can mutate window.name.
    webContents.on('frame-created', (_event, details) => {
      this.pruneDestroyedFrames(webContents.mainFrame, state);
      this.isPluginFrame(details.frame, state, webContents.mainFrame);
    });

    webContents.on('will-frame-navigate', (details) => {
      this.pruneDestroyedFrames(webContents.mainFrame, state);
      if (!this.isPluginFrame(details.frame, state, webContents.mainFrame)) return;
      if (!this.isLocalDocument(details.url)) details.preventDefault();
    });

    webContents.on('will-redirect', (event, urlOrDetails: unknown, _isInPlace?: boolean, legacyIsMainFrame?: boolean, frameProcessId?: number, frameRoutingId?: number) => {
      const mainFrame = webContents.mainFrame;
      this.pruneDestroyedFrames(mainFrame, state);
      const details = typeof urlOrDetails === 'object' && urlOrDetails !== null
        ? urlOrDetails as { url?: string; isMainFrame?: boolean; frame?: WebFrameMain | null }
        : undefined;
      const frame = details?.frame ?? mainFrame?.framesInSubtree.find(candidate => candidate.processId === frameProcessId && candidate.routingId === frameRoutingId);
      const url = details?.url ?? (typeof urlOrDetails === 'string' ? urlOrDetails : '');
      if (details?.isMainFrame ?? legacyIsMainFrame ?? false) return;
      if (!frame || !state.pluginFrameIds.has(frame.frameTreeNodeId)) return;
      if (!this.isLocalDocument(url)) event.preventDefault();
    });

    webContents.on('render-process-gone', () => state.pluginFrameIds.clear());
  }

  /** A plugin frame must never hand a popup off to the host window's normal URL router. */
  shouldBlockWindowOpen(webContents: Pick<WebContents, 'mainFrame' | 'on'>, details: IntegrationPanelWindowOpenDetails): boolean {
    const state = this.frameTracking.get(webContents as object);
    if (!state) return false;
    const mainFrame = webContents.mainFrame;
    this.pruneDestroyedFrames(mainFrame, state);
    return details.frame ? this.isPluginFrame(details.frame, state, mainFrame) : false;
  }

  private isPluginFrame(frame: FrameIdentity | null | undefined, state: FrameTrackingState, mainFrame: WebFrameMain | null): boolean {
    if (!frame) return false;
    const id = frame.frameTreeNodeId;
    if (!Number.isInteger(id) || !this.isDescendantOfMainFrame(frame, mainFrame)) return false;
    if (frame.name === INTEGRATION_PANEL_FRAME_NAME) {
      state.pluginFrameIds.add(id);
      return true;
    }
    if (state.pluginFrameIds.has(id)) return true;
    if (!this.isOpaqueSrcdocDescendant(frame)) return false;
    state.pluginFrameIds.add(id);
    return true;
  }

  private isOpaqueSrcdocDescendant(frame: FrameIdentity): boolean {
    const url = frame.url ?? '';
    if (frame.origin !== 'null' || (url !== 'about:srcdoc' && url !== 'about:blank' && url !== '')) return false;
    return true;
  }

  private isDescendantOfMainFrame(frame: FrameIdentity, mainFrame: WebFrameMain | null): boolean {
    if (!mainFrame || frame.frameTreeNodeId === mainFrame.frameTreeNodeId) return false;
    let parent = frame.parent;
    while (parent) {
      if (parent.frameTreeNodeId === mainFrame.frameTreeNodeId) return true;
      parent = parent.parent;
    }
    return false;
  }

  /** FrameTreeNode ids are never reused; prune stale entries against the current main frame tree. */
  private pruneDestroyedFrames(mainFrame: WebFrameMain | null, state: FrameTrackingState): void {
    const liveFrameIds = new Set(mainFrame?.framesInSubtree.map(frame => frame.frameTreeNodeId) ?? []);
    for (const id of state.pluginFrameIds) {
      if (!liveFrameIds.has(id)) state.pluginFrameIds.delete(id);
    }
  }

  /** Plugin documents are loaded as `srcdoc`; allow only its two non-network document URLs. */
  private isLocalDocument(url: string): boolean {
    return url === 'about:srcdoc' || url === 'about:blank';
  }
}
