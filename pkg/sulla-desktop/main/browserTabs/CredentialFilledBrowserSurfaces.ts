// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import { webContents, type WebContents } from 'electron';

import { CredentialFilledDocumentGuard } from './CredentialFilledDocumentGuard';

/** Read live guest surfaces, including native popups that aren't in the tab registry. */
export class CredentialFilledBrowserSurfaces {
  constructor(
    private readonly contents: () => WebContents[] = () => webContents.getAllWebContents(),
    private readonly resolveContents: (id: number) => WebContents | undefined = id => webContents.fromId(id),
  ) {}

  isTainted(contents: WebContents): boolean {
    return !contents.isDestroyed?.() && CredentialFilledDocumentGuard.isTainted(contents);
  }

  hasLiveTaint(): boolean {
    return this.contents().some(wc => this.isTainted(wc));
  }

  beginRead(): number | null {
    return this.hasLiveTaint() ? null : CredentialFilledDocumentGuard.getFillRevision();
  }

  canPublish(revision: number | null): boolean {
    return revision !== null && revision === CredentialFilledDocumentGuard.getFillRevision() && !this.hasLiveTaint();
  }

  requestPrivacy(details: { webContentsId?: number; url?: string }): 'ordinary' | 'credential_filled' | 'unattributed' {
    const id = details.webContentsId;
    const source = typeof id === 'number' && id > 0 ? this.resolveContents(id) : undefined;
    if (source && !source.isDestroyed()) {
      if (!CredentialFilledDocumentGuard.isTainted(source)) return 'ordinary';
      if (details.url) CredentialFilledDocumentGuard.noteProtectedCookieOrigin(details.url);
      return 'credential_filled';
    }

    // A request can lose attribution when its sensitive tab is closed.
    return CredentialFilledDocumentGuard.getFillRevision() > 0 ? 'unattributed' : 'ordinary';
  }
}
