// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import { describe, expect, expectTypeOf, it } from 'vitest';
import type { IpcMainInvokeEvents } from '../typings/electron-ipc';
import type {
  ConversationChannelCapabilities,
  ConversationChannelInteractionResult,
  ConversationChannelMessagesPage,
  ConversationChannelMessagesRequest,
  ConversationChannelPinRequest,
  ConversationChannelPinResult,
  ConversationChannelPostReplyResult,
  ConversationChannelReactionRequest,
  ConversationChannelReactionResult,
  ConversationChannelReplyRequest,
  ConversationChannelThreadPage,
  ConversationChannelThreadRequest,
} from '../shared/conversationChannelContract';
import { ConversationChannelInteractionsCloudClient } from './ConversationChannelInteractionsCloudClient';

const scope = { serverId: 'server/1', channelId: 'channel 1' };
const orgScope = { orgId: 'org/1', ...scope };

function joinedServerResponse(overrides: Record<string, unknown> = {}): Response {
  return new Response(JSON.stringify({
    servers: [{
      id: 'public-server', name: 'Public server', visibility: 'public', ownerUserId: 'owner-1',
      notificationDefault: 'all', discovery: 'unlisted', createdAt: '2026-11-28T15:00:00Z', joined: true,
    }],
    conversationServerPolicies: true,
    conversationChannelThreads: true,
    conversationChannelReactions: true,
    conversationChannelPins: true,
    ...overrides,
  }), { status: 200 });
}

function organizationServerResponse(
  overrides: Record<string, unknown> = {},
  orgId = orgScope.orgId,
  serverId = scope.serverId,
): Response {
  return new Response(JSON.stringify({
    servers: [{
      id: serverId, name: 'Organization server', visibility: 'organization', ownerUserId: 'owner-1',
      notificationDefault: 'all', orgId, createdAt: '2026-11-28T15:00:00Z',
    }],
    conversationChannelThreads: true,
    conversationChannelReactions: true,
    conversationChannelPins: true,
    ...overrides,
  }), { status: 200 });
}

