// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import { describe, expect, it, vi } from 'vitest';

vi.mock('electron', () => ({}));
vi.mock('@pkg/utils/logging', () => ({ default: { background: { log: vi.fn(), error: vi.fn(), warn: vi.fn(), info: vi.fn(), debug: vi.fn() } } }));

import type { IpcListener, IpcRegistrar } from './ipc/IpcController';
import { A2aCloudError, ConversationServersCloudClient } from './ConversationServersCloudClient';
import { OrgConversationsIpcController, type OrgConversationsBackend } from './orgConversationsIpc';

class InMemoryIpc implements IpcRegistrar {
  private readonly handlers = new Map<string, IpcListener>();

  handle(channel: string, listener: IpcListener): void { this.handlers.set(channel, listener); }

  async invoke(channel: string, input: unknown): Promise<unknown> {
    const handler = this.handlers.get(channel);
    if (!handler) throw new Error(`IPC handler not registered: ${channel}`);
    return handler({}, input);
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
