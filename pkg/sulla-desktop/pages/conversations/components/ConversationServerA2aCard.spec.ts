// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// @vitest-environment jsdom

import { mount } from '@vue/test-utils';
import { describe, expect, it } from 'vitest';
import type { ConversationChannelMessage } from '../../../shared/conversationChannelContract';
import { ConversationChannelMessagePresentation } from '../ConversationChannelMessagePresentation';
import ConversationServerA2aCard from './ConversationServerA2aCard.vue';

function entryFor(body: string) {
  const message: ConversationChannelMessage = {
    id: 'message-1',
    seq: 1,
    authorUserId: 'owner',
    authorAgentId: 'agent-1',
    kind: 'a2a',
    body,
    createdAt: '2026-11-29T12:34:00.000Z',
    replyCount: 0,
    reactions: [],
    pinnedAt: null,
  };
  const entry = new ConversationChannelMessagePresentation({ locale: 'en-US' })
    .timeline([message], new Map([['member', 'Lee']]))
    .find((row) => row.kind === 'message');
  if (!entry || entry.kind !== 'message') throw new Error('Message entry was not created');
  return entry;
}

describe('ConversationServerA2aCard', () => {
  it('renders an HTML-looking message body as inert text', () => {
    // risk: injection; persisted agent content must not create executable DOM when rendered in a card
    const body = '<img src=x onerror=alert(1)>';
    const wrapper = mount(ConversationServerA2aCard, {
      props: {
        card: {
          agentName: 'Agent one',
          body,
          status: 'Stored',
          attribution: 'Member',
          storageOnlyCaveat: 'Storage only, not delivery or read confirmation',
        },
      },
    });

    expect(wrapper.find('img').exists()).toBe(false);
    expect(wrapper.get('.conversation-server-a2a-card__body').text()).toBe(body);
    wrapper.unmount();
  });

  it('renders safe presentation segments and sends actions to the source channel', async () => {
    // risk: XSS and irreversible side effects; agent content stays inert and mutations retain their server/channel target
    const card = {
      agentName: 'Release Agent',
      body: '<script>not markup</script> <@member> https://example.test',
      status: 'Stored' as const,
      attribution: 'Owner',
      storageOnlyCaveat: 'Storage only, not delivery or read confirmation',
    };
    const wrapper = mount(ConversationServerA2aCard, {
      props: {
        card,
        entry: entryFor(card.body),
        serverId: 'server-1',
        channelId: 'channel-1',
        capabilities: { conversationChannelThreads: true, conversationChannelReactions: true, conversationChannelPins: true },
        canManagePins: true,
      },
    });

    expect(wrapper.find('script').exists()).toBe(false);
    expect(wrapper.get('.conversation-server-a2a-card__body').text()).toContain('@Lee');
    await wrapper.get('button').trigger('click');
    await wrapper.findAll('button').find((button) => button.text() === 'Pin')?.trigger('click');
    await wrapper.get('[aria-label="React 👍"]').trigger('click');

    expect(wrapper.emitted('open-thread')?.[0]).toEqual([{ serverId: 'server-1', channelId: 'channel-1', rootId: 'message-1' }]);
    expect(wrapper.emitted('pin')?.[0]).toEqual([{ input: { serverId: 'server-1', channelId: 'channel-1', messageId: 'message-1' }, pinned: true }]);
    expect(wrapper.emitted('reaction')?.[0]).toEqual([{ serverId: 'server-1', channelId: 'channel-1', messageId: 'message-1', emoji: '👍', add: true }]);
  });
});