describe('ConversationChannelInteractionsCloudClient', () => {
  it('types all org-channel IPC request and result shapes from the shared contract', () => {
    // risk: renderer invocation safety; all registered org-channel IPC names must remain typed end to end
    expectTypeOf<Parameters<IpcMainInvokeEvents['conversation-servers:capabilities']>>().toEqualTypeOf<[string]>();
    expectTypeOf<ReturnType<IpcMainInvokeEvents['conversation-servers:capabilities']>>().toEqualTypeOf<ConversationChannelCapabilities>();
    expectTypeOf<Parameters<IpcMainInvokeEvents['conversation-servers:messages-full']>>().toEqualTypeOf<[ConversationChannelMessagesRequest]>();
    expectTypeOf<ReturnType<IpcMainInvokeEvents['conversation-servers:messages-full']>>().toEqualTypeOf<ConversationChannelMessagesPage>();
    expectTypeOf<Parameters<IpcMainInvokeEvents['conversation-servers:thread']>>().toEqualTypeOf<[ConversationChannelThreadRequest]>();
    expectTypeOf<ReturnType<IpcMainInvokeEvents['conversation-servers:thread']>>().toEqualTypeOf<ConversationChannelInteractionResult<ConversationChannelThreadPage>>();
    expectTypeOf<Parameters<IpcMainInvokeEvents['conversation-servers:reply']>>().toEqualTypeOf<[ConversationChannelReplyRequest]>();
    expectTypeOf<ReturnType<IpcMainInvokeEvents['conversation-servers:reply']>>().toEqualTypeOf<ConversationChannelInteractionResult<ConversationChannelPostReplyResult>>();
    expectTypeOf<Parameters<IpcMainInvokeEvents['conversation-servers:add-reaction']>>().toEqualTypeOf<[ConversationChannelReactionRequest]>();
    expectTypeOf<ReturnType<IpcMainInvokeEvents['conversation-servers:add-reaction']>>().toEqualTypeOf<ConversationChannelInteractionResult<ConversationChannelReactionResult>>();
    expectTypeOf<Parameters<IpcMainInvokeEvents['conversation-servers:remove-reaction']>>().toEqualTypeOf<[ConversationChannelReactionRequest]>();
    expectTypeOf<ReturnType<IpcMainInvokeEvents['conversation-servers:remove-reaction']>>().toEqualTypeOf<ConversationChannelInteractionResult<ConversationChannelReactionResult>>();
    expectTypeOf<Parameters<IpcMainInvokeEvents['conversation-servers:pin']>>().toEqualTypeOf<[ConversationChannelPinRequest]>();
    expectTypeOf<ReturnType<IpcMainInvokeEvents['conversation-servers:pin']>>().toEqualTypeOf<ConversationChannelInteractionResult<ConversationChannelPinResult>>();
    expectTypeOf<Parameters<IpcMainInvokeEvents['conversation-servers:unpin']>>().toEqualTypeOf<[ConversationChannelPinRequest]>();
    expectTypeOf<ReturnType<IpcMainInvokeEvents['conversation-servers:unpin']>>().toEqualTypeOf<ConversationChannelInteractionResult<ConversationChannelPinResult>>();
  });

  it('uses Cloud thread, reply, reaction, pin and full-message routes with scoped, encoded inputs', async () => {
    // risk: tenant isolation and irreversible message edits; routes and bodies must match the selected org/channel contract
    const calls: { method: string; path: string; body?: string }[] = [];
    const client = new ConversationChannelInteractionsCloudClient(async (method, path, init) => {
      calls.push({ method, path, body: init?.body as string | undefined });
      if (path === '/conversation-servers?scope=joined') return joinedServerResponse();
      if (path.startsWith('/conversation-servers?orgId=')) return organizationServerResponse();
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
    await expect(client.messagesFull({ ...orgScope, before: 12, limit: 150 })).resolves.toEqual({
      messages: [{ id: 'm1', seq: 7 }], hasMore: true, latestSeq: 9,
    });
    await expect(client.capabilities(orgScope.orgId)).resolves.toEqual({
      conversationChannelThreads: true,
      conversationChannelReactions: true,
      conversationChannelPins: true,
    });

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
    expect(calls.filter((call) => call.path === '/conversation-servers?scope=joined')).toHaveLength(1);
  });

  it('reports disabled capabilities without sending a mutation request', async () => {
    // risk: unsupported endpoint; a disabled capability must not trigger a write or leak a raw endpoint error
    const calls: string[] = [];
    const client = new ConversationChannelInteractionsCloudClient(async (_method, path) => {
      calls.push(path);
      return joinedServerResponse({ conversationChannelPins: false });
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
        return joinedServerResponse({ ...flags });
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
      return path.startsWith('/conversation-servers?orgId=') ? organizationServerResponse() : new Response('{}', { status: 200 });
    });

    await expect(client.messagesFull({ ...orgScope, serverId: 'server-from-another-org' })).rejects.toThrow('not available in the selected organization');
    expect(calls).toEqual(['/conversation-servers?orgId=org%2F1']);
  });

  it('keeps cached organization server lists isolated by orgId', async () => {
    // risk: tenant isolation; a lookup cached for one org must never authorize or block another org's server
    const calls: string[] = [];
    const secondOrgScope = { orgId: 'org/2', serverId: 'server/2', channelId: 'channel 2' };
    const client = new ConversationChannelInteractionsCloudClient(async (_method, path) => {
      calls.push(path);
      if (path.startsWith('/conversation-servers?orgId=')) {
        const requestedOrg = new URL(path, 'https://cloud.test').searchParams.get('orgId') ?? '';
        const serverId = requestedOrg === orgScope.orgId ? scope.serverId : secondOrgScope.serverId;
        return organizationServerResponse({}, requestedOrg, serverId);
      }
      return new Response(JSON.stringify({ messages: [] }), { status: 200 });
    });

    await Promise.all([
      client.messagesFull(orgScope),
      client.messagesFull(secondOrgScope),
    ]);

    expect(calls.filter((path) => path.startsWith('/conversation-servers?orgId='))).toEqual([
      '/conversation-servers?orgId=org%2F1',
      '/conversation-servers?orgId=org%2F2',
    ]);
  });

  it('shares one org server lookup across capabilities and org-scoped interactions for 60 seconds', async () => {
    // risk: tenant isolation and availability; organization checks and capability reads must share only that org's cached response
    let now = 100;
    const calls: string[] = [];
    const client = new ConversationChannelInteractionsCloudClient(async (_method, path) => {
      calls.push(path);
      if (path.startsWith('/conversation-servers?orgId=')) return organizationServerResponse();
      return new Response('{}', { status: 200 });
    }, () => now);

    await Promise.all([
      client.capabilities(orgScope.orgId),
      client.messagesFull(orgScope),
      client.listThread({ ...orgScope, rootId: 'root-1' }),
    ]);
    now += 59_999;
    await client.messagesFull(orgScope);
    expect(calls.filter((path) => path.startsWith('/conversation-servers?orgId='))).toEqual([
      '/conversation-servers?orgId=org%2F1',
    ]);

    now += 1;
    await client.capabilities(orgScope.orgId);
    expect(calls.filter((path) => path.startsWith('/conversation-servers?orgId='))).toEqual([
      '/conversation-servers?orgId=org%2F1',
      '/conversation-servers?orgId=org%2F1',
    ]);
  });

  it('retries a failed org server lookup instead of caching its rejection', async () => {
    // risk: availability and tenant isolation; transient org-list failures must not become a cached denial
    let orgLookups = 0;
    const client = new ConversationChannelInteractionsCloudClient(async (_method, path) => {
      if (path.startsWith('/conversation-servers?orgId=')) {
        orgLookups += 1;
        if (orgLookups === 1) return new Response('{}', { status: 503 });
        return organizationServerResponse();
      }
      return new Response(JSON.stringify({ messages: [{ id: 'm1' }] }), { status: 200 });
    });

    await expect(client.messagesFull(orgScope)).rejects.toThrow('unavailable (503)');
    await expect(client.messagesFull(orgScope)).resolves.toEqual({ messages: [{ id: 'm1' }] });
    expect(orgLookups).toBe(2);
  });

  it('rejects null input objects with clear Errors instead of dereference TypeErrors', async () => {
    // risk: malformed IPC input; every public object-input method must fail closed with a useful error
    const client = new ConversationChannelInteractionsCloudClient();
    const calls: (() => Promise<unknown>)[] = [
      () => client.messagesFull(null as never),
      () => client.listThread(null as never),
      () => client.postReply(null as never),
      () => client.addReaction(null as never),
      () => client.removeReaction(null as never),
      () => client.pin(null as never),
      () => client.unpin(null as never),
    ];

    for (const call of calls) {
      await expect(call()).rejects.toThrow('Conversation channel input must be a non-null object.');
    }
    await expect(client.capabilities(null as never)).rejects.toThrow('Select an organization.');
  });

  it('treats a null cursor as an empty page request and rejects fractional limits before fetching', async () => {
    // risk: request correctness; malformed pagination must not throw a TypeError or reach Cloud
    const calls: string[] = [];
    const client = new ConversationChannelInteractionsCloudClient(async (_method, path) => {
      calls.push(path);
      return path === '/conversation-servers?scope=joined' ? joinedServerResponse() : new Response('{}', { status: 200 });
    });

    await client.listThread({ ...scope, rootId: 'root-1', cursor: null as never });
    expect(calls[calls.length - 1]).toBe('/conversation-servers/server%2F1/channels/channel%201/messages/root-1/thread?limit=100');
    calls.splice(0);
    await expect(client.listThread({ ...scope, rootId: 'root-1', cursor: { limit: 1.5 } })).rejects.toThrow('Invalid message limit.');
    expect(calls).toEqual([]);
    await client.listThread({ ...scope, rootId: 'root-1', cursor: { limit: 0 } });
    expect(calls[calls.length - 1]).toBe('/conversation-servers/server%2F1/channels/channel%201/messages/root-1/thread?limit=1');
  });

  it('shares joined server/capability data for 60 seconds and clears failed lookups', async () => {
    // risk: availability and latency; a burst of channel actions must not fetch the server list once per request
    let now = 100;
    const calls: string[] = [];
    const client = new ConversationChannelInteractionsCloudClient(async (_method, path) => {
      calls.push(path);
      return path === '/conversation-servers?scope=joined' ? joinedServerResponse() : new Response('{}', { status: 200 });
    }, () => now);

    await Promise.all([
      client.listThread({ ...scope, rootId: 'root-1' }),
      client.addReaction({ ...scope, messageId: 'message-1', emoji: '👍' }),
      client.pin({ ...scope, messageId: 'message-1' }),
    ]);
    now += 59_999;
    await client.unpin({ ...scope, messageId: 'message-1' });
    expect(calls.filter((path) => path === '/conversation-servers?scope=joined')).toHaveLength(1);

    now += 1;
    await client.removeReaction({ ...scope, messageId: 'message-1', emoji: '👍' });
    expect(calls.filter((path) => path === '/conversation-servers?scope=joined')).toHaveLength(2);

    let failedLookups = 0;
    const retryingClient = new ConversationChannelInteractionsCloudClient(async (_method, path) => {
      if (path === '/conversation-servers?scope=joined' && failedLookups++ === 0) return new Response('{}', { status: 503 });
      return path === '/conversation-servers?scope=joined' ? joinedServerResponse() : new Response('{}', { status: 200 });
    });
    await expect(retryingClient.pin({ ...scope, messageId: 'message-1' })).rejects.toThrow('unavailable (503)');
    await expect(retryingClient.pin({ ...scope, messageId: 'message-1' })).resolves.toMatchObject({ supported: true });
    expect(failedLookups).toBe(2);
  });

  it('sanitizes failed Cloud responses instead of exposing response bodies', async () => {
    // risk: data privacy; transport/server details in an error body must not cross into renderer exceptions
    const client = new ConversationChannelInteractionsCloudClient(async () => new Response('{"error":"private backend detail"}', { status: 403 }));
    await expect(client.capabilities(orgScope.orgId)).rejects.toThrow('Conversation channel interactions unavailable (403)');
  });
});
