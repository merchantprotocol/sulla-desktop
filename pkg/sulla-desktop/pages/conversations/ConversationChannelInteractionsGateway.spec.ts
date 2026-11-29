// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import { describe, expect, it } from 'vitest';
import type { IpcListener, IpcRegistrar } from '../../main/ipc/IpcController';
import { ConversationChannelInteractionsCloudClient } from '../../main/ConversationChannelInteractionsCloudClient';
import { OrgConversationsIpcController, type OrgConversationsBackend } from '../../main/orgConversationsIpc';
import { ConversationChannelInteractionsGateway, type ConversationChannelIpcClient } from './ConversationChannelInteractionsGateway';
import { ConversationChannelMessageNormalizer } from './ConversationChannelMessageNormalizer';

const scope = { serverId: 'server-1', channelId: 'channel-1' };
const messageScope = { orgId: 'org-1', ...scope };
const root = { id: 'root-1', seq: 1, serverId: scope.serverId, channelId: scope.channelId, authorUserId: 'user-1', authorAgentId: null, kind: 'text', body: 'root', createdAt: '2026-11-28T15:00:00Z', threadRootId: null, replyCount: 1, reactions: [], pinnedAt: null };
const reply = { id: 'reply-1', seq: 2, serverId: scope.serverId, channelId: scope.channelId, authorUserId: 'user-1', authorAgentId: null, kind: 'text', body: 'reply', createdAt: '2026-11-28T15:01:00Z', threadRootId: 'root-1', replyCount: 0, reactions: [{ emoji: '👍', count: 1, reactedByMe: true }], pinnedAt: null };

class InMemoryIpc implements IpcRegistrar {
  private readonly handlers = new Map<string, IpcListener>();

  handle(channel: string, listener: IpcListener): void { this.handlers.set(channel, listener); }

  async invoke(channel: string, input: unknown): Promise<unknown> {
    const handler = this.handlers.get(channel);
    if (!handler) throw new Error(`IPC handler not registered: ${channel}`);
    return handler({}, input);
  }
}

