// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Praxeic Inc.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import type { WebContents, WebFrameMain } from 'electron';

import { INTEGRATION_PANEL_FRAME_NAME } from '../agent/extensions/IntegrationPanelFrameContract';

type FrameIdentity = Pick<WebFrameMain, 'name' | 'processId' | 'routingId'>;

export interface IntegrationPanelWindowOpenDetails {
  frame?: FrameIdentity | null;
}

/** Main-process containment for plugin `srcdoc` iframes. */
export class IntegrationPanelFrameNavigationGuard {
  private readonly pluginFrameIds = new WeakMap<object, Set<string>>();

  attach(webContents: Pick<WebContents, 'on'>): void {
    const knownFrameIds = new Set<string>();
    this.pluginFrameIds.set(webContents as object, knownFrameIds);

    webContents.on('will-frame-navigate', (details) => {
      if (!this.isPluginFrame(details.frame, knownFrameIds)) return;
      if (!this.isLocalDocument(details.url)) details.preventDefault();
    });

    webContents.on('will-redirect', (event, url, _isInPlace, isMainFrame, frameProcessId, frameRoutingId) => {
      if (isMainFrame || !knownFrameIds.has(this.frameId(frameProcessId, frameRoutingId))) return;
      if (!this.isLocalDocument(url)) event.preventDefault();
    });
  }

  /** A plugin frame must never hand a popup off to the host window's normal URL router. */
  shouldBlockWindowOpen(webContents: Pick<WebContents, 'on'>, details: IntegrationPanelWindowOpenDetails): boolean {
    const knownFrameIds = this.pluginFrameIds.get(webContents as object);
    return this.isPluginFrame(details.frame, knownFrameIds);
  }

  private isPluginFrame(frame: FrameIdentity | null | undefined, knownFrameIds?: Set<string>): boolean {
    if (!frame) return false;
    const id = this.frameId(frame.processId, frame.routingId);
    if (frame.name === INTEGRATION_PANEL_FRAME_NAME) {
      if (id) knownFrameIds?.add(id);
      return true;
    }
    return !!id && !!knownFrameIds?.has(id);
  }

  private frameId(processId: number | undefined, routingId: number | undefined): string {
    return typeof processId === 'number' && typeof routingId === 'number' ? `${ processId }:${ routingId }` : '';
  }

  /** Plugin documents are loaded as `srcdoc`; allow only its two non-network document URLs. */
  private isLocalDocument(url: string): boolean {
    return url === 'about:srcdoc' || url === 'about:blank';
  }
}
