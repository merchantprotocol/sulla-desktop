// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Praxeic Inc.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

/**
 * Mac-to-Mac access rules found by the Epic A review: what an ungranted Mac can write here, what accepting an
 * already linked Mac does to waiting messages, and the Mac link sharing a Mac with Remote Access. Real link,
 * journals, access service and listeners; only the network between the two Macs is faked. Synthetic data only.
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { PrivateFile } from '@pkg/main/cloud/device/PrivateFile';
import { MAC_LINK_SOCKET_PATH } from '@pkg/main/macLink/link/LinkRoute';
import { LinkJournal } from '@pkg/main/macLink/link/LinkJournal';
import { RealMacLink } from '@pkg/main/macLink/link/RealMacLink';
import { FilePeerDirectory } from '@pkg/main/macLink/pairing/FilePeerDirectory';
import { MacAccessProtocol } from '@pkg/main/macLink/pairing/MacAccessProtocol';
import { MacAccessService } from '@pkg/main/macLink/pairing/MacAccessService';
import { PendingPeerRequests } from '@pkg/main/macLink/pairing/PendingPeerRequests';
import { RemoteAccessAuth } from '@pkg/main/remoteWeb/RemoteAccessAuth';
import { RemoteAccessCoordinator } from '@pkg/main/remoteWeb/RemoteAccessCoordinator';
import { RemoteAccessServer } from '@pkg/main/remoteWeb/RemoteAccessServer';

import { ManualClock, MemoryPeerDirectory, MemoryRoute, fakeAuthenticator, peerRecord, settle } from './MacLinkTestKit';

const roots: string[] = [];
const scratch = () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'maclink-access-'));
  roots.push(dir);
  return dir;
};
afterEach(() => {
  for (const dir of roots.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

describe('Mac-to-Mac link from a Mac with no access', () => {
  // Story G2: A Mac that was not given access cannot leave anything here on a channel nobody allowed
  // Asked: 2026-12-30 · Source: Coding Manager brief from the Epic A cross-company review (deny by default)
  // Catches: a made-up channel name slipping past the grant check and being written to disk and handled
  it('refuses an unlisted channel before it is written to disk', async() => {
    const dir = scratch();
    const routes = MemoryRoute.pair('direct', 'mac', 'imac');
    const grants = (useThisMac: boolean) => ({ grants: { useThisMac, thisMacCanUse: true } });
    const journals = [new LinkJournal(path.join(dir, 'mac.journal')), new LinkJournal(path.join(dir, 'imac.journal'))];
    for (const journal of journals) await journal.initialize();
    routes[1].incarnation = journals[0].incarnationId;
    routes[0].incarnation = journals[1].incarnationId;
    const mac = new RealMacLink(new MemoryPeerDirectory([peerRecord('imac', grants(false))]), fakeAuthenticator, () => 'mac', journals[0], new ManualClock(), [routes[0]]);
    // The sender's own record claims access, as a modified or stale Mac could.
    const imac = new RealMacLink(new MemoryPeerDirectory([peerRecord('mac', grants(true))]), fakeAuthenticator, () => 'imac', journals[1], new ManualClock(), [routes[1]]);
    const handled = vi.fn();
    mac.handle('not-a-real-channel', handled);
    let arrived = false;
    routes[1].onSend = frame => { arrived ||= frame.kind === 'env' };
    MemoryRoute.up(...routes);

    await imac.send('mac', 'not-a-real-channel', 'anything', { marker: 'ungranted-payload' });
    await settle(50);
    const onDisk = fs.readFileSync(path.join(dir, 'mac.journal'), 'utf8');
    MemoryRoute.down(...routes);
    await mac.close();
    await imac.close();

    expect(arrived).toBe(true);
    expect(handled).not.toHaveBeenCalled();
    expect(onDisk).not.toContain('ungranted-payload');
  });
});

/** One already linked Mac: real on-disk directory, pending requests, access service and link (offline). */
async function linkedMac(deviceId: string, address: string) {
  const dir = scratch();
  const keys = crypto.generateKeyPairSync('ed25519');
  const publicKey = Buffer.from((keys.publicKey.export({ format: 'jwk' }) as { x: string }).x, 'base64url').toString('base64');
  const protocol = new MacAccessProtocol({
    publicKey: async() => publicKey,
    signBytes: async message => crypto.sign(null, Buffer.from(message), keys.privateKey).toString('base64'),
  });
  const directory = new FilePeerDirectory(new PrivateFile(() => dir, 'peers.json'));
  const journal = new LinkJournal(path.join(dir, 'link.journal'));
  await journal.initialize();
  return { deviceId, address, dir, publicKey, protocol, directory, journal };
}

