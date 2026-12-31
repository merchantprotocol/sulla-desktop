// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Praxeic Inc.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { app, powerMonitor } from 'electron';

import { desktopDeviceIdentity } from '../../cloud/device/DesktopDeviceIdentity';
import { getDevicePublicKey, signDeviceMessageExact } from '../../cloud/deviceKey';
import { PrivateFile } from '../../cloud/device/PrivateFile';
import { MAC_LINK_SIGNATURE_PURPOSE } from '../MacLinkContract';
import { DEFAULT_MAC_LINK_LOCAL_PORT } from '../../remoteWeb/RemoteAccessAuth';
import { remoteAccessProvider } from '../../remoteWeb/RemoteAccessServiceProvider';
import { SullaTailscale } from '../../tailscale/SullaTailscale';
import { FilePeerDirectory } from './FilePeerDirectory';
import { PendingPeerRequests } from './PendingPeerRequests';
import { MacAccessProtocol } from './MacAccessProtocol';
import { MacAccessService } from './MacAccessService';
import { NullAccountDeviceApprovals } from './AccountDeviceApprovals';
import { DeviceKeyPeerAuthenticator } from './DeviceKeyPeerAuthenticator';
import { MacLinkServices } from './MacLinkServices';
import { MacPairingIpcController } from './MacPairingIpcController';
import { MacPairingService } from './MacPairingService';
import { MacPairingHttpClient } from './MacPairingHttpClient';
import { TailnetMacDiscovery } from './TailnetMacDiscovery';
import { RegisteredTailnetProvider, SullaTailscaleProvider, TailnetProviderRegistry } from './TailnetProvider';
import { RemoteAccessMacLinkEndpointHost } from '../link/RemoteAccessMacLinkEndpointHost';
import { networkTrustProvider } from '../network/NetworkTrustServiceProvider';
import type { ILanLinkSurface } from '../network/NetworkTrustGate';
import { LanBonjourAdvertiser, type LanBonjourPowerMonitor } from './LanBonjourAdvertiser';
import { LanBonjourPeerProvider } from './LanBonjourPeerProvider';
import { SystemLanBonjourRuntime } from './LanBonjourRuntime';

interface LanLinkSurfaceRegistrar {
  registerLanLinkSurface(surface: ILanLinkSurface): () => void;
}

/** Composition root for durable peer trust, pairing routes and renderer IPC. */
export class MacPairingServiceProvider {
  private initialized = false;

  constructor(private readonly networkTrust: LanLinkSurfaceRegistrar) {}

  register(): void {
    if (this.initialized) return;
    this.initialized = true;

    const directory = new FilePeerDirectory(new PrivateFile(() => app.getPath('userData'), 'mac-link-peers.json'));
    const signer = {
      publicKey: () => getDevicePublicKey(),
      sign: (parts: ReadonlyArray<string | number>) => signDeviceMessageExact(MAC_LINK_SIGNATURE_PURPOSE, [...parts]),
    };
    const authenticator = new DeviceKeyPeerAuthenticator(directory, signer);
    const tailnetRegistry = new TailnetProviderRegistry();
    tailnetRegistry.register(new SullaTailscaleProvider(() => SullaTailscale.instance()));
    const tailnetProvider = new RegisteredTailnetProvider(tailnetRegistry);
    const http = new MacPairingHttpClient();
    const discovery = new TailnetMacDiscovery(
      tailnetProvider,
      directory,
      http,
      () => remoteAccessProvider.getAuth().getConfig().macLinkPort ?? DEFAULT_MAC_LINK_LOCAL_PORT,
    );
    const identity = { deviceId: async() => (await desktopDeviceIdentity().deviceId()).value };
    const lanBonjourRuntime = new SystemLanBonjourRuntime();
    const lanPowerMonitor: LanBonjourPowerMonitor = {
      on: (event, listener) => {
        if (event === 'suspend') powerMonitor.on('suspend', listener);
        else powerMonitor.on('resume', listener);
      },
      removeListener: (event, listener) => {
        if (event === 'suspend') powerMonitor.removeListener('suspend', listener);
        else powerMonitor.removeListener('resume', listener);
      },
    };
    const lanBonjourAdvertiser = new LanBonjourAdvertiser(identity, () => authenticator.publicKey(), lanBonjourRuntime, lanPowerMonitor);
    const lanBonjourPeerProvider = new LanBonjourPeerProvider(
      () => identity.deviceId(), directory, lanBonjourRuntime, process.platform, console, lanPowerMonitor,
    );
    const access = new MacAccessService(
      directory,
      new PendingPeerRequests(new PrivateFile(() => app.getPath('userData'), 'mac-link-pending.json')),
      new MacAccessProtocol({
        publicKey: () => getDevicePublicKey(),
        signBytes: message => desktopDeviceIdentity().signBytes(message),
      }),
      identity,
      http,
      remoteAccessProvider.getAuth(),
      new NullAccountDeviceApprovals(),
    );
    const pairing = new MacPairingService(
      directory,
      authenticator,
      discovery,
      tailnetProvider,
      http,
      remoteAccessProvider.getCoordinator(),
      remoteAccessProvider.getAuth(),
      identity,
      undefined,
      process.platform,
      undefined,
      lanBonjourAdvertiser,
      lanBonjourPeerProvider,
    );
    pairing.setPendingAccessRequestsProvider(() => access.hasPendingStatusRequests());

    const endpointHost = new RemoteAccessMacLinkEndpointHost(remoteAccessProvider.getCoordinator());
    this.networkTrust.registerLanLinkSurface(pairing);
    MacLinkServices.install(new MacLinkServices(
      directory,
      authenticator,
      pairing,
      tailnetProvider,
      tailnetRegistry,
      endpointHost,
      access,
      lanBonjourAdvertiser,
      lanBonjourPeerProvider,
    ));
    SullaTailscale.instance().on((event) => {
      tailnetRegistry.notifyChanged();
      if (event.type === 'status-changed') {
        void pairing.refreshTailnetState().catch(error => console.warn('[MacPairingService] Could not reconcile the tailnet listener.', error));
      }
    });
    SullaTailscale.instance().onBeforeDaemonStop(() => pairing.stopTailnetForwarding());
    void pairing.initialize().catch(error => console.error('[MacPairingService] Could not restore the restricted LAN listener.', error));
    void access.initialize().catch(error => console.error('[MacAccessService] Could not initialize access state.', error));
    new MacPairingIpcController(directory, pairing, access).register();
  }
}

export const macPairingProvider = new MacPairingServiceProvider(networkTrustProvider);
