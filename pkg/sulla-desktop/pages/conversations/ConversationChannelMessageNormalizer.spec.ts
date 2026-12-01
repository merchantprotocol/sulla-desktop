// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import { describe, expect, it } from 'vitest';
import { ConversationChannelMessageNormalizer } from './ConversationChannelMessageNormalizer';

const scope = { orgId: 'org-current', serverId: 'server-current', channelId: 'channel-current' };

function rawMessage(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: 'message-1', seq: 10, serverId: scope.serverId, channelId: scope.channelId,
    authorUserId: 'owner-1', authorAgentId: 'agent-1', kind: 'a2a', body: 'hello', createdAt: '2026-11-28T15:00:00Z',
    agentCard: { agentId: 'agent-1', ownerUserId: 'owner-1', displayName: 'Helper', risk: 'medium', provenance: 'owner_attributed', status: 'stored' },
    threadRootId: null, replyCount: 2, reactions: [{ emoji: '👍', count: 3, reactedByMe: true }], pinnedAt: null,
    ...overrides,
  };
}

describe('ConversationChannelMessageNormalizer', () => {
  it('normalizes full Cloud messages, drops malformed nested data, and pins the caller org scope', () => {
    // risk: tenant isolation/data integrity; renderer must retain the selected org and never trust scope copied from a response
    const normalizer = new ConversationChannelMessageNormalizer();
    const page = normalizer.normalizeMessagesPage({
      orgId: 'org-from-another-response', serverId: 'other-server', channelId: 'other-channel',
      messages: [
        rawMessage({ reactions: [
          { emoji: '👍', count: 3, reactedByMe: true },
          { emoji: 'bad-count', count: -1, reactedByMe: false },
          { emoji: '', count: 2, reactedByMe: false },
        ] }),
        rawMessage({ id: 'bad-card', seq: 11, agentCard: { agentId: 'other-agent', ownerUserId: 'owner-1', provenance: 'owner_attributed', status: 'stored' } }),
        rawMessage({ id: 'other-channel-message', channelId: 'channel-other' }),
        rawMessage({ id: 'other-server-message', serverId: 'server-other' }),
        rawMessage({ id: 'missing-server-message', serverId: undefined }),
        rawMessage({ id: 'missing-channel-message', channelId: undefined }),
        { id: 'malformed', body: 9 },
      ],
      hasMore: true,
      latestSeq: 20,
    }, scope);

    expect(page).toMatchObject({ orgId: scope.orgId, serverId: scope.serverId, channelId: scope.channelId, hasMore: true, nextBefore: 10, latestSeq: 20 });
    expect(page.messages).toHaveLength(2);
    expect(page.messages.map((message) => message.id)).toEqual(['message-1', 'bad-card']);
    expect(page.messages[0]).toMatchObject({
      id: 'message-1', authorUserId: 'owner-1', authorAgentId: 'agent-1', body: 'hello',
      agentCard: { agentId: 'agent-1', ownerUserId: 'owner-1', displayName: 'Helper', risk: 'medium', provenance: 'owner_attributed', status: 'stored' },
      reactions: [{ emoji: '👍', count: 3, reacted: true }], pinnedAt: null,
    });
    expect(page.messages[1].agentCard).toBeUndefined();
    expect(page.messages.some((message) => message.id === 'other-channel-message')).toBe(false);
  });

  it('normalizes thread root/replies and derives the older-page cursor from sequence order', () => {
    // risk: data accuracy; replies from another thread or malformed cards must not appear in a thread pane
    const normalizer = new ConversationChannelMessageNormalizer();
    const thread = normalizer.normalizeThreadPage({
      root: rawMessage({ id: 'root-1', authorAgentId: null, agentCard: null, threadRootId: null, replyCount: 3 }),
      replies: [
        rawMessage({ id: 'reply-1', seq: 12, threadRootId: 'root-1' }),
        rawMessage({ id: 'reply-2', seq: 13, threadRootId: 'other-root' }),
      ],
      hasMore: true,
      latestSeq: 14,
    }, scope, 'root-1');

    expect(thread).toMatchObject({ hasMore: true, nextBefore: 12, latestSeq: 14 });
    expect(thread.root.id).toBe('root-1');
    expect(thread.replies.map((reply) => reply.id)).toEqual(['reply-1']);
    expect(() => normalizer.normalizeThreadPage({ root: rawMessage({ id: 'unexpected-root' }), replies: [] }, scope, 'root-1'))
      .toThrow('Conversation thread response was invalid');
  });

  it('returns only the forward cursor for after-pages using the last sequence', () => {
    // risk: data accuracy; after-pagination must advance from the newest row rather than replaying the oldest row
    const normalizer = new ConversationChannelMessageNormalizer();
    const messagePage = normalizer.normalizeMessagesPage({
      messages: [rawMessage({ id: 'after-11', seq: 11 }), rawMessage({ id: 'after-12', seq: 12 })],
      hasMore: true,
      nextBefore: 8,
    }, scope, { after: 10, limit: 2 });
    const threadPage = normalizer.normalizeThreadPage({
      root: rawMessage({ id: 'root-1', authorAgentId: null, agentCard: null, threadRootId: null }),
      replies: [rawMessage({ id: 'reply-11', seq: 11, threadRootId: 'root-1' }), rawMessage({ id: 'reply-12', seq: 12, threadRootId: 'root-1' })],
      hasMore: true,
      nextBefore: 8,
    }, scope, 'root-1', { after: 10, limit: 2 });

    expect(messagePage.nextAfter).toBe(12);
    expect(messagePage).not.toHaveProperty('nextBefore');
    expect(threadPage.nextAfter).toBe(12);
    expect(threadPage).not.toHaveProperty('nextBefore');
  });

  it('defaults unsupported capability flags to false and normalizes pin clearing', () => {
    // risk: unsupported features; missing server flags must not be interpreted as support, and unpin must clear state
    const normalizer = new ConversationChannelMessageNormalizer();
    expect(normalizer.normalizeCapabilities({ conversationChannelThreads: true })).toEqual({
      conversationChannelThreads: true,
      conversationChannelReactions: false,
      conversationChannelPins: false,
    });
    expect(normalizer.normalizePinResult({ pinnedAt: null })).toEqual({ pinnedAt: null });
  });

  describe('Cloud agent-to-agent sender and recipient', () => {
    const cloudCard = { registrationId: 'agent-1', displayName: 'Release Manager', ownerDisplayName: 'Jo Owner', deviceId: 'device-abcdef123456', deviceLabel: 'Studio Mac' };

    it('keeps the sender agent, owner person and device plus the recipient agent from the Cloud DTO', () => {
      // risk: data accuracy; the approved A2A card shows who sent it, from which device, to which agent
      const message = new ConversationChannelMessageNormalizer().normalizeMessage(rawMessage({
        agentCard: cloudCard,
        recipientAgentId: 'agent-2',
        recipient: { registrationId: 'agent-2', displayName: 'QA Manager' },
      }), scope);

      expect(message?.a2a).toEqual({
        sender: { registrationId: 'agent-1', agentName: 'Release Manager', ownerDisplayName: 'Jo Owner', deviceId: 'device-abcdef123456', deviceLabel: 'Studio Mac' },
        recipient: { registrationId: 'agent-2', agentName: 'QA Manager' },
      });
    });

    it('drops sender metadata whose registration is not the authoring agent', () => {
      // risk: provenance; a message must not be able to present itself as sent by another agent
      const normalizer = new ConversationChannelMessageNormalizer();
      expect(normalizer.normalizeMessage(rawMessage({ agentCard: { ...cloudCard, registrationId: 'agent-other' } }), scope)?.a2a).toBeUndefined();
      expect(normalizer.normalizeMessage(rawMessage({ authorAgentId: null, agentCard: cloudCard }), scope)?.a2a).toBeUndefined();
      expect(normalizer.normalizeMessage(rawMessage({ agentCard: { ...cloudCard, deviceId: '' } }), scope)?.a2a).toBeUndefined();
      expect(normalizer.normalizeMessage(rawMessage({ agentCard: { ...cloudCard, ownerDisplayName: { html: '<b>x</b>' } } }), scope)?.a2a).toBeUndefined();
      expect(normalizer.normalizeMessage(rawMessage({ agentCard: { ...cloudCard, displayName: 'x'.repeat(257) } }), scope)?.a2a).toBeUndefined();
    });

    it('keeps null display names as null and hides a recipient name whose echoed id disagrees', () => {
      // risk: data accuracy; unknown names must not be invented and a mismatched recipient must not be labelled
      const message = new ConversationChannelMessageNormalizer().normalizeMessage(rawMessage({
        agentCard: { ...cloudCard, displayName: null, ownerDisplayName: '  ', deviceLabel: null },
        recipientAgentId: 'agent-2',
        recipient: { registrationId: 'agent-3', displayName: 'Impostor' },
      }), scope);

      expect(message?.a2a).toEqual({
        sender: { registrationId: 'agent-1', agentName: null, ownerDisplayName: null, deviceId: 'device-abcdef123456', deviceLabel: null },
        recipient: { registrationId: 'agent-2', agentName: null },
      });
    });

    it('keeps hostile markup in names as plain strings for text-only rendering', () => {
      // risk: security; names are data, never HTML
      const hostile = '<img src=x onerror=alert(1)>';
      const message = new ConversationChannelMessageNormalizer().normalizeMessage(rawMessage({ agentCard: { ...cloudCard, displayName: hostile } }), scope);
      expect(message?.a2a?.sender.agentName).toBe(hostile);
    });
  });
});
