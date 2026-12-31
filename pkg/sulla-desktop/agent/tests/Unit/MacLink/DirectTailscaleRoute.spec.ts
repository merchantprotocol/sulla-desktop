// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Praxeic Inc.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

/** The direct Tailscale route (Epic A): two real routes and device-key authenticators over an in-memory socket. */
import crypto from 'node:crypto';

import { beforeEach, describe, expect, it, vi } from 'vitest';

import { DirectLinkRoute } from '@pkg/main/macLink/link/DirectLinkRoute';
import { DeviceKeyPeerAuthenticator } from '@pkg/main/macLink/pairing/DeviceKeyPeerAuthenticator';
import { RemoteAccessMacLinkEndpointHost } from '@pkg/main/macLink/link/RemoteAccessMacLinkEndpointHost';

import { ManualClock, MemoryPeerDirectory, peerRecord, settle } from './MacLinkTestKit';

const net = vi.hoisted(() => ({ dialled: [] as any[], FakeSocket: undefined as any, incoming: undefined as any, peers: [] as any[] }));

vi.mock('ws', async() => {
  const { EventEmitter } = await import('node:events');
  class WebSocket extends EventEmitter {
    static CONNECTING = 0;
    static OPEN = 1;
    static CLOSING = 2;
    static CLOSED = 3;
    readyState = 0;
    other?: WebSocket;
    /** Lets a test play a relay that rewrites frames in transit. */
    tamper: (text: string) => string = text => text;
    constructor(readonly url?: string, readonly options?: any) {
      super();
      if (url) net.dialled.push(this);
    }

    send(data: string): void {
      const text = this.tamper(data);
      setImmediate(() => this.other?.emit('message', Buffer.from(text)));
    }

    close(): void {
      if (this.readyState === 3) return;
      this.readyState = 3;
      setImmediate(() => { this.emit('close'); this.other?.close() });
    }

    terminate(): void { this.close() }
  }
  net.FakeSocket = WebSocket;
  /** The listener's upgrade step: hands over the socket the test prepared. */
  class WebSocketServer {
    clients = new Set();
    handleUpgrade(_request: unknown, _socket: unknown, _head: unknown, done: (socket: unknown) => void) { done(net.incoming) }
    close() {}
  }
  return { WebSocket, WebSocketServer };
});

const OWNER = 'owner@example.com';

function identity() {
  const keys = crypto.generateKeyPairSync('ed25519');
  return {
    publicKey: Buffer.from((keys.publicKey.export({ format: 'jwk' }) as { x: string }).x, 'base64url').toString('base64'),
    sign:      async(parts: ReadonlyArray<string | number>) =>
      crypto.sign(null, Buffer.from(['sulla-mac-link-v1', ...parts.map(String)].join('\n')), keys.privateKey).toString('base64'),
  };
}

const tailnetSocket = { destroy: () => undefined };
const tailnetDial = vi.fn(async() => tailnetSocket);
const IP = { imac: '100.64.0.1', mac: '100.64.0.2' } as const;
const at = (id: 'imac' | 'mac') => ({ addresses: [`http://${ IP[id] }:6125`] });
/** Sulla's built-in Tailscale, up. */
const builtInTailscale = {
  status:   async() => ({ mode: 'built-in', state: 'ok', selfLogin: OWNER }),
  agentFor: async() => undefined,
  dial:     tailnetDial,
  /** What this Mac's Tailscale knows about the node at an address; empty means it cannot tell. */
  peers:    async() => net.peers,
};

class Ends {
  readonly clock = new ManualClock();
  readonly keys = { imac: identity(), mac: identity() };
  readonly directories = {
    imac: new MemoryPeerDirectory([peerRecord('mac', { publicKey: this.keys.mac.publicKey, ...at('mac') })]),
    mac:  new MemoryPeerDirectory([peerRecord('imac', { publicKey: this.keys.imac.publicKey, ...at('imac') })]),
  };

  readonly connected: Record<string, boolean> = {};
  readonly frames: any[] = [];
  /** 'imac' sorts first, so it dials and 'mac' accepts. */
  readonly dialer = this.route('imac');
  readonly acceptor = this.route('mac');

  route(side: 'imac' | 'mac', tailnet: any = builtInTailscale): DirectLinkRoute {
    const directory = this.directories[side];
    const route = new DirectLinkRoute(directory, () => side, () => `journal-${ side }`,
      new DeviceKeyPeerAuthenticator(directory, { publicKey: async() => this.keys[side].publicKey, sign: this.keys[side].sign }), this.clock, undefined, { current: () => tailnet });
    route.onState(event => { this.connected[side] = event.connected });
    route.onFrame(event => this.frames.push(event));
    return route;
  }

