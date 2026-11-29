// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// @vitest-environment jsdom

import { mount } from '@vue/test-utils';
import { h } from 'vue';
import { describe, expect, it } from 'vitest';
import type {
  ConversationChannelCapabilities,
  ConversationChannelMessage,
  ConversationChannelReaction,
} from '../../../shared/conversationChannelContract';
import { ConversationChannelMessagePresentation } from '../ConversationChannelMessagePresentation';
import ConversationChannelMessageList from './ConversationChannelMessageList.vue';

const capabilities: ConversationChannelCapabilities = {
  conversationChannelThreads: true,
  conversationChannelReactions: true,
  conversationChannelPins: true,
};

const makeMessage = (
  id: string,
  seq: number,
  authorUserId: string,
  createdAt: string,
  body: string,
  extra: Partial<ConversationChannelMessage> = {},
): ConversationChannelMessage => ({
  id,
  seq,
  authorUserId,
  authorAgentId: null,
  kind: 'text',
  body,
  createdAt,
  ...extra,
});

describe('ConversationChannelMessageList', () => {
  it('renders ordered messages with day breaks, safe segments, and reaction state from the server', async () => {
    // risk: XSS/data accuracy; untrusted message text stays inert and reaction counts are canonical
    const reactions: ConversationChannelReaction[] = [{ emoji: '🔥', count: 3, reacted: true }];
    const tick = String.fromCharCode(96);
    const wrapper = mount(ConversationChannelMessageList, {
      props: {
        messages: [
          makeMessage('second', 2, 'user-a', '2026-11-28T12:03:00.000Z', '<script>alert(1)</script> https://example.test'),
          makeMessage('first', 1, 'user-a', '2026-11-28T12:00:00.000Z', 'Hello <@user-b> 😀 ' + tick + 'safe' + tick, {
            replyCount: 2,
            reactions,
          }),
          makeMessage('next-day', 3, 'user-a', '2026-11-29T12:00:00.000Z', 'Tomorrow'),
        ],
        serverId: 'server-a',
        channelId: 'channel-a',
        serverName: 'Design',
        channelName: 'general',
        names: new Map([['user-a', 'Ada Lovelace'], ['user-b', 'Grace Hopper']]),
        capabilities,
        presentation: new ConversationChannelMessagePresentation({ locale: 'en-US' }),
      },
    });

    expect(wrapper.findAll('.cc-day')).toHaveLength(2);
    expect(wrapper.findAll('.cc-message-content').map((node) => node.text())).toEqual([
      'Hello @Grace Hopper 😀 safe',
      '<script>alert(1)</script> https://example.test',
      'Tomorrow',
    ]);
    expect(wrapper.find('script').exists()).toBe(false);
    expect(wrapper.find('a').attributes('href')).toBe('https://example.test/');

    const reaction = wrapper.get('button[aria-label="React 🔥"]');
    expect(reaction.attributes('aria-pressed')).toBe('true');
    expect(reaction.text()).toContain('3');
    await reaction.trigger('click');
    expect(wrapper.emitted('reaction')?.[0]).toEqual([{
      serverId: 'server-a',
      channelId: 'channel-a',
      messageId: 'first',
      emoji: '🔥',
      add: false,
    }]);
    expect(reaction.attributes('aria-pressed')).toBe('true');

    await wrapper.get('button[aria-label="2 replies"]').trigger('click');
    expect(wrapper.emitted('open-thread')?.[0]).toEqual([{
      serverId: 'server-a',
      channelId: 'channel-a',
      rootId: 'first',
    }]);
  });

  it('forwards stored agent cards to the named slot and exposes loading, welcome, and history error states', async () => {
    // risk: privacy; the card adapter receives only the stored public card and state transitions remain explicit
    const agentMessage = makeMessage('agent-1', 1, 'owner-a', '2026-11-28T12:00:00.000Z', 'Stored note', {
      kind: 'a2a',
      agentCard: {
        agentId: 'agent-a',
        ownerUserId: 'owner-a',
        displayName: 'Studio Agent',
        risk: 'low',
        provenance: 'owner_attributed',
        status: 'stored',
      },
    });
    const wrapper = mount(ConversationChannelMessageList, {
      props: {
        messages: [agentMessage],
        serverId: 'server-a',
        channelId: 'channel-a',
        channelName: 'agents',
        serverName: 'Design',
      },
      slots: {
        'agent-card': ({ message }: { message: ConversationChannelMessage }) => h('strong', { class: 'stored-card' }, message.agentCard?.displayName),
      },
    });
    expect(wrapper.get('.stored-card').text()).toBe('Studio Agent');

    await wrapper.setProps({ messages: [], loading: true });
    expect(wrapper.get('[role="status"]').exists()).toBe(true);
    await wrapper.setProps({ loading: false });
    expect(wrapper.find('.cc-welcome').exists()).toBe(true);
    await wrapper.setProps({ historyError: 'Could not refresh history' });
    expect(wrapper.get('[role="status"]').exists()).toBe(true);
    await wrapper.get('button').trigger('click');
    expect(wrapper.emitted('retry-history')).toEqual([[]]);
    await wrapper.setProps({ historyError: null, channelName: '' });
    expect(wrapper.find('.cc-empty').exists()).toBe(true);
  });
});
