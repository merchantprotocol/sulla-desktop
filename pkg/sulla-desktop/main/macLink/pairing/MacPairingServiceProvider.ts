// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Praxeic Inc.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { app } from 'electron';

import { desktopDeviceIdentity } from '../../cloud/device/DesktopDeviceIdentity';
import { getDevicePublicKey, signDeviceMessageExact } from '../../cloud/deviceKey';
import { PrivateFile } from '../../cloud/device/PrivateFile';
import { MAC_LINK_SIGNATURE_PURPOSE } from '../MacLinkContract';
import { remoteAccessProvider } from '../../remoteWeb/RemoteAccessServiceProvider';
import { SullaTailscale } from '../../tailscale/SullaTailscale';
import { FilePeerDirectory } from './FilePeerDirectory';
import { PendingPeerRequests } from './PendingPeerRequests';
import { MacAccessProtocol } from './MacAccessProtocol';
import { MacAccessService } from './MacAccessService';
import { NullAccountDeviceApprovals } from './AccountDeviceApprovals';
import { MacPairingLanLinkSurface, type ILanLinkSurface } from './LanLinkSurface';
import { DeviceKeyPeerAuthenticator } from './DeviceKeyPeerAuthenticator';
import { MacLinkServices } from './MacLinkServices';
import { MacPairingIpcController } from './MacPairingIpcController';
import { MacPairingService } from './MacPairingService';
import { MacPairingHttpClient } from './MacPairingHttpClient';
import { TailnetMacDiscovery } from './TailnetMacDiscovery';
import { RegisteredTailnetProvider, SullaTailscaleProvider, TailnetProviderRegistry } from './TailnetProvider';
import { RemoteAccessMacLinkEndpointHost } from '../link/RemoteAccessMacLinkEndpointHost';

/** Composition root for durable peer trust, pairing routes and renderer IPC. */
export class MacPairingServiceProvider {
  private initialized = false;
  readonly lanLinkSurfaces: ILanLinkSurface[] = [];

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
    const discovery = new TailnetMacDiscovery(tailnetProvider, directory, http);
    const identity = { deviceId: async() => (await desktopDeviceIdentity().deviceId()).value };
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
    );
    pairing.setPendingAccessRequestsProvider(() => access.hasPendingStatusRequests());

    const endpointHost = new RemoteAccessMacLinkEndpointHost(remoteAccessProvider.getCoordinator());
    this.lanLinkSurfaces.push(new MacPairingLanLinkSurface(remoteAccessProvider.getCoordinator()));
    MacLinkServices.install(new MacLinkServices(directory, authenticator, pairing, tailnetProvider, tailnetRegistry, endpointHost, access, this.lanLinkSurfaces));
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

export const macPairingProvider = new MacPairingServiceProvider();
