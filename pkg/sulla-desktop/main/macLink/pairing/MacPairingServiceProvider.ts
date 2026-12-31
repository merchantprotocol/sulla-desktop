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
import { TailscaleServeService } from '../../remoteWeb/TailscaleServeService';
import { FilePeerDirectory } from './FilePeerDirectory';
import { DeviceKeyPeerAuthenticator } from './DeviceKeyPeerAuthenticator';
import { MacLinkServices } from './MacLinkServices';
import { MacPairingIpcController } from './MacPairingIpcController';
import { MacPairingService } from './MacPairingService';
import { MacPairingHttpClient } from './MacPairingHttpClient';
import { TailnetMacDiscovery } from './TailnetMacDiscovery';
import { SullaTailscaleProvider, SystemCliTailnetProvider, TailnetProviderFactory } from './TailnetProvider';

/** Composition root for durable peer trust, pairing routes and renderer IPC. */
export class MacPairingServiceProvider {
  private initialized = false;

  register(): void {
    if (this.initialized) return;
    this.initialized = true;

    const directory = new FilePeerDirectory(new PrivateFile(() => app.getPath('userData'), 'mac-link-peers.json'));
    const signer = {
      publicKey: () => getDevicePublicKey(),
      sign: (parts: ReadonlyArray<string | number>) => signDeviceMessageExact(MAC_LINK_SIGNATURE_PURPOSE, [...parts]),
    };
    const authenticator = new DeviceKeyPeerAuthenticator(directory, signer);
    const tailscale = new TailscaleServeService();
    const tailnetProvider = new TailnetProviderFactory(new SystemCliTailnetProvider(tailscale), () => SullaTailscaleProvider.tryCreate()).create();
    const http = new MacPairingHttpClient();
    const discovery = new TailnetMacDiscovery(tailnetProvider, directory, http);
    const identity = { deviceId: async() => (await desktopDeviceIdentity().deviceId()).value };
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

    MacLinkServices.install(new MacLinkServices(directory, authenticator, pairing, tailnetProvider));
    new MacPairingIpcController(directory, pairing).register();
  }
}

export const macPairingProvider = new MacPairingServiceProvider();