type Linked = Awaited<ReturnType<typeof linkedMac>>;

describe('Accepting a Mac that is already linked', () => {
  const closers: Array<() => unknown> = [];
  beforeEach(() => { vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] }) });
  afterEach(async() => {
    vi.useRealTimers();
    for (const close of closers.splice(0)) await close();
  });

  const pin = (owner: Linked, other: Linked, useThisMac: boolean, thisMacCanUse: boolean) => owner.directory.add({
    ...peerRecord(other.deviceId), publicKey: other.publicKey, keyFingerprint: owner.protocol.fingerprint(other.publicKey),
    pairingRoute: 'lan', tailnetLogin: null, addresses: [`http://${ other.address }:6125`], trustSource: 'lan-accepted', trustSources: ['lan-accepted'],
    grants: { useThisMac, thisMacCanUse },
    grantSources: { useThisMac: useThisMac ? ['lan-accepted'] : [], thisMacCanUse: thisMacCanUse ? ['lan-accepted'] : [] },
  });

  /** `requester` asks `host` for access again, `host` accepts, `requester` sees the answer. */
  async function askAndAccept(requester: Linked, host: Linked): Promise<void> {
    const approvals = { approvedPeers: async() => [], on: () => () => undefined };
    const service = (mac: Linked, request: unknown) => {
      const created = new MacAccessService(mac.directory, new PendingPeerRequests(new PrivateFile(() => mac.dir, 'pending.json')),
        mac.protocol, { deviceId: async() => mac.deviceId }, { request } as any, { getConfig: () => ({ localPort: 6125 }) } as any,
        approvals as any, () => mac.deviceId, 'darwin');
      closers.push(() => created.close());
      return created;
    };
    const hosting = service(host, async() => { throw new Error('the host never calls out') });
    const asking = service(requester, async(endpoint: string, _method: string, body: unknown) => {
      const route = new URL(endpoint).pathname.split('/').pop();
      const from = requester.address;
      const reply = route === 'challenge' ? await hosting.challenge(from)
        : route === 'request' ? await hosting.acceptRequest(body, from) : await hosting.status(body, from);
      return { status: 200, body: reply };
    });

    await expect(asking.requestAccess(host.address)).resolves.toMatchObject({ ok: true });
    if (hosting.pendingPeers().length) await expect(hosting.accept(requester.deviceId)).resolves.toEqual({ ok: true });
    await vi.advanceTimersByTimeAsync(3_100);
    await vi.waitFor(() => expect(new PendingPeerRequests(new PrivateFile(() => requester.dir, 'pending.json')).outgoing()).toEqual([]));
  }

  /** `from` queues a message for its unreachable peer, then `requester` is accepted by `host` again. */
  async function acceptWithQueuedMessage(from: Linked, to: Linked, requester: Linked, host: Linked) {
    const link = new RealMacLink(from.directory, fakeAuthenticator, () => from.deviceId, from.journal, new ManualClock(), []);
    closers.push(() => link.close());
    await link.send(to.deviceId, 'chat', 'chat.command', { text: 'queued' }, { id: 'queued-1' });

    await askAndAccept(requester, host);
    await vi.advanceTimersByTimeAsync(50);

    return {
      epochs: [from.directory.get(to.deviceId)!.epoch, to.directory.get(from.deviceId)!.epoch],
      waiting: from.journal.pending(to.deviceId).map(envelope => envelope.id),
    };
  }

  // Story E1: Linking again a Mac that is already linked keeps the messages still waiting for it
  // Asked: 2026-12-30 · Source: Coding Manager brief from the Epic A cross-company review (epoch kept)
  // Catches: a new epoch on re-accept, which silently throws away everything queued for that Mac
  it.each([
    ['the host already lets the asking Mac in', true],
    ['the person on the host has to press Accept', false],
  ])('keeps the epoch and the queued message when %s', async(_name, alreadyAllowed) => {
    const a = await linkedMac('mac-a', '192.168.1.10');
    const b = await linkedMac('mac-b', '192.168.1.11');
    // A always sends to B. When B must press Accept, it is B asking again from A that is the new direction.
    await pin(a, b, false, true);
    await pin(b, a, true, false);
    const [requester, host] = alreadyAllowed ? [a, b] : [b, a];

    const result = await acceptWithQueuedMessage(a, b, requester, host);

    expect(result).toEqual({ epochs: ['epoch-1', 'epoch-1'], waiting: ['queued-1'] });
  });
});

