// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import type { WebContents } from 'electron';

import type { CredentialFilledDocumentGuard } from './CredentialFilledDocumentGuard';

interface GuestConsoleMessage {
  level: string;
  message: unknown;
  lineNumber: number;
  sourceId: string;
}

/** Stops filled-page text and source URLs from entering the Desktop log sink. */
export class BrowserGuestConsoleForwarder {
  constructor(
    private readonly documentGuard: CredentialFilledDocumentGuard,
    private readonly logger: Pick<Console, 'log'>,
  ) {}

  attach(webContents: Pick<WebContents, 'on'>, tabId: string): void {
    webContents.on('console-message', (event: GuestConsoleMessage) => {
      if (event.level !== 'warning' && event.level !== 'error') return;
      const level = event.level;
      if (this.documentGuard.isCredentialFillTainted()) {
        this.logger.log(`[BrowserTabView:${ tabId }] [${ level }] credential-filled-document-console-event-suppressed`);
        return;
      }
      this.logger.log(`[BrowserTabView:${ tabId }] [${ level }] ${ String(event.message).slice(0, 500) } (${ event.sourceId }:${ event.lineNumber })`);
    });
  }
}
