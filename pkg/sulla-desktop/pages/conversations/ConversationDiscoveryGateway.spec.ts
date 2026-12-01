// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import { describe, expect, it, vi } from 'vitest';
import type { IpcListener, IpcRegistrar } from '../../main/ipc/IpcController';
import { ConversationDiscoveryIpcController } from '../../main/ConversationDiscoveryIpc';
import { ConversationServersCloudClient } from '../../main/ConversationServersCloudClient';
import { ConversationDiscoveryGateway } from './ConversationDiscoveryGateway';
import { VALID_INVITE_TOKEN as TOKEN } from './ConversationDiscoverySpecFixtures';
import { DiscoveryDirectoryModel } from './DiscoveryDirectoryModel';


class InMemoryIpc implements IpcRegistrar {
  private readonly handlers = new Map<string, IpcListener>();

  handle(channel: string, listener: IpcListener): void { this.handlers.set(channel, listener); }

  async invoke(channel: string, ...args: unknown[]): Promise<unknown> {
    const handler = this.handlers.get(channel);
    if (!handler) throw new Error(`IPC handler not registered: ${channel}`);
    return handler({}, ...args);
  }
}

type Call = { method: string; path: string; body: unknown };
type Reply = { status: number; body: unknown };

/** Wires gateway -> IPC controller -> real Cloud client -> scripted Cloud responses. */
class DiscoveryHarness {
  readonly calls: Call[] = [];
  notified = 0;
  readonly ipc = new InMemoryIpc();
  readonly client: ConversationServersCloudClient;
  readonly gateway: ConversationDiscoveryGateway;

  constructor(reply: (call: Call) => Reply | Promise<Reply>) {
    this.client = new ConversationServersCloudClient(async(method, path, init) => {
      const call = { method, path, body: init?.body ? JSON.parse(String(init.body)) : undefined };
      this.calls.push(call);
      const { status, body } = await reply(call);
      return new Response(JSON.stringify(body), { status });
    }, async() => 'device-1', async() => undefined);
    new ConversationDiscoveryIpcController(this.ipc, this.client, () => { this.notified += 1; }).register();
    this.gateway = new ConversationDiscoveryGateway(this.ipc);
  }
}

/** A Cloud reply the test releases by hand, so several invokes can overlap one request. */
class HeldReply {
  private release: (reply: Reply) => void = () => undefined;
  readonly promise = new Promise<Reply>((resolve) => { this.release = resolve; });

  resolve(reply: Reply): void { this.release(reply); }
}

const MALFORMED_SERVER_IDS = [' srv-1', 'srv-1 ', '\tsrv-1\n', '', 'a'.repeat(201), 'srv-😀', 'srv/1', 'srv 1', 'sr%2Fv'];

