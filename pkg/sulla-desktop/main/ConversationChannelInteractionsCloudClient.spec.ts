// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import { describe, expect, it } from 'vitest';
import type { ConversationChannelCapabilities } from '../shared/conversationChannelContract';
import { ConversationChannelInteractionsCloudClient } from './ConversationChannelInteractionsCloudClient';

const scope = { serverId: 'server/1', channelId: 'channel 1' };
const orgScope = { orgId: 'org/1', ...scope };

function organizationResponse(overrides: Record<string, unknown> = {}): Response {
  return new Response(JSON.stringify({
    servers: [{ id: scope.serverId, orgId: orgScope.orgId, visibility: 'organization' }],
    conversationChannelThreads: true,
    conversationChannelReactions: true,
    conversationChannelPins: true,
    ...overrides,
  }), { status: 200 });
}

describe('ConversationChannelInteractionsCloudClient', () => {
  it('uses Cloud thread, reply, reaction, pin and full-message routes with scoped, encoded inputs', async () => {
    // risk: tenant isolation and irreversible message edits; routes and bodies must match the selected org/channel contract
    const calls: { method: string; path: string; body?: string }[] = [];
    const client = new ConversationChannelInteractionsCloudClient(async (method, path, init) => {
      calls.push({ method, path, body: init?.body as string | undefined });
      if (path === '/conversation-servers?scope=joined' || path.startsWith('/conversation-servers?orgId=')) return organizationResponse();
      if (path.includes('/thread?')) return new Response(JSON.stringify({ root: { id: 'root id' }, replies: [], hasMore: false, latestSeq: 12 }), { status: 200 });
      if (path.endsWith('/thread')) return new Response(JSON.stringify({ message: { id: 'reply 1' } }), { status: 201 });
      if (path.endsWith('/reactions')) return new Response(JSON.stringify({ reactions: [{ emoji: '👍', count: 1, reactedByMe: true }] }), { status: 200 });
      if (path.endsWith('/pin')) return new Response(JSON.stringify({ pinnedAt: '2026-11-28T15:00:00Z' }), { status: 200 });
      if (path.includes('/messages?')) return new Response(JSON.stringify({ messages: [{ id: 'm1', seq: 7 }], hasMore: true, latestSeq: 9 }), { status: 200 });
      return new Response('{}', { status: 200 });
    });

    await client.listThread({ ...scope, rootId: 'root id', cursor: { before: 8, limit: 50 } });
    await client.postReply({ ...scope, rootId: 'root id', body: 'hello' });
    await client.addReaction({ ...scope, messageId: 'message/1', emoji: '👍' });
    await client.removeReaction({ ...scope, messageId: 'message/1', emoji: '👍' });
    await client.pin({ ...scope, messageId: 'message/1' });
    await client.unpin({ ...scope, messageId: 'message/1' });
    await client.messagesFull({ ...orgScope, before: 12, limit: 150 });

    const apiCalls = calls.filter((call) => call.path !== '/conversation-servers?scope=joined' && !call.path.startsWith('/conversation-servers?orgId='));
    expect(apiCalls.map(({ method, path }) => [method, path])).toEqual([
      ['GET', '/conversation-servers/server%2F1/channels/channel%201/messages/root%20id/thread?before=8&limit=50'],
      ['POST', '/conversation-servers/server%2F1/channels/channel%201/messages/root%20id/thread'],
      ['PUT', '/conversation-servers/server%2F1/channels/channel%201/messages/message%2F1/reactions'],
      ['DELETE', '/conversation-servers/server%2F1/channels/channel%201/messages/message%2F1/reactions'],
      ['PUT', '/conversation-servers/server%2F1/channels/channel%201/messages/message%2F1/pin'],
      ['DELETE', '/conversation-servers/server%2F1/channels/channel%201/messages/message%2F1/pin'],
      ['GET', '/conversation-servers/server%2F1/channels/channel%201/messages?before=12&limit=100'],
    ]);
    expect(JSON.parse(apiCalls[1].body ?? 'null')).toEqual({ body: 'hello' });
    expect(JSON.parse(apiCalls[2].body ?? 'null')).toEqual({ emoji: '👍' });
    expect(JSON.parse(apiCalls[3].body ?? 'null')).toEqual({ emoji: '👍' });
    expect(apiCalls[4].body).toBeUndefined();
    expect(apiCalls[5].body).toBeUndefined();
    expect(calls.filter((call) => call.path.startsWith('/conversation-servers?orgId=')).map((call) => call.path)).toEqual(['/conversation-servers?orgId=org%2F1']);
    expect(calls.filter((call) => call.path === '/conversation-servers?scope=joined')).toHaveLength(6);
  });

  it('reports disabled capabilities without sending a mutation request', async () => {
    // risk: unsupported endpoint; a disabled capability must not trigger a write or leak a raw endpoint error
    const calls: string[] = [];
    const client = new ConversationChannelInteractionsCloudClient(async (_method, path) => {
      calls.push(path);
      return organizationResponse({ conversationChannelPins: false });
    });

    await expect(client.pin({ ...scope, messageId: 'm1' })).resolves.toEqual({ supported: false, capability: 'conversationChannelPins' });
    expect(calls).toEqual(['/conversation-servers?scope=joined']);
  });

  it('gates threads and reactions on their own deployment capability flags', async () => {
    // risk: unsupported capabilities; disabled endpoints must return a typed unsupported result without a mutation request
    const cases: { capability: keyof ConversationChannelCapabilities; invoke: (client: ConversationChannelInteractionsCloudClient) => Promise<unknown> }[] = [
      { capability: 'conversationChannelThreads', invoke: (client) => client.listThread({ ...scope, rootId: 'root-1' }) },
      { capability: 'conversationChannelReactions', invoke: (client) => client.addReaction({ ...scope, messageId: 'm1', emoji: '👍' }) },
    ];
    for (const item of cases) {
      const calls: string[] = [];
      const flags: ConversationChannelCapabilities = {
        conversationChannelThreads: true,
        conversationChannelReactions: true,
        conversationChannelPins: true,
      };
      flags[item.capability] = false;
      const client = new ConversationChannelInteractionsCloudClient(async (_method, path) => {
        calls.push(path);
        return new Response(JSON.stringify(flags), { status: 200 });
      });

      await expect(item.invoke(client)).resolves.toEqual({ supported: false, capability: item.capability });
      expect(calls).toEqual(['/conversation-servers?scope=joined']);
    }
  });

  it('rejects a server outside the requested org before any channel request', async () => {
    // risk: tenant isolation; selecting another org's server must never expose its messages
    const calls: string[] = [];
    const client = new ConversationChannelInteractionsCloudClient(async (_method, path) => {
      calls.push(path);
      return organizationResponse({ servers: [{ id: 'server-other', orgId: 'org-other', visibility: 'organization' }] });
    });

    await expect(client.messagesFull({ ...orgScope })).rejects.toThrow('not available in the selected organization');
    expect(calls).toEqual(['/conversation-servers?orgId=org%2F1']);
  });

  it('sanitizes failed Cloud responses instead of exposing response bodies', async () => {
    // risk: data privacy; transport/server details in an error body must not cross into renderer exceptions
    const client = new ConversationChannelInteractionsCloudClient(async () => new Response('{"error":"private backend detail"}', { status: 403 }));
    await expect(client.capabilities(orgScope.orgId)).rejects.toThrow('Conversation channel interactions unavailable (403)');
  });
});
