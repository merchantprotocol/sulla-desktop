// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import type { WebContents } from 'electron';

interface GuestConsoleMessage {
  level: string;
  message: unknown;
  lineNumber: number;
  sourceId: string;
}

/** Forwards guest warnings and errors with their original page details. */
export class BrowserGuestConsoleForwarder {
  constructor(
    private readonly logger: Pick<Console, 'log'>,
  ) {}

  attach(webContents: Pick<WebContents, 'on'>, tabId: string): void {
    webContents.on('console-message', (event: GuestConsoleMessage) => {
      if (event.level !== 'warning' && event.level !== 'error') return;
      const level = event.level;
      this.logger.log(`[BrowserTabView:${ tabId }] [${ level }] ${ String(event.message).slice(0, 500) } (${ event.sourceId }:${ event.lineNumber })`);
    });
  }
}
