// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Praxeic Inc.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import type { IncomingMessage } from 'node:http';
import type { Duplex } from 'node:stream';

import { WebSocketServer } from 'ws';

import type { RemoteAccessCoordinator } from '../../remoteWeb/RemoteAccessCoordinator';
import type { RemoteAccessMacLinkUpgradeHandler } from '../../remoteWeb/RemoteAccessServer';
import { MAC_LINK_SOCKET_PATH, type LinkUpgradeEndpoint, type MacLinkEndpointHost } from './LinkRoute';

/** Mounts only on the restricted LAN/tailnet listener managed by pairing. */
export class RemoteAccessMacLinkEndpointHost implements MacLinkEndpointHost {
  private mounted?: { endpoint: LinkUpgradeEndpoint; webSocketServer: WebSocketServer };

  constructor(private readonly coordinator: Pick<RemoteAccessCoordinator, 'setMacLinkUpgradeHandler'>) {}

  mount(path: typeof MAC_LINK_SOCKET_PATH, endpoint: LinkUpgradeEndpoint): () => void {
    if (path !== MAC_LINK_SOCKET_PATH) throw new Error('Unsupported MacLink endpoint path');
    this.unmount();

    const webSocketServer = new WebSocketServer({ noServer: true, maxPayload: 600 * 1024 });
    const upgrade: RemoteAccessMacLinkUpgradeHandler = (request, socket, head) => {
      if (!this.acceptUpgrade(request, socket, path)) return;
      webSocketServer.handleUpgrade(request, socket, head, webSocket => endpoint.handleConnection(request, webSocket));
    };
    this.mounted = { endpoint, webSocketServer };
    this.coordinator.setMacLinkUpgradeHandler(upgrade);
    return () => {
      if (this.mounted?.endpoint === endpoint) this.unmount();
    };
  }

  private acceptUpgrade(request: IncomingMessage, socket: Duplex, path: string): boolean {
    const requestPath = (request.url ?? '').split('?')[0];
    const hasBrowserOrigin = Object.prototype.hasOwnProperty.call(request.headers, 'origin');
    const hasCookie = Object.prototype.hasOwnProperty.call(request.headers, 'cookie');
    if (requestPath === path && !hasBrowserOrigin && !hasCookie) {
      if (!this.isLoopbackAddress(request.socket.remoteAddress ?? '')) delete request.headers['tailscale-user-login'];
      return true;
    }
    socket.write('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n');
    socket.destroy();
    return false;
  }

  private unmount(): void {
    const mounted = this.mounted;
    if (!mounted) return;
    this.mounted = undefined;
    this.coordinator.setMacLinkUpgradeHandler(null);
    for (const client of mounted.webSocketServer.clients) client.terminate();
    mounted.webSocketServer.close(() => undefined);
  }

  private isLoopbackAddress(address: string): boolean {
    const normalized = address.trim().toLowerCase().replace(/^::ffff:/, '');
    return normalized === '::1' || normalized === '127.0.0.1' || normalized.startsWith('127.');
  }
}