  /** The dialer's socket arrives at the upgrade handler mounted on the Mac listener, then at the accepting route. */
  async connect(options: { login?: string; from?: string; relay?: (text: string) => string; backRelay?: (text: string) => string } = {}): Promise<void> {
    await this.dialer.open(this.directories.imac.get('mac')!);
    await this.clock.advance(10);
    const client = net.dialled.at(-1);
    const server = new net.FakeSocket();
    client.other = server;
    server.other = client;
    server.readyState = 1;
    client.tamper = options.relay ?? client.tamper;
    server.tamper = options.backRelay ?? server.tamper;
    // The embedded node forwards raw TCP to loopback, so any login header was typed by the caller.
    const headers: Record<string, string> = { host: `${ IP.mac }:6125`, ...(options.login ? { 'tailscale-user-login': options.login } : {}) };
    let upgrade: any;
    new RemoteAccessMacLinkEndpointHost({ setMacLinkUpgradeHandler: next => { upgrade = next } })
      .mount('/api/remote/v1/link', this.acceptor);
    net.incoming = server;
    const raw = { write: () => true, destroy: () => undefined };
    upgrade({ url: '/api/remote/v1/link', headers, socket: { remoteAddress: options.from ?? '127.0.0.1' } }, raw, Buffer.alloc(0));
    client.readyState = 1;
    client.emit('open');
    await settle(80);
  }
}

