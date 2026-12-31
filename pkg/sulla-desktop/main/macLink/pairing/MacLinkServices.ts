// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Praxeic Inc.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import type { PeerAuthenticator, PeerDirectory } from '../PeerDirectory';
import type { MacLinkEndpointHost } from '../link/LinkRoute';
import type { MacPairingService } from './MacPairingService';
import type { MacAccessService } from './MacAccessService';
import type { TailnetProvider, TailnetProviderRegistry } from './TailnetProvider';
import type { LanBonjourAdvertiser } from './LanBonjourAdvertiser';
import type { LanBonjourPeerProvider } from './LanBonjourPeerProvider';

/** Main-process handoff shared by the pairing routes and the link core. */
export class MacLinkServices {
  private static currentServices: MacLinkServices | null = null;

  constructor(
    readonly directory: PeerDirectory,
    readonly authenticator: PeerAuthenticator,
    readonly pairing: MacPairingService,
    readonly tailnetProvider: TailnetProvider,
    readonly tailnetProviderRegistry?: TailnetProviderRegistry,
    readonly macLinkEndpointHost?: MacLinkEndpointHost,
    readonly access?: MacAccessService,
    readonly lanBonjourAdvertiser?: LanBonjourAdvertiser,
    readonly lanBonjourPeerProvider?: LanBonjourPeerProvider,
  ) {}

  static install(services: MacLinkServices): void { MacLinkServices.currentServices = services }
  static current(): MacLinkServices | null { return MacLinkServices.currentServices }
}
