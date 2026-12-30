// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Praxeic Inc.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import type { WebContents, WebFrameMain } from 'electron';

import { INTEGRATION_PANEL_FRAME_NAME } from '../agent/extensions/IntegrationPanelFrameContract';

type FrameIdentity = Pick<WebFrameMain, 'name' | 'processId' | 'routingId'> &
  Partial<Pick<WebFrameMain, 'parent' | 'url'>> & { origin?: string };

interface FrameTrackingState {
  readonly pluginFrameIds: Set<string>;
  readonly trustedHostFrame: FrameIdentity;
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
      pluginFrameIds: new Set<string>(),
      trustedHostFrame: webContents.mainFrame,
    };
    this.frameTracking.set(webContents as object, state);

    // Capture the renderer-provided name before plugin code can mutate window.name.
    webContents.on('frame-created', (_event, details) => {
      this.isPluginFrame(details.frame, state);
    });

    webContents.on('will-frame-navigate', (details) => {
      if (!this.isPluginFrame(details.frame, state)) return;
      if (!this.isLocalDocument(details.url)) details.preventDefault();
    });

    webContents.on('will-redirect', (event, url, _isInPlace, isMainFrame, frameProcessId, frameRoutingId) => {
      if (isMainFrame || !state.pluginFrameIds.has(this.frameId(frameProcessId, frameRoutingId))) return;
      if (!this.isLocalDocument(url)) event.preventDefault();
    });
  }

  /** A plugin frame must never hand a popup off to the host window's normal URL router. */
  shouldBlockWindowOpen(webContents: Pick<WebContents, 'mainFrame' | 'on'>, details: IntegrationPanelWindowOpenDetails): boolean {
    const state = this.frameTracking.get(webContents as object);
    if (!state) return false;
    if (details.frame) return this.isPluginFrame(details.frame, state);

    // Electron's HandlerDetails does not identify the source frame. The plugin iframe
    // explicitly suppresses referrers, so treat an unreferenced popup as plugin-originated
    // while a tracked plugin frame is mounted. Trusted host-frame opens retain their URL.
    if (details.referrer?.url) return false;
    return webContents.mainFrame?.framesInSubtree?.some(frame =>
      state.pluginFrameIds.has(this.frameId(frame.processId, frame.routingId))) ?? false;
  }

  private isPluginFrame(frame: FrameIdentity | null | undefined, state: FrameTrackingState): boolean {
    if (!frame) return false;
    const id = this.frameId(frame.processId, frame.routingId);
    if (frame.name === INTEGRATION_PANEL_FRAME_NAME) {
      if (id) state.pluginFrameIds.add(id);
      return true;
    }
    if (id && state.pluginFrameIds.has(id)) return true;
    if (!id || !this.isOpaqueSrcdocDescendant(frame, state.trustedHostFrame)) return false;
    state.pluginFrameIds.add(id);
    return true;
  }

  private isOpaqueSrcdocDescendant(frame: FrameIdentity, trustedHostFrame: FrameIdentity): boolean {
    if (frame.url !== 'about:srcdoc' && frame.origin !== 'null') return false;
    const hostFrameId = this.frameId(trustedHostFrame.processId, trustedHostFrame.routingId);
    if (!hostFrameId) return false;
    let parent = frame.parent;
    while (parent) {
      if (this.frameId(parent.processId, parent.routingId) === hostFrameId) return true;
      parent = parent.parent;
    }
    return false;
  }

  private frameId(processId: number | undefined, routingId: number | undefined): string {
    return typeof processId === 'number' && typeof routingId === 'number' ? `${ processId }:${ routingId }` : '';
  }

  /** Plugin documents are loaded as `srcdoc`; allow only its two non-network document URLs. */
  private isLocalDocument(url: string): boolean {
    return url === 'about:srcdoc' || url === 'about:blank';
  }
}