describe('ConversationChannelInteractionsGateway', () => {
  it('routes Cloud channel interactions and full-message reads through IPC and normalizes their payloads', async () => {
    // risk: tenant isolation and data accuracy; renderer IPC must reach the scoped Cloud routes and preserve complete channel metadata
    const requests: { method: string; path: string; body?: string }[] = [];
    const cloud = new ConversationChannelInteractionsCloudClient(async (method, path, init) => {
      requests.push({ method, path, body: init?.body as string | undefined });
      if (path === '/conversation-servers?scope=joined') {
        return new Response(JSON.stringify({
          servers: [{
            id: 'public-server', name: 'Public server', visibility: 'public', ownerUserId: 'owner-1',
            notificationDefault: 'all', discovery: 'unlisted', createdAt: '2026-11-28T15:00:00Z', joined: true,
          }],
          conversationServerPolicies: true,
          conversationChannelThreads: true,
          conversationChannelReactions: true,
          conversationChannelPins: true,
        }), { status: 200 });
      }
      if (path === '/conversation-servers?orgId=org-1') {
        return new Response(JSON.stringify({
          servers: [{
            id: scope.serverId, name: 'Organization server', orgId: messageScope.orgId, visibility: 'organization',
            ownerUserId: 'owner-1', notificationDefault: 'all', createdAt: '2026-11-28T15:00:00Z',
          }],
          conversationChannelThreads: true,
          conversationChannelReactions: true,
          conversationChannelPins: true,
        }), { status: 200 });
      }
      if (path.includes('/root-1/thread?')) return new Response(JSON.stringify({ root, replies: [reply], hasMore: true, latestSeq: 2 }), { status: 200 });
      if (path.endsWith('/thread')) return new Response(JSON.stringify({ message: reply }), { status: 201 });
      if (path.endsWith('/reactions')) return new Response(JSON.stringify({ reactions: [{ emoji: '👍', count: method === 'PUT' ? 2 : 1, reactedByMe: method === 'PUT' }] }), { status: 200 });
      if (path.endsWith('/pin')) return new Response(JSON.stringify({ pinnedAt: method === 'PUT' ? '2026-11-28T15:00:00Z' : null }), { status: 200 });
      if (path.includes('/messages?')) return new Response(JSON.stringify({ messages: [reply], hasMore: true, latestSeq: 2 }), { status: 200 });
      return new Response('{}', { status: 200 });
    });
    const ipc = new InMemoryIpc();
    const controller = new OrgConversationsIpcController(ipc, () => ({} as OrgConversationsBackend), undefined, undefined, undefined, cloud);
    controller.register();
    const gateway = new ConversationChannelInteractionsGateway(ipc as ConversationChannelIpcClient, new ConversationChannelMessageNormalizer());

    const capabilities = await gateway.capabilities(messageScope.orgId);
    const thread = await gateway.listThread({ ...scope, rootId: 'root-1', cursor: { after: 1, limit: 50 } });
    const posted = await gateway.postReply({ ...scope, rootId: 'root-1', body: 'reply' });
    const reaction = await gateway.addReaction({ ...scope, messageId: 'reply-1', emoji: '👍' });
    const removed = await gateway.removeReaction({ ...scope, messageId: 'reply-1', emoji: '👍' });
    const pinned = await gateway.pin({ ...scope, messageId: 'reply-1' });
    const unpinned = await gateway.unpin({ ...scope, messageId: 'reply-1' });
    const messages = await gateway.messagesFull({ ...messageScope, after: 1, limit: 50 });

    expect(capabilities).toEqual({ conversationChannelThreads: true, conversationChannelReactions: true, conversationChannelPins: true });
    expect(thread).toMatchObject({ supported: true, value: { root: { id: 'root-1' }, replies: [{ id: 'reply-1', reactions: [{ emoji: '👍', count: 1, reacted: true }] }], hasMore: true, nextAfter: 2 } });
    expect(posted).toMatchObject({ supported: true, value: { message: { id: 'reply-1', threadRootId: 'root-1', reactions: [{ emoji: '👍', count: 1, reacted: false }] } } });
    expect(reaction).toEqual({ supported: true, value: { reactions: [{ emoji: '👍', count: 2, reacted: true }] } });
    expect(removed).toEqual({ supported: true, value: { reactions: [{ emoji: '👍', count: 1, reacted: false }] } });
    expect(pinned).toEqual({ supported: true, value: { pinnedAt: '2026-11-28T15:00:00Z' } });
    expect(unpinned).toEqual({ supported: true, value: { pinnedAt: null } });
    expect(messages).toMatchObject({ orgId: messageScope.orgId, serverId: scope.serverId, channelId: scope.channelId, hasMore: true, nextAfter: 2, messages: [{ id: 'reply-1', threadRootId: 'root-1', reactions: [{ emoji: '👍', count: 1, reacted: true }] }] });
    expect(messages.nextBefore).toBeUndefined();
    expect(requests.filter((request) => request.path.startsWith('/conversation-servers?orgId=')).length).toBe(1);
    expect(requests.filter((request) => request.path === '/conversation-servers?scope=joined')).toHaveLength(1);
    expect(requests.some((request) => request.path === '/conversation-servers/server-1/channels/channel-1/messages/root-1/thread?after=1&limit=50')).toBe(true);
    expect(requests.some((request) => request.path === '/conversation-servers/server-1/channels/channel-1/messages?after=1&limit=50')).toBe(true);
  });

  it('rejects an org-scoped pin when the selected server belongs to a different org', async () => {
    // risk: tenant isolation; a pin request from another org must never reach the channel mutation endpoint
    const requests: string[] = [];
    const cloud = new ConversationChannelInteractionsCloudClient(async (_method, path) => {
      requests.push(path);
      if (path === '/conversation-servers?orgId=org-1') return new Response(JSON.stringify({
        servers: [{ id: 'server-1', orgId: 'org-1', visibility: 'organization' }],
        conversationChannelThreads: true,
        conversationChannelReactions: true,
        conversationChannelPins: true,
      }), { status: 200 });
      return new Response(JSON.stringify({
        servers: [{ id: 'public-server', visibility: 'public' }],
        conversationChannelThreads: true,
        conversationChannelReactions: true,
        conversationChannelPins: true,
      }), { status: 200 });
    });
    const ipc = new InMemoryIpc();
    new OrgConversationsIpcController(ipc, () => ({} as OrgConversationsBackend), undefined, undefined, undefined, cloud).register();
    const gateway = new ConversationChannelInteractionsGateway(ipc as ConversationChannelIpcClient, new ConversationChannelMessageNormalizer());

    await expect(gateway.pin({ ...messageScope, serverId: 'server-other', messageId: 'message-1' })).rejects.toThrow(
      'Conversation server is not available in the selected organization.',
    );
    expect(requests).toEqual(['/conversation-servers?orgId=org-1']);
  });

  it('exposes messages-full through IPC with all Cloud message fields for S4 normalization', async () => {
    // risk: data accuracy; S4 must receive the fields needed for agent cards, threads, reactions and pins
    const fullMessage = { ...reply, authorAgentId: 'agent-1', agentCard: { agentId: 'agent-1', ownerUserId: 'user-1', provenance: 'owner_attributed', status: 'stored' }, replyCount: 4, pinnedAt: '2026-11-28T15:00:00Z' };
    const cloud = new ConversationChannelInteractionsCloudClient(async (_method, path) => {
      if (path === '/conversation-servers?scope=joined') return new Response(JSON.stringify({
        servers: [{ id: 'public-server', visibility: 'public' }],
        conversationChannelThreads: true, conversationChannelReactions: true, conversationChannelPins: true,
      }), { status: 200 });
      if (path === '/conversation-servers?orgId=org-1') return new Response(JSON.stringify({
        servers: [{ id: scope.serverId, orgId: messageScope.orgId, visibility: 'organization' }],
        conversationChannelThreads: true, conversationChannelReactions: true, conversationChannelPins: true,
      }), { status: 200 });
      return new Response(JSON.stringify({ messages: [fullMessage], hasMore: false, latestSeq: 2 }), { status: 200 });
    });
    const ipc = new InMemoryIpc();
    new OrgConversationsIpcController(ipc, () => ({} as OrgConversationsBackend), undefined, undefined, undefined, cloud).register();
    const raw = await ipc.invoke('conversation-servers:messages-full', { ...messageScope, limit: 100 });

    expect(raw).toMatchObject({ messages: [{ agentCard: { agentId: 'agent-1', ownerUserId: 'user-1', provenance: 'owner_attributed', status: 'stored' }, threadRootId: 'root-1', replyCount: 4, reactions: [{ reactedByMe: true }], pinnedAt: '2026-11-28T15:00:00Z' }] });
  });
});
