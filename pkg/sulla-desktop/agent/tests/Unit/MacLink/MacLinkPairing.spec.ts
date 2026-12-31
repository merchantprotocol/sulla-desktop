// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Praxeic Inc.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

/**
 * Mac-to-Mac pairing and trust (Epic A). Two real pairing services with real codes, device keys and on-disk
 * peer directories; only the network and Tailscale are fakes. Synthetic data only.
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { PrivateFile } from '@pkg/main/cloud/device/PrivateFile';
import { DeviceKeyPeerAuthenticator } from '@pkg/main/macLink/pairing/DeviceKeyPeerAuthenticator';
import { FilePeerDirectory } from '@pkg/main/macLink/pairing/FilePeerDirectory';
import { MacPairingService } from '@pkg/main/macLink/pairing/MacPairingService';
import { RemoteAccessAuth } from '@pkg/main/remoteWeb/RemoteAccessAuth';

const OWNER = 'owner@example.com';
const IP: Record<string, string> = { mac: '100.64.0.1', imac: '100.64.0.2' };
const IMAC = IP.imac;
type Headers = Record<string, string>;

class Mac {
  readonly dir = fs.mkdtempSync(path.join(os.tmpdir(), 'maclink-pair-'));
  readonly now = { value: Date.parse('2026-12-30T12:00:00Z') };
  readonly auth: RemoteAccessAuth;
  readonly directory: FilePeerDirectory;
  readonly authenticator: DeviceKeyPeerAuthenticator;
  readonly service: MacPairingService;
  /** What the fake network does with the next request; defaults to delivering it to `remote`. */
  remote?: Mac;
  readonly wire: Array<{ endpoint: string; body: any }> = [];
  intercept?: (endpoint: string, body: any) => Promise<{ status: number; body: unknown }>;
  private state: any = null;
  /** Whether this Mac's dedicated link listener is up. */
  listening = false;
  /** The embedded node's TCP forwards: tailnet port to loopback port. */
  readonly forwards = new Map<number, number>();
  /** What this Mac's Tailscale reports about other nodes. */
  peers: any[] = [];

  constructor(readonly deviceId: string) {
    const keys = crypto.generateKeyPairSync('ed25519');
    this.auth = new RemoteAccessAuth({ load: async() => this.state, save: async(s: any) => { this.state = s } }, () => new Date(this.now.value));
    this.directory = this.openDirectory();
    this.authenticator = new DeviceKeyPeerAuthenticator(this.directory, {
      publicKey: async() => Buffer.from((keys.publicKey.export({ format: 'jwk' }) as { x: string }).x, 'base64url').toString('base64'),
      sign:      async parts => crypto.sign(null, Buffer.from(['sulla-mac-link-v1', ...parts.map(String)].join('\n')), keys.privateKey).toString('base64'),
    });
    this.service = new MacPairingService(
      this.directory, this.authenticator,
      { discover: async() => ({ tailscale: 'ok', selfLogin: OWNER, selfAddresses: [IP[deviceId]], macs: [] }) } as any,
      {
        status:              async() => ({ mode: 'built-in', state: 'ok', selfLogin: OWNER, selfDnsName: `${ deviceId }.tail1.ts.net`, selfAddresses: [IP[deviceId]] }),
        peers:               async() => this.peers,
        dial:                async() => ({ destroy: () => undefined }),
        agentFor:            async() => undefined,
        configureTcpForward: async(port: number, target: number | null) => { target === null ? this.forwards.delete(port) : this.forwards.set(port, target) },
      } as any,
      { request: (endpoint: string, _method: string, body: any) => this.send(endpoint, body) } as any,
      {
        ensureMacLinkListener: async() => { this.listening = true; return 6125 },
        getMacLinkListenerAddresses: () => ['http://192.168.1.10:6125'],
        stopMacLinkListener:   async() => { this.listening = false },
        cancelPairing:         async() => undefined,
      } as any,
      this.auth, { deviceId: async() => deviceId }, () => deviceId, 'darwin',
    );
  }

  async start(): Promise<this> {
    await this.auth.initialize();
    this.auth.setTailscaleContext(`${ this.deviceId }.tail1.ts.net`, OWNER);
    return this;
  }

  openDirectory(): FilePeerDirectory { return new FilePeerDirectory(new PrivateFile(() => this.dir, 'paired-macs.json')) }

  /** Delivers a request to this Mac as its pairing route would. */
  receive(body: unknown, headers: Headers = {}, from = '127.0.0.1') {
    return this.service.acceptIncomingPair(body, headers, `${ headers['tailscale-user-login'] ?? 'no-login' }:${ from }`, from);
  }

  private async send(endpoint: string, body: any): Promise<{ status: number; body: unknown }> {
    // The joining Mac first asks the other one for a single-use challenge.
    if (endpoint.endsWith('/mac-pair/challenge')) {
      const nonce = this.remote!.service.createPairingChallenge();
      return nonce ? { status: 200, body: { ok: true, nonce } } : { status: 410, body: { ok: false, reason: 'expired' } };
    }
    this.wire.push({ endpoint, body: structuredClone(body) });
    if (this.intercept) return this.intercept(endpoint, body);
    const remote = this.remote!;
    if (endpoint.endsWith('/mac-unpair')) {
      const ok = await remote.service.acceptUnpair(body, {}, '127.0.0.1');
      return { status: ok ? 200 : 403, body: { ok } };
    }
    const result = await remote.receive(body);
    return result.ok ? { status: 200, body: { ok: true, ...result.peer } } : { status: 401, body: result };
  }
}