describe('Mac-to-Mac link beside Remote Access', () => {
  let server: RemoteAccessServer | undefined;
  afterEach(async() => {
    await server?.stopMacPairingListener();
    await server?.stop();
  });

  const freePort = () => new Promise<number>(resolve => {
    const probe = http.createServer().listen(0, '127.0.0.1', () => {
      const { port } = probe.address() as { port: number };
      probe.close(() => resolve(port));
    });
  });

  const upgradeStatus = (port: number) => new Promise<number | 'no-answer'>(resolve => {
    const request = http.request({ host: '127.0.0.1', port, path: MAC_LINK_SOCKET_PATH, headers: { Connection: 'Upgrade', Upgrade: 'websocket' } });
    const done = (status: number | 'no-answer') => { request.destroy(); resolve(status) };
    request.once('response', response => done(response.statusCode!));
    request.once('error', () => done('no-answer'));
    request.setTimeout(500, () => done('no-answer'));
    request.end();
  });

  // Story P1: A Mac with the phone web app turned on can still be linked to the other Mac
  // Asked: 2026-12-30 · Source: Coding Manager brief from the Epic A cross-company review (port clash)
  // Catches: both listeners wanting the same port, so whichever starts second fails or takes the other's place
  it.each([['the web app', 'the Mac link'], ['the Mac link', 'the web app']])('starts both listeners when %s starts first and then %s', async(first) => {
    const port = await freePort();
    const auth = new RemoteAccessAuth({ load: async() => null, save: async() => undefined } as any);
    await auth.initialize();
    await auth.updateConfig({ localPort: port });
    const tabs = { onChange: () => () => undefined, listTabs: () => [] };
    server = new RemoteAccessServer({
      auth, tabs: tabs as any, chat: { ensureStarted: () => undefined, onEvent: () => () => undefined } as any, staticDir: __dirname,
    } as any);
    (server as any).selectLanHosts = () => [];
    server.setMacLinkUpgradeHandler(((_request: unknown, socket: { end(text: string): void }) => socket.end('HTTP/1.1 418 Handled\r\nConnection: close\r\n\r\n')) as any);
    const coordinator = new RemoteAccessCoordinator(auth, {} as any, tabs as any, { getRunningThreadIds: () => [] } as any, server);

    let linkPort: number;
    if (first === 'the web app') {
      await server.start(port);
      linkPort = await coordinator.ensureMacLinkListener(false);
    } else {
      linkPort = await coordinator.ensureMacLinkListener(false);
      await server.start(port);
    }

    expect(linkPort).not.toBe(port);
    await expect(upgradeStatus(linkPort)).resolves.toBe(418);
    await expect(upgradeStatus(port)).resolves.toBe(404);
  });
});
