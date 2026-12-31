// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Praxeic Inc.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

/** Inbound direct links: the link endpoint mounted on the Mac listener. The WebSocket upgrade itself is faked. */
import { describe, expect, it, vi } from 'vitest';

import { MAC_LINK_SOCKET_PATH } from '@pkg/main/macLink/link/LinkRoute';
import { RemoteAccessMacLinkEndpointHost } from '@pkg/main/macLink/link/RemoteAccessMacLinkEndpointHost';

const socket = vi.hoisted(() => ({ marker: 'upgraded-socket' }));
vi.mock('ws', () => ({
  WebSocket:       class {},
  WebSocketServer: class {
    clients = new Set();
    handleUpgrade(_req: unknown, _socket: unknown, _head: unknown, done: (ws: unknown) => void) { done(socket) }
    close() {}
  },
}));

describe('Mac-to-Mac inbound link endpoint', () => {
  // Story 4: The other Mac can connect directly to this one
  // Asked: 2026-12-30 · Source: FEATURE-mac-to-mac.md brief, AC4
  // Catches: the listener never being given the link, so inbound direct links get a 404
  it('hands an upgrade to the link while mounted and clears the handler on unmount', () => {
    let handler: any = null;
    const host = new RemoteAccessMacLinkEndpointHost({ setMacLinkUpgradeHandler: next => { handler = next } });
    const endpoint = { handleConnection: vi.fn() };

    const unmount = host.mount(MAC_LINK_SOCKET_PATH, endpoint);
    const request = { url: MAC_LINK_SOCKET_PATH, headers: { 'tailscale-user-login': 'typed@example.com' }, socket: { remoteAddress: '127.0.0.1' } };
    handler(request, {}, Buffer.alloc(0));
    expect(endpoint.handleConnection).toHaveBeenCalledWith(request, socket);

    // The raw TCP forward adds no identity, so a login header is stripped even from loopback.
    expect(request.headers).toEqual({});

    unmount();
    expect(handler).toBeNull();
  });
});