/** Forces the next minted codes to be `01010101` so ambiguous glyphs and repeat codes can be tested. */
function fixedCode(): void {
  let next = 0;
  vi.spyOn(crypto, 'randomInt').mockImplementation((() => next++ % 2) as any);
}

describe('Mac-to-Mac pairing', () => {
  let mac: Mac;
  let imac: Mac;
  beforeEach(async() => {
    mac = await new Mac('mac').start();
    imac = await new Mac('imac').start();
    mac.remote = imac;
    imac.remote = mac;
  });
  afterEach(() => {
    vi.restoreAllMocks();
    for (const one of [mac, imac]) fs.rmSync(one.dir, { recursive: true, force: true });
  });

  // Story 1: Jonathon pairs the two Macs once with an 8-character code and they stay paired after a restart
  // Asked: 2026-12-30 · Source: FEATURE-mac-to-mac.md brief, AC2
  // Catches: one side not listing the other, or pairing lost when the app restarts
  it('pairs both Macs with one code and the pairing survives a restart of both', async() => {
    const { code } = await imac.service.startCode();
    expect(code.replace('-', '')).toHaveLength(8);

    await expect(mac.service.join(IMAC, code)).resolves.toMatchObject({ ok: true });

    expect(mac.openDirectory().list().map(peer => peer.deviceId)).toEqual(['imac']);
    expect(imac.openDirectory().list().map(peer => peer.deviceId)).toEqual(['mac']);
  });

  // Story 4: Two Macs paired over Tailscale can still reach each other directly after pairing and after a restart
  // Asked: 2026-12-30 · Source: FEATURE-mac-to-mac.md brief, AC4
  // Catches: the link listener being shut down because no paired Mac uses the LAN, leaving only Cloud
  it('keeps the link listener up for a Mac paired over Tailscale', async() => {
    const { code } = await imac.service.startCode();
    await mac.service.join(IMAC, code);
    await imac.service.stopPairingListenerIfInactive();
    expect(imac.listening).toBe(true);

    imac.listening = false;
    await imac.service.initialize();
    expect(imac.listening).toBe(true);
  });

  // Story 1: The pairing code is never sent over the network
  // Asked: 2026-12-30 · Source: Feature Brief pairing requirement
  // Catches: the code appearing in any request, with or without the dash
  it('never puts the code on the wire', async() => {
    const { code } = await imac.service.startCode();
    await mac.service.join(IMAC, code);

    const sent = JSON.stringify(mac.wire).toUpperCase();
    expect(mac.wire.length).toBeGreaterThan(0);
    expect(sent).not.toContain(code.toUpperCase());
    expect(sent).not.toContain(code.replace('-', '').toUpperCase());
  });

  // Story 1: O, I and L typed for 0 and 1 still pair
  // Asked: 2026-12-30 · Source: Feature Brief pairing requirement
  // Catches: a correctly read code being refused because of look-alike characters
  it('accepts O, I and L for the digits they look like', async() => {
    fixedCode();
    const { code } = await imac.service.startCode();
    expect(code).toBe('0101-0101');

    await expect(mac.service.join(IMAC, 'oIoL-OiOl')).resolves.toMatchObject({ ok: true });
  });

  // Story 1: A captured pairing request cannot be used a second time
  // Asked: 2026-12-30 · Source: Feature Brief pairing requirement, break-it charter (reused code)
  // Catches: a replayed request adding a pairing after the code was used and the Mac was revoked
  it('refuses a replayed pairing request', async() => {
    const { code } = await imac.service.startCode();
    await mac.service.join(IMAC, code);
    await imac.directory.revoke('mac');

    await expect(imac.receive(mac.wire[0].body)).resolves.toMatchObject({ ok: false });
    expect(imac.directory.list()).toEqual([]);
  });

  // Story 1: A request captured against one code session is useless against the next, even if the code repeats
  // Asked: 2026-12-30 · Source: Feature Brief (single-use server nonce challenge/response)
  // Catches: the proof depending only on values the joining side chose, so it can be replayed
  it('refuses a request captured from an earlier code session', async() => {
    fixedCode();
    const first = await imac.service.startCode();
    mac.intercept = async(endpoint, body) => {
      expect(endpoint).toContain('/mac-pair');
      return { status: 503, body: { ok: false } };
    };
    await mac.service.join(IMAC, first.code);
    const captured = mac.wire.at(-1)!.body;
    await imac.service.cancelCode();
    await imac.service.startCode();

    await expect(imac.receive(captured)).resolves.toMatchObject({ ok: false });
  });

  // Story 1: The Mac being joined must prove it knows the code too
  // Asked: 2026-12-30 · Source: Feature Brief (challenge/response both directions)
  // Catches: an impostor on the network accepting any code and getting pinned as a trusted Mac
  it('refuses a responder that does not know the code', async() => {
    await imac.service.startCode();
    vi.spyOn(imac.auth, 'consumeMacPairingCodeProof').mockResolvedValue('accepted');

    await expect(mac.service.join(IMAC, 'ZZZZ-ZZZZ')).resolves.toMatchObject({ ok: false });
    expect(mac.directory.list()).toEqual([]);
  });

  // Story 1: A code dies after five wrong guesses, so it cannot be brute-forced
  // Asked: 2026-12-30 · Source: Feature Brief pairing requirement, break-it charter
  // Catches: the right code still working after five wrong ones
  it('burns the code after five wrong guesses', async() => {
    const { code } = await imac.service.startCode();
    for (let i = 0; i < 5; i++) await mac.service.join(IMAC, 'ZZZZ-ZZZZ');

    await expect(mac.service.join(IMAC, code)).resolves.toMatchObject({ ok: false });
    expect(imac.directory.list()).toEqual([]);
  });

  // Story 1: Five wrong guesses lock that source out for 15 minutes
  // Asked: 2026-12-30 · Source: Feature Brief pairing requirement
  // Catches: unlimited code guessing, or a new code resetting the lockout
  it('locks a guessing source for 15 minutes only', async() => {
    await imac.service.startCode();
    for (let i = 0; i < 5; i++) await mac.service.join(IMAC, 'ZZZZ-ZZZZ');

    imac.now.value += 14 * 60_000;
    const early = await imac.service.startCode();
    await expect(mac.service.join(IMAC, early.code)).resolves.toMatchObject({ ok: false, reason: 'locked' });

    imac.now.value += 2 * 60_000;
    const late = await imac.service.startCode();
    await expect(mac.service.join(IMAC, late.code)).resolves.toMatchObject({ ok: true });
  });

  // Story 2: Devices on another Tailscale login, and tagged nodes, cannot pair
  // Asked: 2026-12-30 · Source: FEATURE-mac-to-mac.md brief, AC12
  // Catches: a stranger's or tagged device being pinned with a correct code
  it.each([
    ['another Tailscale login', { userLogin: 'stranger@example.com', ownerStatus: 'confirmed' }],
    ['a tagged node', { ownerStatus: 'tagged' }],
  ])('refuses %s even with a valid request', async(_label, node) => {
    const { code } = await imac.service.startCode();
    imac.peers = [{ addresses: ['100.64.0.9'], ...node }];
    mac.intercept = async(_endpoint, body) => {
      const result = await imac.receive(body, { 'tailscale-user-login': OWNER }, '100.64.0.9');
      return { status: 403, body: result };
    };

    await expect(mac.service.join(IMAC, code)).resolves.toMatchObject({ ok: false, reason: 'different-login' });
    expect(imac.directory.list()).toEqual([]);
  });

  // Story 2: A login header never admits a device from the plain network
  // Asked: 2026-12-30 · Source: Feature Brief trust requirement, AC12
  // Catches: a LAN device typing the owner's login into the header and being treated as the owner
  it('does not trust a login header sent from a LAN address', async() => {
    const { code } = await imac.service.startCode();
    mac.intercept = async(_endpoint, body) => {
      const result = await imac.receive(body, { 'tailscale-user-login': OWNER }, '192.168.1.66');
      return { status: 403, body: result };
    };

    await expect(mac.service.join(IMAC, code)).resolves.toMatchObject({ ok: false });
    expect(imac.directory.list()).toEqual([]);
  });

  // Story 4: Paired Macs are told only each other's plain tailnet IP address
  // Asked: 2026-12-30 · Source: network-agnostic direct route change (#4887)
  // Catches: a ts.net or https endpoint (needs MagicDNS and certificates) being stored for the peer
  it('stores only http tailnet IP addresses for a Mac paired over Tailscale', async() => {
    const { code } = await imac.service.startCode();
    await mac.service.join(IMAC, code);

    expect(mac.directory.get('imac')!.addresses).toEqual([`http://${ IP.imac }:6125`]);
    expect(imac.directory.get('mac')!.addresses).toEqual([`http://${ IP.mac }:6125`]);
  });

  // Story 4: The tailnet can reach the Mac listener only while a code is active or a Mac is paired
  // Asked: 2026-12-30 · Source: network-agnostic direct route change (#4887)
  // Catches: the port left open on the tailnet after a cancelled or expired code or a revocation
  it('opens the Tailscale forward for a code or a pairing and removes it afterwards', async() => {
    await imac.service.startCode();
    expect([...imac.forwards]).toEqual([[6125, 6125]]);
    await imac.service.cancelCode();
    expect(imac.forwards.size).toBe(0);

    await imac.service.startCode();
    imac.now.value += 60 * 60_000;
    await imac.service.stopPairingListenerIfInactive();
    expect(imac.forwards.size).toBe(0);

    const { code } = await imac.service.startCode();
    await mac.service.join(IMAC, code);
    imac.now.value += 60 * 60_000;
    await imac.service.stopPairingListenerIfInactive();
    expect(imac.forwards.size).toBe(1);
    expect(mac.forwards.size).toBe(1);

    await mac.service.revoke('imac');
    expect(mac.forwards.size).toBe(0);
    await vi.waitFor(() => expect(imac.forwards.size).toBe(0));
  });

  // Story 2: Revoking the other Mac removes it here at once and on the other Mac at next contact, across restarts
  // Asked: 2026-12-30 · Source: FEATURE-mac-to-mac.md brief, AC12
  // Catches: a revoked Mac still listed as paired, or reappearing after restart
  it('revocation removes the pairing on both Macs and stays removed after restart', async() => {
    const { code } = await imac.service.startCode();
    await mac.service.join(IMAC, code);

    await expect(mac.service.revoke('imac')).resolves.toEqual({ ok: true });

    expect(mac.openDirectory().list()).toEqual([]);
    await vi.waitFor(() => expect(imac.openDirectory().list()).toEqual([]));
  });

  // Story 2: Only a paired Mac with the right key and a fresh challenge can open the link
  // Asked: 2026-12-30 · Source: FEATURE-mac-to-mac.md brief, AC12
  // Catches: unpaired, wrong-key, replayed or revoked handshakes being accepted
  it('verifies link handshakes only for the paired, non-revoked key with a fresh challenge', async() => {
    const { code } = await imac.service.startCode();
    await mac.service.join(IMAC, code);
    const stranger = await new Mac('mac').start();
    const epoch = imac.directory.get('mac')!.epoch;
    const attempt = async(patch: Record<string, unknown> = {}, signer = mac, nonce = imac.authenticator.createChallenge()) => {
      const signature = await signer.authenticator.prove({ nonce, localDeviceId: 'mac', peerDeviceId: 'imac', route: 'direct', epoch });
      return imac.authenticator.verify({ deviceId: 'mac', localDeviceId: 'imac', nonce, signature, route: 'direct', epoch, tailnetLogin: null, transport: 'serve', sourceAddress: '127.0.0.1', ...patch });
    };

    await expect(attempt()).resolves.toMatchObject({ deviceId: 'mac' });
    await expect(attempt({ deviceId: 'unpaired' })).resolves.toBeNull();
    await expect(attempt({}, stranger)).resolves.toBeNull();
    const reused = imac.authenticator.createChallenge();
    await attempt({}, mac, reused);
    await expect(attempt({}, mac, reused)).resolves.toBeNull();
    await imac.directory.revoke('mac');
    await expect(attempt()).resolves.toBeNull();
    fs.rmSync(stranger.dir, { recursive: true, force: true });
  });
});
