/**
 * Which listener serves the Mac-to-Mac link. The app's own Remote Access server on a loopback port with faked
 * chat and tabs; a socket is needed because the claim is about what that listener does with an upgrade.
 */
import http from 'node:http';

import { afterEach, describe, expect, it, vi } from 'vitest';

import { MAC_LINK_SOCKET_PATH } from '@pkg/main/macLink/link/LinkRoute';
import { RemoteAccessServer } from '@pkg/main/remoteWeb/RemoteAccessServer';

/** Resolves with the HTTP status that answered a WebSocket upgrade, or 'no-answer'. */
function upgradeStatus(port: number, path: string): Promise<number | 'no-answer'> {
  return new Promise(resolve => {
    const request = http.request({ host: '127.0.0.1', port, path, headers: { Connection: 'Upgrade', Upgrade: 'websocket' } });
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

  // Story 2: Only the dedicated Mac listener can open a link; the phone web app's listener never does
  // Asked: 2026-12-30 · Source: FEATURE-mac-to-mac.md brief, AC12 and the link contract (never on the PWA server)
  // Catches: the link reachable through the web app's address, past the Mac listener's checks
  it('never hands a link upgrade from the web app listener to the link', async() => {
    const handler = vi.fn((_request: unknown, socket: { destroy(): void }) => socket.destroy());
    server = new RemoteAccessServer({
      auth:      {} as any,
      tabs:      { onChange: () => () => undefined } as any,
      chat:      { ensureStarted: () => undefined, onEvent: () => () => undefined } as any,
      staticDir: __dirname,
    } as any);
    server.setMacLinkUpgradeHandler(handler as any);
    const port = await server.start(0);

    const status = await upgradeStatus(port, MAC_LINK_SOCKET_PATH);

    expect(handler).not.toHaveBeenCalled();
    expect(status).not.toBe(101);
  });
});
