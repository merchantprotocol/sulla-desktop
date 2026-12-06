// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { CredentialFilledBrowserSurfaces } from '@pkg/main/browserTabs/CredentialFilledBrowserSurfaces';

interface DesktopIdentity {
  pid?: unknown;
  bundle_id?: unknown;
  app_name?: unknown;
  app?: unknown;
  application?: unknown;
  name?: unknown;
}

/** Privacy policy for desktop automation targets. */
export class DesktopTargetPolicy {
  private readonly blockedTargets = ['keychain access', '1password', 'bitwarden', 'localhost:4777'];

  constructor(
    private readonly surfaces: CredentialFilledBrowserSurfaces = new CredentialFilledBrowserSurfaces(),
    private readonly ownPid: number = process.pid,
  ) {}

  isOwnApp(value: unknown): boolean {
    if (typeof value !== 'string') return false;
    // The helper ignores bidirectional controls when resolving an app name.
    const id = value.replace(/\p{Bidi_Control}/gu, '').trim().toLowerCase();
    return id === 'io.sulla.desktop' || id === 'sulla desktop' || id === 'sulla-desktop';
  }

  isOwnProcess(identity: DesktopIdentity): boolean {
    return identity.pid === this.ownPid
      || this.isOwnApp(identity.bundle_id)
      || this.isOwnApp(identity.app_name ?? identity.app ?? identity.application ?? identity.name);
  }

  beginRead(): number | null { return this.surfaces.beginRead(); }

  canPublish(revision: number | null): boolean { return this.surfaces.canPublish(revision); }

  isBlocked(value: unknown): boolean {
    const text = typeof value === 'string' ? value.toLowerCase() : '';
    return this.blockedTargets.some(blocked => text.includes(blocked));
  }
}
