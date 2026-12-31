/** The direct Tailscale route (Epic A): two real routes and device-key authenticators over an in-memory socket. */
import crypto from 'node:crypto';

import { beforeEach, describe, expect, it, vi } from 'vitest';

import { DirectTailscaleRoute } from '@pkg/main/macLink/link/DirectTailscaleRoute';
import { DeviceKeyPeerAuthenticator } from '@pkg/main/macLink/pairing/DeviceKeyPeerAuthenticator';

import { ManualClock, MemoryPeerDirectory, peerRecord, settle } from './MacLinkTestKit';

const net = vi.hoisted(() => ({ dialled: [] as any[], FakeSocket: undefined as any }));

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
  return { WebSocket };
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

class Ends {
  readonly clock = new ManualClock();
  readonly keys = { imac: identity(), mac: identity() };
  readonly directories = {
    imac: new MemoryPeerDirectory([peerRecord('mac', { publicKey: this.keys.mac.publicKey })]),
    mac:  new MemoryPeerDirectory([peerRecord('imac', { publicKey: this.keys.imac.publicKey })]),
  };

  readonly connected: Record<string, boolean> = {};
  readonly frames: any[] = [];
  /** 'imac' sorts first, so it dials and 'mac' accepts. */
  readonly dialer = this.route('imac');
  readonly acceptor = this.route('mac');

  route(side: 'imac' | 'mac', ...extra: any[]): DirectTailscaleRoute {
    const directory = this.directories[side];
    const signer = { publicKey: async() => this.keys[side].publicKey, sign: this.keys[side].sign };
    const Route = DirectTailscaleRoute as any;
    const route: DirectTailscaleRoute = new Route(directory, new DeviceKeyPeerAuthenticator(directory, signer), () => side, this.clock, undefined, ...extra);
    route.onState(event => { this.connected[side] = event.connected });
    route.onFrame(event => this.frames.push(event));
    return route;
  }

  async connect(options: { login?: string; from?: string; fromDialer?: (text: string) => string } = {}): Promise<void> {
    await this.dialer.open(this.directories.imac.get('mac')!);
    await this.clock.advance(10);
    const client = net.dialled.at(-1);
    const server = new net.FakeSocket();
    client.other = server;
    server.other = client;
    server.readyState = 1;
    client.tamper = options.fromDialer ?? client.tamper;
    const headers = options.login === '' ? {} : { 'tailscale-user-login': options.login ?? OWNER };
    this.acceptor.handleConnection({ headers, socket: { remoteAddress: options.from ?? '127.0.0.1' } } as any, server);
    client.readyState = 1;
    client.emit('open');
    await settle(80);
  }
}

describe('Mac-to-Mac direct route', () => {
  let ends: Ends;
  beforeEach(() => {
    net.dialled.length = 0;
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
    expect(ends.frames).toContainEqual({ peerId: 'imac', frame: { kind: 'ping', id: 'p1', sentAt: 1 } });
  });

  // Story 2: A device without the owner's Tailscale login, or a revoked Mac, never gets a link session
  // Asked: 2026-12-30 · Source: FEATURE-mac-to-mac.md brief, AC12
  // Catches: the accepting Mac trusting a tagged node, a stranger or a revoked Mac
  it.each([
    ['a tagged node with no login header', { login: '' }, false],
    ['another Tailscale login', { login: 'stranger@example.com' }, false],
    ['a revoked Mac', {}, true],
  ])('refuses %s', async(_label, options, revoke) => {
    if (revoke) ends.directories.mac.revokeSilently('imac');
    await ends.connect(options);

    expect(ends.connected.mac).toBeUndefined();
    expect(ends.dialer.send('mac', { kind: 'ping', id: 'p1', sentAt: 1 })).toBe(false);
  });

  // Story 2: The login header is believed only when Tailscale Serve (loopback) added it
  // Asked: 2026-12-30 · Source: Feature Brief trust requirement, AC12
  // Catches: a LAN device spoofing the owner's login header
  it.skip('PENDING story 2, #4856 (header trust): refuses a login header arriving from a LAN address', async() => {
    await ends.connect({ from: '192.168.1.66' });

    expect(ends.connected.mac).toBeUndefined();
  });

  // Story 3: A relay that alters any part of the handshake gets no session
  // Asked: 2026-12-30 · Source: Feature Brief (signed full transcript, relay attack refused)
  // Catches: signatures that cover only a nonce, so the other handshake fields can be rewritten
  it.skip('PENDING story 3, #4856 (full transcript): refuses a handshake rewritten in transit', async() => {
    await ends.connect({ fromDialer: text => text.replace(OWNER, 'relay@example.com') });

    expect(ends.connected.mac).toBeUndefined();
  });

  // Story 4: The direct route goes over Sulla's built-in Tailscale, and never over the plain network when it is off
  // Asked: 2026-12-30 · Source: FEATURE-mac-to-mac.md brief change (Tailscale inside Sulla), SULLA-TAILSCALE-CONTRACT agentFor
  // Catches: dialling the peer without the Tailscale agent
  // Note: assumes the tailnet provider is the 6th constructor argument; adjust to the fix's signature when it lands.
  it.skip('PENDING story 4, #4856 (SullaTailscale dial): dials through agentFor and does not dial when not_enabled', async() => {
    const agent = { marker: 'tailnet-agent' };
    const through = ends.route('imac', { agentFor: () => agent });
    await through.open(ends.directories.imac.get('mac')!);
    await ends.clock.advance(10);
    expect(net.dialled.at(-1)?.options.agent).toBe(agent);
    through.shutdown();

    net.dialled.length = 0;
    const off = ends.route('imac', { agentFor: () => { throw Object.assign(new Error('off'), { code: 'not_enabled' }) } });
    await off.open(ends.directories.imac.get('mac')!);
    await ends.clock.advance(10_000);
    expect(net.dialled).toEqual([]);
  });
});
