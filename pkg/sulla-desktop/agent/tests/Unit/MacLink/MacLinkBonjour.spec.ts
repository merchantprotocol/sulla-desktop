// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Praxeic Inc.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

/**
 * Story 8: two Macs find each other on a trusted home LAN. Real advertiser, discovery, pairing service and
 * authenticator; only the dns-sd process, the network and the peer store are fakes. Synthetic data only.
 */
import crypto from 'node:crypto';

import { describe, expect, it, vi } from 'vitest';

import { DeviceKeyPeerAuthenticator } from '@pkg/main/macLink/pairing/DeviceKeyPeerAuthenticator';
import { LanBonjourAdvertiser } from '@pkg/main/macLink/pairing/LanBonjourAdvertiser';
import { LanBonjourPeerProvider } from '@pkg/main/macLink/pairing/LanBonjourPeerProvider';
import { MacPairingService } from '@pkg/main/macLink/pairing/MacPairingService';

vi.mock('electron', () => ({ app: {}, ipcMain: {}, BrowserWindow: {} }));

const settle = () => new Promise(resolve => setImmediate(resolve));

function deviceKey() {
  const keys = crypto.generateKeyPairSync('ed25519');
  return {
    publicKey: Buffer.from((keys.publicKey.export({ format: 'jwk' }) as { x: string }).x, 'base64url').toString('base64'),
    sign:      (parts: ReadonlyArray<string | number>) => crypto.sign(null, Buffer.from(['sulla-mac-link-v1', ...parts.map(String)].join('\n')), keys.privateKey).toString('base64'),
  };
}

function fakeDns() {
  const processes: { args: string[]; running: boolean }[] = [];
  const runtime = {
    interfaces: async() => [{ name: 'en0', index: 4 }],
    start:      (args: string[]) => {
      const process = { args, running: true };
      processes.push(process);
      return { stop: () => { process.running = false } };
    },
    isLanAddress:    () => true,
    watchInterfaces: () => () => undefined,
  };
  const running = (flag: '-R' | '-B') => processes.filter(one => one.running && one.args.includes(flag));
  return { runtime, running };
}

describe('Mac-to-Mac Bonjour discovery', () => {
  // Story 8: the Macs find each other on the home LAN, and the broadcast gives away nothing secret
  // Asked: 2026-12-30 · Source: FEATURE-mac-to-mac.md brief, Bonjour LAN discovery (#4920)
  // Catches: a public key, login or other extra field being broadcast to everyone on the network
  it('advertises only the version, device id and short fingerprint', async() => {
    const dns = fakeDns();
    const key = deviceKey();
    const advertiser = new LanBonjourAdvertiser({ deviceId: () => 'imac' }, async() => key.publicKey, dns.runtime, undefined, () => 'imac.local', 'darwin');
    advertiser.setLinkRunning(true);
    advertiser.setLanEnabled(true, 6125);
    await settle();

    const [record] = dns.running('-R');
    const txt = record.args.slice(record.args.indexOf('6125') + 1);
    expect(txt).toEqual(['v=1', 'id=imac', expect.stringMatching(/^fp=[A-Z2-7]{4}-[A-Z2-7]{4}$/)]);
    advertiser.shutdown();
  });

  // Story 8: nothing is advertised or browsed on a network that is not trusted
  // Asked: 2026-12-30 · Source: FEATURE-mac-to-mac.md brief, trusted-network rule and Bonjour (#4920)
  // Catches: the Mac still announcing itself, or keeping LAN ports open, after moving to an untrusted network
  it('advertises and browses only while the network is trusted and the link runs', async() => {
    const dns = fakeDns();
    const key = deviceKey();
    const directory = { list: () => [{ deviceId: 'mac' }], get: () => undefined } as any;
    const lanBinds: boolean[] = [];
    const advertiser = new LanBonjourAdvertiser({ deviceId: () => 'imac' }, async() => key.publicKey, dns.runtime, undefined, () => 'imac', 'darwin');
    const browser = new LanBonjourPeerProvider(() => 'imac', directory, dns.runtime, 'darwin');
    const service = new MacPairingService(
      directory, {} as any, {} as any,
      { status: async() => ({ mode: 'built-in', state: 'ok' }) } as any,
      {} as any,
      {
        ensureMacLinkListener: async(_tailnet: boolean, lan: boolean) => { lanBinds.push(lan); return 6125 },
        stopMacLinkListener:   async() => undefined,
      } as any,
      { hasActiveMacPairing: () => false, getConfig: () => ({ localPort: 6107 }) } as any,
      { deviceId: async() => 'imac' }, () => 'imac', 'darwin',
      { reconcile: async() => undefined, stop: async() => undefined } as any,
      advertiser, browser,
    );
    const onAir = () => [dns.running('-R').length, dns.running('-B').length];

    service.setLinkRunning(true);
    await service.refreshTailnetState();
    await settle();
    expect(onAir()).toEqual([0, 0]);
    expect(lanBinds.at(-1)).toBe(false);

    await service.start();
    await settle();
    expect(onAir()).toEqual([1, 1]);
    expect(lanBinds.at(-1)).toBe(true);

    await service.stop();
    await settle();
    expect(onAir()).toEqual([0, 0]);
    expect(lanBinds.at(-1)).toBe(false);
    advertiser.shutdown();
    browser.shutdown();
  });

  // Story 8: a LAN connection is accepted only from a private address and only with the pinned device key
  // Asked: 2026-12-30 · Source: FEATURE-mac-to-mac.md brief, Bonjour LAN discovery (#4920)
  // Catches: a public-internet, tailnet or impostor Mac completing the LAN handshake
  it('completes the LAN handshake only from a private address with the pinned key', async() => {
    const mac = deviceKey();
    const impostor = deviceKey();
    const peer = { deviceId: 'mac', publicKey: mac.publicKey, epoch: 'e1', pairingRoute: 'lan', tailnetLogin: null };
    const authenticator = new DeviceKeyPeerAuthenticator({ get: () => peer } as any, {} as any);
    const attempt = (sourceAddress: string, signer = mac) => {
      const transcript = {
        purpose:              'mac-link-v1' as const,
        role:                 'initiator' as const,
        initiatorId:          'mac',
        responderId:          'imac',
        initiatorNonce:       'initiator-nonce-0001',
        responderNonce:       authenticator.createChallenge(),
        initiatorIncarnation: 'i1',
        responderIncarnation: 'r1',
        route:                'direct' as const,
        epoch:                'e1',
      };
      // Signed in the fixed field order the two Macs agree on.
      const proof = signer.sign([JSON.stringify(transcript)]);
      return authenticator.verifyTranscript(transcript, proof, { transport: 'lan', sourceAddress, tailnetLogin: null });
    };

    for (const address of ['192.168.1.20', '10.0.0.5', '172.20.1.2', '::ffff:192.168.1.20']) {
      expect(await attempt(address), address).toBe(peer);
    }
    for (const address of ['8.8.8.8', '172.32.0.1', '100.64.0.1', '127.0.0.1', '']) {
      expect(await attempt(address), address).toBeNull();
    }
    expect(await attempt('192.168.1.20', impostor)).toBeNull();
  });
});
