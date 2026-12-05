// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import { webContents, type WebContents } from 'electron';

import { CredentialFilledDocumentGuard } from './CredentialFilledDocumentGuard';

/** Read live guest surfaces, including native popups that aren't in the tab registry. */
export class CredentialFilledBrowserSurfaces {
  constructor(private readonly contents: () => WebContents[] = () => webContents.getAllWebContents()) {}

  hasLiveTaint(): boolean {
    return this.contents().some(wc => !wc.isDestroyed() && CredentialFilledDocumentGuard.isTainted(wc));
  }

  beginRead(): number | null {
    return this.hasLiveTaint() ? null : CredentialFilledDocumentGuard.getFillRevision();
  }

  canPublish(revision: number | null): boolean {
    return revision !== null && revision === CredentialFilledDocumentGuard.getFillRevision() && !this.hasLiveTaint();
  }
}
