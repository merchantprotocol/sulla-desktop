// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import { describe, expect, it, vi } from 'vitest';

vi.mock('electron', () => ({}));
vi.mock('@pkg/utils/logging', () => ({ default: { background: { log: vi.fn(), error: vi.fn(), warn: vi.fn(), info: vi.fn(), debug: vi.fn() } } }));

import type { IpcListener, IpcRegistrar } from './ipc/IpcController';
import { A2aCloudError, ConversationServersCloudClient } from './ConversationServersCloudClient';
import { OrgConversationsIpcController, type OrgConversationsBackend } from './orgConversationsIpc';
import { ConversationInboxLiveEventBridge, type ConversationInboxLiveEventSender } from './cloud/ConversationInboxLiveEventBridge';

class InMemoryIpc implements IpcRegistrar {
  private readonly handlers = new Map<string, IpcListener>();

  handle(channel: string, listener: IpcListener): void { this.handlers.set(channel, listener); }

  async invoke(channel: string, input: unknown, event: unknown = {}): Promise<unknown> {
    const handler = this.handlers.get(channel);
    if (!handler) throw new Error(`IPC handler not registered: ${channel}`);
    return handler(event, input);
  }
}

const register = (cloud: ConversationServersCloudClient): InMemoryIpc => {
  const ipc = new InMemoryIpc();
  new OrgConversationsIpcController(ipc, () => ({} as OrgConversationsBackend), undefined, undefined, cloud).register();
  return ipc;
};

describe('OrgConversationsIpcController conversation-servers:channel-agents', () => {
  it('returns the roster for exactly the requested server and channel', async () => {
    // risk: tenant isolation and data accuracy; the renderer must receive only the roster for the requested server and channel
    const requests: Array<{ method: string; path: string }> = [];
    const roster = [{
      registrationId: 'registration-1', localAgentId: 'writer', displayName: 'Writer', ownerUserId: 'owner-1',
      ownerDisplayName: 'Owner Name', deviceId: 'device-1', deviceLabel: 'Work Mac', isSelfDevice: false,
    }];
    const ipc = register(new ConversationServersCloudClient(
      async(method, path) => {
        requests.push({ method, path });
        return new Response(JSON.stringify({ agents: roster }), { status: 200 });
      },
      async() => 'desktop-test-device',
    ));

    await expect(ipc.invoke('conversation-servers:channel-agents', { serverId: 'server/one', channelId: 'channel two' })).resolves.toEqual(roster);
    expect(requests).toEqual([{ method: 'GET', path: '/conversation-servers/server%2Fone/channels/channel%20two/agents' }]);
  });

  it('rejects when Cloud refuses the roster instead of reporting an empty channel', async () => {
    // risk: permissions; a 401 must surface as an expired session, never as "no agents"
    const ipc = register(new ConversationServersCloudClient(
      async() => new Response(JSON.stringify({ error: 'unauthorized' }), { status: 401 }),
      async() => 'desktop-test-device',
    ));

    const result = ipc.invoke('conversation-servers:channel-agents', { serverId: 's', channelId: 'c' });
    await expect(result).rejects.toBeInstanceOf(A2aCloudError);
    await expect(result).rejects.toMatchObject({ code: 'session_expired' });
  });

  it.each([
    ['nothing', undefined],
    ['null', null],
    ['a bare string', 'server-1'],
    ['an array', ['s', 'c']],
    ['a missing channelId', { serverId: 's' }],
    ['an empty serverId', { serverId: '', channelId: 'c' }],
    ['a whitespace-only channelId', { serverId: 's', channelId: '   ' }],
    ['padded ids', { serverId: ' s', channelId: 'c' }],
    ['a non-string id', { serverId: 42, channelId: 'c' }],
    ['an oversized id', { serverId: 's'.repeat(129), channelId: 'c' }],
    ['a control character', { serverId: 's', channelId: 'c\nX-Injected: 1' }],
  ])('rejects %s before calling Cloud', async(_label, payload) => {
    // risk: tenant isolation; a malformed renderer payload must never become a Cloud request
    const requests: string[] = [];
    const ipc = register(new ConversationServersCloudClient(
      async(_method, path) => {
        requests.push(path);
        return new Response(JSON.stringify({ agents: [] }), { status: 200 });
      },
      async() => 'desktop-test-device',
    ));

    await expect(ipc.invoke('conversation-servers:channel-agents', payload)).rejects.toBeInstanceOf(TypeError);
    expect(requests).toEqual([]);
  });
});

