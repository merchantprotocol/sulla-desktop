// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Praxeic Inc.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import type { Session, WebContents } from 'electron';

import { INTEGRATION_PANEL_GUEST_PARTITION } from '../shared/integrationPanelGuest';

interface WebviewAttachDetails {
  partition?: string;
  src?:       string;
}

interface GuestFrameNavigationDetails {
  isMainFrame?: boolean;
  url?:         string;
  preventDefault(): void;
}

/** Main-process containment for plugin integration-panel webview guests. */
export class IntegrationPanelFrameNavigationGuard {
  private readonly attachedGuests = new WeakSet<object>();

  constructor(private readonly panelSession: Session) {}

  /** Observe the embedder only to install policy on matching guests; never changes its WebRTC policy. */
  attach(embedder: Pick<WebContents, 'on'>): void {
    const pendingSources: string[] = [];
    embedder.on('will-attach-webview', (_event, preferences, rawDetails) => {
      const details = rawDetails as WebviewAttachDetails;
      const partition = details.partition || preferences.partition;
      if (partition === INTEGRATION_PANEL_GUEST_PARTITION) pendingSources.push(details.src ?? '');
    });
    embedder.on('did-attach-webview', (_event, guest) => {
      if (guest.session !== this.panelSession) return;
      const initialSource = pendingSources.shift() || guest.getURL();
      this.attachGuest(guest, initialSource);
    });
  }

  private attachGuest(guest: Pick<WebContents, 'on' | 'setWebRTCIPHandlingPolicy' | 'setWindowOpenHandler'>, initialSource: string): void {
    if (this.attachedGuests.has(guest as object)) return;
    this.attachedGuests.add(guest as object);
    guest.setWebRTCIPHandlingPolicy('disable_non_proxied_udp');
    let initialSourcePending = initialSource.length > 0;

    guest.setWindowOpenHandler(() => ({ action: 'deny' }));
    guest.on('will-frame-navigate', rawDetails => {
      const details = rawDetails as GuestFrameNavigationDetails;
      const url = typeof details.url === 'string' ? details.url : '';
      if (details.isMainFrame && initialSourcePending && url === initialSource) {
        initialSourcePending = false;
        return;
      }
      if (!details.isMainFrame && (url === 'about:srcdoc' || url === 'about:blank')) return;
      details.preventDefault();
    });
    guest.on('will-redirect', event => event.preventDefault());
  }
}
