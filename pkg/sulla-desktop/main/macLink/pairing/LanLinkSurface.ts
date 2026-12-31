// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Praxeic Inc.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import type { RemoteAccessCoordinator } from '../../remoteWeb/RemoteAccessCoordinator';

/** Surface that a trusted-network gate can open or close without touching loopback. */
export interface ILanLinkSurface {
  start(): Promise<void>;
  stop(): Promise<void>;
}

/** Dedicated listener adapter: stop() closes every LAN binding but keeps 127.0.0.1 alive. */
export class MacPairingLanLinkSurface implements ILanLinkSurface {
  constructor(private readonly coordinator: Pick<RemoteAccessCoordinator, 'startMacPairingLanInterfaces' | 'stopMacPairingLanInterfaces'>) {}

  start(): Promise<void> { return this.coordinator.startMacPairingLanInterfaces() }
  stop(): Promise<void> { return this.coordinator.stopMacPairingLanInterfaces() }
}