describe('OrgConversationsIpcController conversation-servers:list', () => {
  it('fills the rail with joined public servers only, and an organization server by orgId', async () => {
    // risk: membership; the rail's public section must come from scope=joined, never the Discover browse list
    const requests: string[] = [];
    const ipc = register(new ConversationServersCloudClient(
      async(method, path) => {
        requests.push(`${method} ${path}`);
        if (path === '/conversation-servers?orgId=org-1') return new Response(JSON.stringify({ servers: [{ id: 'org-srv', visibility: 'organization', orgId: 'org-1' }] }), { status: 200 });
        if (path === '/conversation-servers?scope=joined') return new Response(JSON.stringify({ servers: [{ id: 'mine', visibility: 'public', joined: true }] }), { status: 200 });
        return new Response(JSON.stringify({ servers: [{ id: 'listed', visibility: 'public', joined: false }] }), { status: 200 });
      },
      async() => 'desktop-test-device',
    ));

    expect(((await ipc.invoke('conversation-servers:list', undefined)) as { id: string }[]).map(server => server.id)).toEqual(['mine']);
    expect(((await ipc.invoke('conversation-servers:list', 'org-1')) as { id: string }[]).map(server => server.id)).toEqual(['org-srv']);
    expect(requests).toEqual(['GET /conversation-servers?scope=joined', 'GET /conversation-servers?orgId=org-1']);
  });
});

describe('OrgConversationsIpcController server profile channels', () => {
  const profileIpc = () => {
    const calls: Array<{ kind: 'create' | 'update'; input: unknown }> = [];
    const profiles = {
      profileSupport: async() => 'supported' as const,
      create:         async(input: unknown) => { calls.push({ kind: 'create', input }); return { server: { id: 'srv' }, profile: 'saved' as const }; },
      update:         async(input: unknown) => { calls.push({ kind: 'update', input }); return { ok: true as const, profile: { name: 'R', description: '', agentPolicy: 'off' as const, a2aEnabled: true } }; },
    };
    const ipc = new InMemoryIpc();
    new OrgConversationsIpcController(ipc, () => ({} as OrgConversationsBackend), undefined, undefined, undefined, undefined, undefined, undefined, profiles).register();
    return { ipc, calls };
  };

  it('validates the create payload at the IPC boundary before anything reaches Cloud', async() => {
    // risk: permissions; a renderer must not inject ownerUserId/orgId or over-limit text into a public create
    const { ipc, calls } = profileIpc();
    await expect(ipc.invoke('conversation-servers:create', { name: 'R', visibility: 'public', description: '', category: null, discovery: 'invite_only', agentPolicy: 'off', a2aEnabled: false, ownerUserId: 'victim' })).rejects.toThrow('Check the server details');
    await expect(ipc.invoke('conversation-servers:create', { name: 'x'.repeat(81), visibility: 'organization', orgId: 'org-1' })).rejects.toThrow();
    expect(calls).toEqual([]);

    await ipc.invoke('conversation-servers:create', { name: ' R ', visibility: 'public', description: 'd', category: 'creators', discovery: 'listed', agentPolicy: 'free', a2aEnabled: true });
    expect(calls).toEqual([{ kind: 'create', input: { name: 'R', visibility: 'public', description: 'd', category: 'creators', discovery: 'listed', agentPolicy: 'free', a2aEnabled: true } }]);
  });

  it('refuses a malformed profile update without calling Cloud and forwards a valid one', async() => {
    // risk: permissions/data integrity; only whitelisted profile fields for a well-formed server id are ever patched
    const { ipc, calls } = profileIpc();
    await expect(ipc.invoke('conversation-servers:update-profile', { serverId: 'srv-1', changes: { ownerUserId: 'me' } })).resolves.toEqual({ ok: false, code: 'invalid' });
    await expect(ipc.invoke('conversation-servers:update-profile', { serverId: 'srv-1', changes: { agentPolicy: 'free' }, role: 'owner' })).resolves.toEqual({ ok: false, code: 'invalid' });
    expect(calls).toEqual([]);

    await expect(ipc.invoke('conversation-servers:update-profile', { serverId: 'srv-1', changes: { agentPolicy: 'free' } })).resolves.toMatchObject({ ok: true });
    expect(calls).toEqual([{ kind: 'update', input: { serverId: 'srv-1', changes: { agentPolicy: 'free' } } }]);
    await expect(ipc.invoke('conversation-servers:profile-support', undefined)).resolves.toEqual({ supported: true, status: 'supported' });
  });
});

