// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Praxeic Inc.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

/**
 * Which listener serves the Mac-to-Mac link. The app's own Remote Access server on a loopback port with faked
 * chat and tabs; a socket is needed because the claim is about what that listener does with an upgrade.
 */
import http from 'node:http';

import { afterEach, describe, expect, it, vi } from 'vitest';

import { MAC_LINK_SOCKET_PATH } from '@pkg/main/macLink/link/LinkRoute';
import { RemoteAccessServer } from '@pkg/main/remoteWeb/RemoteAccessServer';

/** Resolves with the HTTP status that answered a WebSocket upgrade, or 'no-answer'. */
function upgradeStatus(port: number, path: string, host?: string): Promise<number | 'no-answer'> {
  return new Promise(resolve => {
    const request = http.request({ host: '127.0.0.1', port, path, headers: { Connection: 'Upgrade', Upgrade: 'websocket', ...(host ? { Host: host } : {}) } });
    const done = (status: number | 'no-answer') => { request.destroy(); resolve(status) };
    request.once('response', response => done(response.statusCode!));
    request.once('upgrade', response => done(response.statusCode!));
    request.once('error', () => done('no-answer'));
    request.setTimeout(500, () => done('no-answer'));
    request.end();
  });
}

describe('Mac-to-Mac link listeners', () => {
  let server: RemoteAccessServer | undefined;
  afterEach(() => server?.stop());

  function createServer(): RemoteAccessServer {
    return new RemoteAccessServer({
      auth:      {} as any,
      tabs:      { onChange: () => () => undefined } as any,
      chat:      { ensureStarted: () => undefined, onEvent: () => () => undefined } as any,
      staticDir: __dirname,
    } as any);
  }

  // Story 4: The other Mac reaches the link on the dedicated Mac listener
  // Asked: 2026-12-30 · Source: FEATURE-mac-to-mac.md brief, AC4 and the link contract
  // Catches: the dedicated listener answering 404, so inbound direct links never open
  it('hands a link upgrade on the dedicated Mac listener to the link', async() => {
    const handler = vi.fn((_request: unknown, socket: { end(text: string): void }) => socket.end('HTTP/1.1 418 Handled\r\nConnection: close\r\n\r\n'));
    server = createServer();
    // No LAN interfaces: only the loopback address that the Tailscale forward targets.
    (server as any).selectLanHosts = () => [];
    server.setMacLinkUpgradeHandler(handler as any);
    // The listener checks the Host port against the port it was asked for, so ask for a real one.
    const free = await new Promise<number>(resolve => {
      const probe = http.createServer().listen(0, '127.0.0.1', () => {
        const { port } = probe.address() as { port: number };
        probe.close(() => resolve(port));
      });
    });
    const port = await server.startMacPairingListener(free);

    // A forwarded connection keeps the tailnet address the other Mac dialled as its Host.
    const status = await upgradeStatus(port, MAC_LINK_SOCKET_PATH, `100.64.0.2:${ port }`);
    const advertised = server.getMacPairingAddresses();
    await server.stopMacPairingListener();

    expect(status).toBe(418);
    expect(handler).toHaveBeenCalledTimes(1);
    // Loopback is never told to the other Mac as a way in.
    expect(advertised).toEqual([]);
  });

  // Story 2: Only the dedicated Mac listener can open a link; the phone web app's listener never does
  // Asked: 2026-12-30 · Source: FEATURE-mac-to-mac.md brief, AC12 and the link contract (never on the PWA server)
  // Catches: the link reachable through the web app's address, past the Mac listener's checks
  it('never hands a link upgrade from the web app listener to the link', async() => {
    const handler = vi.fn((_request: unknown, socket: { destroy(): void }) => socket.destroy());
    server = createServer();
    server.setMacLinkUpgradeHandler(handler as any);
    const port = await server.start(0);

    const status = await upgradeStatus(port, MAC_LINK_SOCKET_PATH);

    expect(handler).not.toHaveBeenCalled();
    expect(status).toBe(404);
  });
});
