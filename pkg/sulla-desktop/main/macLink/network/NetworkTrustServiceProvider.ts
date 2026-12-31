// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Praxeic Inc.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { app, powerMonitor } from 'electron';
import { join } from 'node:path';

import { ExecFileNetworkCommandRunner, NetworkIdentityProbe, SystemNetworkInterfacesSource } from './NetworkIdentityProbe';
import { NetworkChangeMonitor, SystemNetworkClock } from './NetworkChangeMonitor';
import { NetworkTrustGate, type ILanLinkSurface } from './NetworkTrustGate';
import { NetworkTrustIpcController } from './NetworkTrustIpcController';
import { NetworkTrustStore, NodeNetworkTrustFileSystem } from './NetworkTrustStore';

interface PendingSurfaceRegistration {
  surface: ILanLinkSurface;
  removed: boolean;
  unregister: (() => void) | null;
}

/** Main-process composition root for network identity, trust decisions and LAN-surface gating. */
export class NetworkTrustServiceProvider {
  private initialized = false;
  private gate: NetworkTrustGate | null = null;
  private store: NetworkTrustStore | null = null;
  private readonly pendingSurfaces: PendingSurfaceRegistration[] = [];

  register(): void {
    if (this.initialized) return;
    this.initialized = true;

    const clock = new SystemNetworkClock();
    const interfaces = new SystemNetworkInterfacesSource();
    const probe = new NetworkIdentityProbe(new ExecFileNetworkCommandRunner(), interfaces, process.platform);
    const monitor = new NetworkChangeMonitor(probe, interfaces, clock, powerMonitor);
    const store = new NetworkTrustStore(join(app.getPath('userData'), 'mac-link-network-trust.json'), new NodeNetworkTrustFileSystem());
    const gate = new NetworkTrustGate(monitor, store, clock);
    this.store = store;
    this.gate = gate;

    for (const registration of this.pendingSurfaces.splice(0)) {
      if (!registration.removed) registration.unregister = gate.registerLanLinkSurface(registration.surface);
    }
    new NetworkTrustIpcController(gate, store).register();
    app.on('before-quit', () => { void gate.stop() });
    void gate.start().catch(error => console.error('[NetworkTrustServiceProvider] Network trust startup failed; LAN remains disabled.', error));
  }

  /** Composition-root hook for Bonjour advertisement/browse and the LAN link listener; never register the Sulla-network route here. */
  registerLanLinkSurface(surface: ILanLinkSurface): () => void {
    if (this.gate) return this.gate.registerLanLinkSurface(surface);
    const registration: PendingSurfaceRegistration = { surface, removed: false, unregister: null };
    this.pendingSurfaces.push(registration);
    return () => {
      if (registration.removed) return;
      registration.removed = true;
      registration.unregister?.();
      const index = this.pendingSurfaces.indexOf(registration);
      if (index >= 0) this.pendingSurfaces.splice(index, 1);
    };
  }

  getGate(): NetworkTrustGate | null {
    return this.gate;
  }

  getStore(): NetworkTrustStore | null {
    return this.store;
  }
}

export const networkTrustProvider = new NetworkTrustServiceProvider();