describe('OrgConversationsIpcController organization inbox catch-up', () => {
  it.each([
    { eventOrg: 'org-synthetic-a', expectedCatchUp: true },
    { eventOrg: 'org-synthetic-b', expectedCatchUp: false },
  ])('returns a catch-up bit only for a matching event observed before authorized subscription', async({ eventOrg, expectedCatchUp }) => {
    // risk: data accuracy and tenant isolation; only matching-org events may schedule a renderer inbox catch-up
    let resolveInbox!: (value: { membership: { orgId: string; name: string }; messages: { data: unknown }[] }) => void;
    const inboxResponse = new Promise<{ membership: { orgId: string; name: string }; messages: { data: unknown }[] }>(resolve => { resolveInbox = resolve; });
    const bridge = new ConversationInboxLiveEventBridge();
    const backend = {
      loadOrgInboxMessages: vi.fn(async() => {
        const snapshot = await inboxResponse;
        // Model a LiveEvents arrival after the remote snapshot exists but before the IPC handler binds this sender.
        bridge.dispatch({ topic: 'conversations', type: 'changed', orgId: eventOrg });
        return snapshot;
      }),
    } as unknown as OrgConversationsBackend;
    const sender: ConversationInboxLiveEventSender = {
      isDestroyed: () => false,
      send: vi.fn(),
      once: vi.fn(),
      removeListener: vi.fn(),
    };
    const ipc = new InMemoryIpc();
    new OrgConversationsIpcController(ipc, () => backend, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, bridge).register();

    const read = ipc.invoke('org-conversations:inbox', 'org-synthetic-request', { sender });
    await vi.waitFor(() => expect(backend.loadOrgInboxMessages).toHaveBeenCalledWith('org-synthetic-request'));
    resolveInbox({ membership: { orgId: 'org-synthetic-a', name: 'Synthetic A' }, messages: [{ data: { messageId: 'message-synthetic' } }] });

    await expect(read).resolves.toEqual({
      membership: { orgId: 'org-synthetic-a', name: 'Synthetic A' },
      messages: [{ messageId: 'message-synthetic' }],
      refreshAfterRead: expectedCatchUp,
    });
    expect(sender.send).not.toHaveBeenCalled();
  });
});

describe('OrgConversationsIpcController organization inbox authorization revocation', () => {
  it.each([
    ['a membership denial', () => Object.assign(new Error('synthetic membership denial'), { name: 'OrgMembershipRequiredError' }), true],
    ['HTTP 401', () => new Error('Cloud org messaging request failed (401)'), true],
    ['HTTP 403', () => new Error('Server org messaging request failed (403)'), true],
    ['an organization-membership HTTP 403', () => new Error('Could not list Sulla Cloud organizations (403)'), true],
    ['HTTP 503', () => new Error('Cloud org messaging request failed (503)'), false],
    ['a transient network failure', () => new Error('synthetic network outage'), false],
  ] as const)('revokes the denied org subscription only for %s and can bind it again after recovery', async(_label, makeFailure, shouldRevoke) => {
    // risk: permissions and reliability; authorization denial must stop stale live delivery without treating outages as loss of access
    let failure: Error | undefined;
    const backend = {
      loadOrgInboxMessages: vi.fn(async() => {
        if (failure) throw failure;
        return { membership: { orgId: 'org-synthetic-a', name: 'Synthetic A' }, messages: [] };
      }),
    } as unknown as OrgConversationsBackend;
    const bridge = new ConversationInboxLiveEventBridge();
    const sender: ConversationInboxLiveEventSender = {
      isDestroyed: () => false,
      send: vi.fn(),
      once: vi.fn(),
      removeListener: vi.fn(),
    };
    const ipc = new InMemoryIpc();
    new OrgConversationsIpcController(ipc, () => backend, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, bridge).register();

    await ipc.invoke('org-conversations:inbox', 'org-synthetic-a', { sender });
    failure = makeFailure();
    await expect(ipc.invoke('org-conversations:inbox', 'org-synthetic-a', { sender })).rejects.toBe(failure);

    bridge.dispatch({ topic: 'conversations', type: 'changed', orgId: 'org-synthetic-a' });
    expect(sender.send).toHaveBeenCalledTimes(shouldRevoke ? 0 : 1);

    failure = undefined;
    await ipc.invoke('org-conversations:inbox', 'org-synthetic-a', { sender });
    bridge.dispatch({ topic: 'conversations', type: 'changed', orgId: 'org-synthetic-a' });
    expect(sender.send).toHaveBeenCalledTimes(shouldRevoke ? 1 : 2);
  });
});