describe('ConversationDiscoveryGateway', () => {
  it('lists only listed public servers from Cloud and strips owner fields before the renderer sees them', async() => {
    // risk: privacy/tenant isolation; owner ids and org/unlisted servers must not reach Discover
    const harness = new DiscoveryHarness(() => ({ status: 200, body: { servers: [
      { id: 's1', name: 'Open', visibility: 'public', discovery: 'listed', joined: false, ownerUserId: 'owner-1', notificationDefault: 'all', discoverMetadata: { official: true } },
      { id: 's2', name: 'Hidden', visibility: 'public', discovery: 'unlisted', joined: false, ownerUserId: 'owner-2', notificationDefault: 'all' },
      { id: 's3', name: 'Org', visibility: 'organization', orgId: 'o1', joined: true, ownerUserId: 'owner-3', notificationDefault: 'all' },
    ] } }));
    const rows = await harness.gateway.discover();
    expect(harness.calls).toEqual([{ method: 'GET', path: '/conversation-servers', body: undefined }]);
    expect(rows).toEqual([{ id: 's1', name: 'Open', visibility: 'public', discovery: 'listed', joined: false, discoverMetadata: { official: true } }]);
    const model = new DiscoveryDirectoryModel();
    model.load(rows);
    expect(model.sections().official.map(card => card.id)).toEqual(['s1']);
  });

  it('surfaces a failed directory read instead of an empty Discover', async() => {
    // risk: data accuracy; an outage must not look like "no public servers"
    const harness = new DiscoveryHarness(() => ({ status: 503, body: {} }));
    await expect(harness.gateway.discover()).rejects.toThrow();
  });

  it('joins a public server once and only trusts a confirmation for that same server', async() => {
    // risk: irreversible side effect; a join must hit the scoped route and a mismatched confirmation must not mark another server joined
    const ok = new DiscoveryHarness(() => ({ status: 200, body: { serverId: 'srv.1~a_B', joined: true } }));
    expect(await ok.gateway.join('srv.1~a_B')).toEqual({ ok: true, serverId: 'srv.1~a_B' });
    expect(ok.calls).toEqual([{ method: 'POST', path: '/conversation-servers/srv.1~a_B/join', body: {} }]);
    expect(ok.notified).toBe(1);

    const mismatch = new DiscoveryHarness(() => ({ status: 200, body: { serverId: 'other', joined: true } }));
    expect(await mismatch.gateway.join('srv-1')).toEqual({ ok: false, reason: 'unavailable' });
    expect(mismatch.notified).toBe(0);

    const hidden = new DiscoveryHarness(() => ({ status: 404, body: { error: 'not_found' } }));
    expect(await hidden.gateway.join('srv-1')).toEqual({ ok: false, reason: 'invalid' });

    const blank = new DiscoveryHarness(() => ({ status: 200, body: { serverId: '', joined: true } }));
    expect(await blank.gateway.join('  ')).toEqual({ ok: false, reason: 'invalid' });
    expect(blank.calls).toEqual([]);
  });

  it('redeems a pasted invite link with only the parsed token, and never sends malformed input', async() => {
    // risk: security/join; the raw pasted link must not leave the device and bad links must not reach Cloud
    const harness = new DiscoveryHarness(() => ({ status: 200, body: { serverId: 'srv-9', joined: true } }));
    expect(await harness.gateway.redeemInvite(`https://sulla.chat/i/${TOKEN}`)).toEqual({ ok: true, serverId: 'srv-9' });
    expect(harness.calls).toEqual([{ method: 'POST', path: '/conversation-servers/invites/accept', body: { token: TOKEN } }]);

    expect(await harness.gateway.redeemInvite('https://evil.example/i/abc')).toEqual({ ok: false, reason: 'malformed' });
    expect(harness.calls).toHaveLength(1);
  });

  it('maps expired invites, signed-out sessions and outages to distinct reasons without echoing Cloud text', async() => {
    // risk: sign-in; the user must learn whether to re-sign in or get a new invite, and Cloud errors must not leak
    const expired = new DiscoveryHarness(() => ({ status: 404, body: { error: `bad ${TOKEN}` } }));
    expect(await expired.gateway.redeemInvite(TOKEN)).toEqual({ ok: false, reason: 'invalid' });
    const signedOut = new DiscoveryHarness(() => ({ status: 401, body: {} }));
    expect(await signedOut.gateway.redeemInvite(TOKEN)).toEqual({ ok: false, reason: 'not_signed_in' });
    const down = new DiscoveryHarness(() => ({ status: 500, body: {} }));
    expect(await down.gateway.join('srv-1')).toEqual({ ok: false, reason: 'unavailable' });
    expect(down.notified).toBe(0);
  });

  it('rejects padded, overlong and non-ASCII server ids at the IPC boundary and in the Cloud client without calling Cloud', async() => {
    // risk: data accuracy/security; a padded or smuggled id must never be trimmed into a join of a different server
    const harness = new DiscoveryHarness(() => ({ status: 200, body: { serverId: 'srv-1', joined: true } }));
    for (const serverId of MALFORMED_SERVER_IDS) {
      expect(await harness.ipc.invoke('conversation-servers:join', serverId)).toEqual({ ok: false, reason: 'invalid' });
      await expect(harness.client.join(serverId)).rejects.toMatchObject({ status: 400 });
      expect(await harness.gateway.join(serverId)).toEqual({ ok: false, reason: 'invalid' });
    }
    expect(await harness.ipc.invoke('conversation-servers:join', 42)).toEqual({ ok: false, reason: 'invalid' });
    expect(harness.calls).toEqual([]);
    expect(harness.notified).toBe(0);

    const longest = 'a'.repeat(200);
    const edge = new DiscoveryHarness(() => ({ status: 200, body: { serverId: longest, joined: true } }));
    expect(await edge.ipc.invoke('conversation-servers:join', longest)).toEqual({ ok: true, serverId: longest });
    expect(edge.calls).toHaveLength(1);
  });

  it('does not trust a Cloud confirmation whose server id is padded', async() => {
    // risk: data accuracy; a padded id in the reply must not be trimmed into a "joined" confirmation
    const harness = new DiscoveryHarness(() => ({ status: 200, body: { serverId: ' srv-1 ', joined: true } }));
    expect(await harness.ipc.invoke('conversation-servers:join', 'srv-1')).toEqual({ ok: false, reason: 'unavailable' });
    expect(harness.notified).toBe(0);
  });

  it('collapses concurrent join invokes for one server into a single POST', async() => {
    // risk: irreversible side effect; double clicks or repeated invokes must issue exactly one join request
    const held = new HeldReply();
    const harness = new DiscoveryHarness(() => held.promise);
    const first = harness.ipc.invoke('conversation-servers:join', 'srv-1');
    const second = harness.ipc.invoke('conversation-servers:join', 'srv-1');
    const third = harness.gateway.join('srv-1');
    const other = harness.ipc.invoke('conversation-servers:join', 'srv-2');
    await vi.waitFor(() => expect(harness.calls).toHaveLength(2));
    held.resolve({ status: 200, body: { serverId: 'srv-1', joined: true } });
    expect(await first).toEqual({ ok: true, serverId: 'srv-1' });
    expect(await second).toEqual({ ok: true, serverId: 'srv-1' });
    expect(await third).toEqual({ ok: true, serverId: 'srv-1' });
    await other;
    expect(harness.calls.filter(call => call.path === '/conversation-servers/srv-1/join')).toHaveLength(1);
    expect(harness.calls.filter(call => call.path === '/conversation-servers/srv-2/join')).toHaveLength(1);

    // The slot frees once settled: a later, deliberate join is a new request.
    await harness.ipc.invoke('conversation-servers:join', 'srv-1');
    expect(harness.calls.filter(call => call.path === '/conversation-servers/srv-1/join')).toHaveLength(2);
  });

  it('collapses concurrent invite redemptions of one token into a single POST', async() => {
    // risk: irreversible side effect; a pasted invite redeemed twice at once must reach Cloud once
    const held = new HeldReply();
    const harness = new DiscoveryHarness(() => held.promise);
    const first = harness.ipc.invoke('conversation-servers:accept-invite', TOKEN);
    const second = harness.gateway.redeemInvite(`https://sulla.chat/i/${TOKEN}`);
    await vi.waitFor(() => expect(harness.calls).toHaveLength(1));
    held.resolve({ status: 200, body: { serverId: 'srv-9', joined: true } });
    expect(await first).toEqual({ ok: true, serverId: 'srv-9' });
    expect(await second).toEqual({ ok: true, serverId: 'srv-9' });
    expect(harness.calls).toEqual([{ method: 'POST', path: '/conversation-servers/invites/accept', body: { token: TOKEN } }]);
    expect(harness.notified).toBe(1);
  });
});