describe('Mac-to-Mac direct route', () => {
  let ends: Ends;
  beforeEach(() => {
    net.dialled.length = 0;
    net.peers = [];
    ends = new Ends();
  });

  // Story 4: Two paired Macs connect directly and exchange messages
  // Asked: 2026-12-30 · Source: FEATURE-mac-to-mac.md brief, AC4
  // Catches: a handshake that no longer completes, so chat always falls back to Cloud
  it('authenticates both ends and carries a frame to the other Mac', async() => {
    await ends.connect();
    expect(ends.connected).toEqual({ imac: true, mac: true });

    ends.dialer.send('mac', { kind: 'ping', id: 'p1', sentAt: 1 });
    await settle();
    expect(ends.frames).toContainEqual(expect.objectContaining({ peerId: 'imac', frame: { kind: 'ping', id: 'p1', sentAt: 1 } }));
  });

  // Story 2: A tailnet node that is tagged or belongs to another owner never gets a link session
  // Asked: 2026-12-30 · Source: FEATURE-mac-to-mac.md brief, AC12
  // Catches: the accepting Mac trusting the pinned key from a node Tailscale says is not the owner's
  it.each([
    ['a tagged node', { userLogin: '', ownerStatus: 'tagged' }],
    ['a node on another Tailscale login', { userLogin: 'stranger@example.com', ownerStatus: 'confirmed' }],
  ])('refuses %s, even when it types the owner login into the header', async(_label, node) => {
    net.peers = [{ addresses: [IP.imac], ...node }];
    await ends.connect({ from: IP.imac, login: OWNER });

    expect(ends.connected.mac).toBeUndefined();
    expect(ends.dialer.send('mac', { kind: 'ping', id: 'p1', sentAt: 1 })).toBe(false);
  });

  // Story 4: The forwarded connection has no trustworthy login, so a header can neither block nor admit anyone
  // Asked: 2026-12-30 · Source: FEATURE-mac-to-mac.md brief, AC4 and the network-agnostic route change (#4887)
  // Catches: the accepting Mac believing a Tailscale-User-Login header on the loopback forward
  it('ignores a login header arriving through the forward', async() => {
    await ends.connect({ login: 'stranger@example.com' });

    expect(ends.connected).toEqual({ imac: true, mac: true });
  });

  it('refuses a revoked Mac', async() => {
    ends.directories.mac.revokeSilently('imac');
    await ends.connect();

    expect(ends.connected.mac).toBeUndefined();
    expect(ends.dialer.send('mac', { kind: 'ping', id: 'p1', sentAt: 1 })).toBe(false);
  });

  // Story 4: The Macs still connect directly when Tailscale cannot say who is calling
  // Asked: 2026-12-30 · Source: FEATURE-mac-to-mac.md brief, AC4 and the link contract (pinned-key transcript)
  // Catches: an unavailable lookup either blocking the owner's Mac or letting a wrong key in
  it.each([
    ['accepts the pinned device key', true],
    ['refuses any other key', false],
  ])('with no identity lookup, %s', async(_label, pinned) => {
    if (!pinned) {
      ends.directories.mac = new MemoryPeerDirectory([peerRecord('imac', { publicKey: identity().publicKey, ...at('imac') })]);
      (ends as any).acceptor = ends.route('mac');
    }
    await ends.connect();

    expect(!!ends.connected.mac).toBe(pinned);
  });

  // Story 8: Paired Macs on the same network link directly, and the pinned key is what admits them
  // Asked: 2026-12-30 10:22 PM · Source: FEATURE-mac-to-mac.md Brief change (direct linking on the same network), link contract v1.3
  // Catches: a tailnet-paired Mac being refused on the home network, or the plain network admitting an unpinned key that types the owner login
  it.each([
    ['accepts the pinned device key', true],
    ['refuses any other key', false],
  ])('from a LAN address, %s', async(_label, pinned) => {
    if (!pinned) {
      ends.directories.mac = new MemoryPeerDirectory([peerRecord('imac', { publicKey: identity().publicKey, ...at('imac') })]);
      (ends as any).acceptor = ends.route('mac');
    }
    await ends.connect({ from: '192.168.1.66', login: OWNER });

    expect(!!ends.connected.mac).toBe(pinned);
  });

  // Story 2: A public source address never gets a link session, whatever header it sends
  // Asked: 2026-12-30 · Source: FEATURE-mac-to-mac.md brief, AC12
  // Catches: the listener treating a routable internet caller like a Mac on the home network
  it('refuses the pinned key arriving from a public address', async() => {
    await ends.connect({ from: '203.0.113.9', login: OWNER });

    expect(ends.connected.mac).toBeUndefined();
  });

  // Story 3: A relay that alters the handshake gets no session
  // Asked: 2026-12-30 · Source: Feature Brief (signed full transcript, relay attack refused)
  // Catches: signatures that cover only a nonce, so the other handshake fields can be rewritten
  it('refuses a handshake rewritten in transit', async() => {
    // The relay swaps the dialer's journal incarnation and hides the swap from the dialer,
    // so only the signature over the whole transcript can notice.
    await ends.connect({
      relay:     text => text.replaceAll('journal-imac', 'journal-evil'),
      backRelay: text => text.replaceAll('journal-evil', 'journal-imac'),
    });

    expect(ends.connected.mac).toBeFalsy();
    expect(ends.connected.imac).toBeFalsy();
  });

  // Story 4: The direct route goes over Sulla's built-in Tailscale, and never over the plain network when it is off
  // Asked: 2026-12-30 · Source: FEATURE-mac-to-mac.md brief change (Tailscale inside Sulla), SULLA-TAILSCALE-CONTRACT dial
  // Catches: dialling the peer outside the Tailscale dialer, or dialling at all while it is off
  it('dials plain WebSocket over the Tailscale dialer and does not dial when it is off', async() => {
    await ends.dialer.open(ends.directories.imac.get('mac')!);
    await ends.clock.advance(10);
    const socket = net.dialled.at(-1)!;
    expect(socket.url).toBe(`ws://${ IP.mac }:6125/api/remote/v1/link`);
    expect(tailnetDial).toHaveBeenCalledWith(IP.mac, 6125, expect.anything());
    expect(socket.options.agent.createConnection({})).toBe(tailnetSocket);
    ends.dialer.shutdown();

    net.dialled.length = 0;
    const off = ends.route('imac', { ...builtInTailscale, status: async() => ({ mode: 'off', state: 'off' }) });
    await off.open(ends.directories.imac.get('mac')!);
    await ends.clock.advance(10_000);
    expect(net.dialled).toEqual([]);
    off.shutdown();
  });

  // Story 4: The direct route does not depend on MagicDNS names or Tailscale HTTPS certificates
  // Asked: 2026-12-30 · Source: network-agnostic direct route change (#4887)
  // Catches: a ts.net or https address being dialled again
  it('never dials a ts.net or https address', async() => {
    await ends.dialer.open(peerRecord('mac', { addresses: ['https://mac.tail1.ts.net:8443', 'http://mac.tail1.ts.net:6125', `https://${ IP.mac }:6125`] }));
    await ends.clock.advance(10_000);

    expect(net.dialled).toEqual([]);
  });
});
