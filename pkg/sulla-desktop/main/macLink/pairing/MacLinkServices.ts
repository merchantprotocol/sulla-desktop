// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Praxeic Inc.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import type { PeerAuthenticator, PeerDirectory } from '../PeerDirectory';
import type { MacPairingService } from './MacPairingService';
import type { TailnetProvider, TailnetProviderRegistry } from './TailnetProvider';

/** Main-process handoff shared by the pairing routes and the link core. */
export class MacLinkServices {
  private static currentServices: MacLinkServices | null = null;

  constructor(
    readonly directory: PeerDirectory,
    readonly authenticator: PeerAuthenticator,
    readonly pairing: MacPairingService,
    readonly tailnetProvider: TailnetProvider,
    readonly tailnetProviderRegistry?: TailnetProviderRegistry,
  ) {}

  static install(services: MacLinkServices): void { MacLinkServices.currentServices = services }
  static current(): MacLinkServices | null { return MacLinkServices.currentServices }
}
