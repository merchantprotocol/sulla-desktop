/** The direct Tailscale route (Epic A): two real routes and device-key authenticators over an in-memory socket. */
import crypto from 'node:crypto';

import { beforeEach, describe, expect, it, vi } from 'vitest';

import { DirectLinkRoute } from '@pkg/main/macLink/link/DirectLinkRoute';
import { DeviceKeyPeerAuthenticator } from '@pkg/main/macLink/pairing/DeviceKeyPeerAuthenticator';
import { RemoteAccessServer } from '@pkg/main/remoteWeb/RemoteAccessServer';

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

const tailnetAgent = { marker: 'tailnet-agent' };
/** Sulla's built-in Tailscale, up. */
const builtInTailscale = {
  status:   async() => ({ mode: 'built-in', state: 'ok' }),
  agentFor: () => tailnetAgent,
};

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

  route(side: 'imac' | 'mac', tailnet: any = builtInTailscale): DirectLinkRoute {
    const directory = this.directories[side];
    const route = new DirectLinkRoute(directory, () => side, () => `journal-${ side }`,
      new DeviceKeyPeerAuthenticator(directory, { publicKey: async() => this.keys[side].publicKey, sign: this.keys[side].sign }), this.clock, undefined, { current: () => tailnet });
    route.onState(event => { this.connected[side] = event.connected });
    route.onFrame(event => this.frames.push(event));
    return route;
  }

  /** The dialer's socket arrives at the real Mac listener's upgrade path, then at the accepting route. */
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
    // Tailscale Serve keeps the dialled Host and adds the login of the node that called.
    const headers: Record<string, string> = { host: 'mac.tail1.ts.net:8443', ...(options.login === '' ? {} : { 'tailscale-user-login': options.login ?? OWNER }) };
    const listener = Object.create(RemoteAccessServer.prototype);
    listener.setMacLinkUpgradeHandler((request: any) => this.acceptor.handleConnection(request, server));
    const raw = { write: () => true, destroy: () => undefined };
    listener.handleUpgrade({ url: '/api/remote/v1/link', headers, socket: { remoteAddress: options.from ?? '127.0.0.1' } }, raw, Buffer.alloc(0));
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
    expect(ends.frames).toContainEqual(expect.objectContaining({ peerId: 'imac', frame: { kind: 'ping', id: 'p1', sentAt: 1 } }));
  });

  // Story 2: A device without the owner's Tailscale login, or a revoked Mac, never gets a link session
  // Asked: 2026-12-30 · Source: FEATURE-mac-to-mac.md brief, AC12
  // Catches: the accepting Mac trusting a tagged node, a stranger or a revoked Mac
  it.each([
    ['a tailnet address that types the owner login into the header itself', { from: '100.64.0.66' }, false],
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
  it('refuses a login header arriving from a LAN address', async() => {
    await ends.connect({ from: '192.168.1.66' });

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
  // Asked: 2026-12-30 · Source: FEATURE-mac-to-mac.md brief change (Tailscale inside Sulla), SULLA-TAILSCALE-CONTRACT agentFor
  // Catches: dialling the peer without the Tailscale agent
  it('dials through the built-in Tailscale agent and does not dial when it is not enabled', async() => {
    await ends.dialer.open(ends.directories.imac.get('mac')!);
    await ends.clock.advance(10);
    expect(net.dialled.at(-1)?.options.agent).toBe(tailnetAgent);
    ends.dialer.shutdown();

    net.dialled.length = 0;
    const off = ends.route('imac', { ...builtInTailscale, agentFor: () => { throw Object.assign(new Error('off'), { code: 'not_enabled' }) } });
    await off.open(ends.directories.imac.get('mac')!);
    await ends.clock.advance(10_000);
    expect(net.dialled).toEqual([]);
    off.shutdown();
  });
});
