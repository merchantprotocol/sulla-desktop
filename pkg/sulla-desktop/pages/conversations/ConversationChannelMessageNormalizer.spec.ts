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
        { id: 'malformed', body: 9 },
      ],
      hasMore: true,
      latestSeq: 20,
    }, scope);

    expect(page).toMatchObject({ orgId: scope.orgId, serverId: scope.serverId, channelId: scope.channelId, hasMore: true, nextBefore: 10, latestSeq: 20 });
    expect(page.messages).toHaveLength(2);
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
});
