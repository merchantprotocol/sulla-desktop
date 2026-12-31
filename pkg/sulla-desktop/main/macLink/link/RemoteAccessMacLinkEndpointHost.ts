// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Praxeic Inc.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import type { IncomingMessage } from 'node:http';
import type { Duplex } from 'node:stream';

import { WebSocketServer } from 'ws';

import type { RemoteAccessMacLinkUpgradeHandler } from '../../remoteWeb/RemoteAccessServer';
import { MAC_LINK_SOCKET_PATH, type LinkUpgradeEndpoint, type MacLinkEndpointHost } from './LinkRoute';

/** Where the dedicated Mac listener accepts a raw upgrade handler (the Remote Access coordinator). */
export interface MacLinkUpgradeHandlerSink {
  setMacLinkUpgradeHandler(handler: RemoteAccessMacLinkUpgradeHandler | null): void;
}

/**
 * Mounts the link's WebSocket endpoint on the dedicated LAN/tailnet Mac listener
 * (never the PWA server). Upgrades are completed here and handed to the link
 * endpoint, which runs its own paired-device-key handshake before any frame.
 */
export class RemoteAccessMacLinkEndpointHost implements MacLinkEndpointHost {
  private static readonly MAX_FRAME_BYTES = 600 * 1024;

  constructor(private readonly sink: MacLinkUpgradeHandlerSink) {}

  mount(path: typeof MAC_LINK_SOCKET_PATH, endpoint: LinkUpgradeEndpoint): () => void {
    if (path !== MAC_LINK_SOCKET_PATH) throw new Error(`Unsupported MacLink socket path ${ path }`);
    const wss = new WebSocketServer({ noServer: true, maxPayload: RemoteAccessMacLinkEndpointHost.MAX_FRAME_BYTES, perMessageDeflate: false });
    const handler: RemoteAccessMacLinkUpgradeHandler = (req: IncomingMessage, socket: Duplex, head: Buffer) => {
      wss.handleUpgrade(req, socket, head, ws => endpoint.handleConnection(req, ws));
    };
    this.sink.setMacLinkUpgradeHandler(handler);
    return () => {
      this.sink.setMacLinkUpgradeHandler(null);
      for (const client of wss.clients) client.terminate();
      wss.close();
    };
  }
}
