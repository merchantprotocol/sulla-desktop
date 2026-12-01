// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// @vitest-environment jsdom

import { mount } from '@vue/test-utils';
import { describe, expect, it } from 'vitest';
import type { ConversationChannelMessage } from '../../../shared/conversationChannelContract';
import { ConversationChannelMessagePresentation } from '../ConversationChannelMessagePresentation';
import { ConversationServerA2aCardAdapter } from '../ConversationServerA2aCardAdapter';
import { ConversationChannelTimelineItems, ConversationDayLabeler } from '../ConversationTimelineItems';
import ConversationChannelPane from './ConversationChannelPane.vue';
import type { ConversationChannelPaneProps } from './ConversationChannelPane.types';

const HOSTILE = '<img src=x onerror=alert(1)>';

function items(messages: ConversationChannelMessage[]) {
  const entries = new ConversationChannelMessagePresentation({ locale: 'en-US' })
    .timeline(messages, new Map([['user-alex', HOSTILE], ['user-me', 'Jo Me']]), 'user-me');
  return new ConversationChannelTimelineItems(new ConversationServerA2aCardAdapter(), new ConversationDayLabeler())
    .build(entries, 'organization', 'user-me');
}

function props(overrides: Partial<ConversationChannelPaneProps> = {}, messages: ConversationChannelMessage[] = []): ConversationChannelPaneProps {
  return {
    header: { kind: 'channel', channelName: 'launch', channelKind: 'text', isPrivate: false, serverName: 'Acme', serverVisibility: 'organization', organizationName: 'Acme' },
    timeline: { items: items(messages), canReact: true, canThread: true, canPin: false },
    composer: { value: 'hello', placeholder: 'Message #launch' },
    ...overrides,
  };
}

const text: ConversationChannelMessage = {
  id: 'm1', seq: 1, authorUserId: 'user-alex', authorAgentId: null, kind: 'text', body: `${ HOSTILE } <script>alert(2)</script>`,
  createdAt: '2026-11-29T17:00:00.000Z', reactions: [{ emoji: '👍', count: 2, reacted: true }], replyCount: 4,
};
const a2a: ConversationChannelMessage = {
  id: 'm2', seq: 2, authorUserId: 'user-alex', authorAgentId: 'agent-rm', kind: 'a2a', body: HOSTILE, createdAt: '2026-11-29T17:05:00.000Z',
  a2a: {
    sender: { registrationId: 'agent-rm', agentName: HOSTILE, ownerDisplayName: '<b>Owner</b>', deviceId: 'device-1', deviceLabel: '<i>Mac</i>' },
    recipient: { registrationId: 'agent-qa', agentName: '<svg onload=alert(3)>' },
  },
};

describe('ConversationChannelPane', () => {
  it('renders hostile message text, names and A2A card fields as inert text', () => {
    // risk: security (XSS); Cloud-sourced bodies and display names must never become DOM
    const wrapper = mount(ConversationChannelPane, { props: props({}, [text, a2a]) });

    expect(wrapper.find('img').exists()).toBe(false);
    expect(wrapper.find('script').exists()).toBe(false);
    expect(wrapper.find('.a2a code b').exists()).toBe(false);
    expect(wrapper.find('.a2a i').exists()).toBe(false);
    expect(wrapper.findAll('svg').every((svg) => !svg.attributes('onload'))).toBe(true);
    expect(wrapper.get('.msg .tx').text()).toContain(HOSTILE);
    expect(wrapper.get('.a2a .ab').text()).toBe(HOSTILE);
    expect(wrapper.get('.a2a .ah').text()).toContain('<svg onload=alert(3)>');
    expect(wrapper.get('.a2a .ah').text()).toContain('<b>Owner</b> · <i>Mac</i>');
    wrapper.unmount();
  });

  it('labels the A2A footer as storage only, never as delivered or read', () => {
    // risk: data accuracy; Cloud has no delivery receipt, so the card must not claim one
    const wrapper = mount(ConversationChannelPane, { props: props({}, [a2a]) });
    const footer = wrapper.get('.a2a .af').text();

    expect(footer).toContain('Stored');
    expect(footer).toContain('Storage only, not delivery or read confirmation');
    expect(footer).not.toMatch(/Delivered|Read by/u);
    wrapper.unmount();
  });

  it('sends once on Enter, never on Shift+Enter or an IME confirmation', async () => {
    // risk: irreversible side effect; one keypress must produce exactly one message
    const wrapper = mount(ConversationChannelPane, { props: props() });
    const textarea = wrapper.get('textarea');

    await textarea.trigger('keydown', { key: 'Enter', shiftKey: true });
    await textarea.trigger('keydown', { key: 'Enter', isComposing: true });
    await textarea.trigger('keydown', { key: 'Enter', keyCode: 229 });
    expect(wrapper.emitted('send')).toBeUndefined();

    await textarea.trigger('keydown', { key: 'Enter' });
    expect(wrapper.emitted('send')).toEqual([['hello']]);
    wrapper.unmount();
  });

  it('does not send while a send is in flight or the draft is blank', async () => {
    // risk: duplicate sends; a second Enter during sending must be ignored
    const sending = mount(ConversationChannelPane, { props: props({ composer: { value: 'hello', placeholder: 'x', sending: true } }) });
    await sending.get('textarea').trigger('keydown', { key: 'Enter' });
    expect(sending.emitted('send')).toBeUndefined();
    sending.unmount();

    const blank = mount(ConversationChannelPane, { props: props({ composer: { value: '   ', placeholder: 'x' } }) });
    await blank.get('textarea').trigger('keydown', { key: 'Enter' });
    expect(blank.emitted('send')).toBeUndefined();
    blank.unmount();
  });

  it('shows a locked composer with no way to type when posting is not allowed', () => {
    // risk: permissions; announcement channels must not offer a send box to members who cannot post
    const wrapper = mount(ConversationChannelPane, { props: props({ composer: { value: '', placeholder: 'x', lockedReason: 'Only admins post in #news.' } }) });

    expect(wrapper.find('textarea').exists()).toBe(false);
    expect(wrapper.get('.composer.locked').text()).toContain('Only admins post in #news.');
    wrapper.unmount();
  });

  it('toggles the viewer\'s own reaction off and opens the message thread from its summary', async () => {
    // risk: data accuracy; clicking a reaction you already made removes it rather than adding a duplicate
    const wrapper = mount(ConversationChannelPane, { props: props({}, [text]) });

    await wrapper.get('.react button').trigger('click');
    expect(wrapper.emitted('reaction')).toEqual([[{ messageId: 'm1', emoji: '👍', add: false }]]);
    await wrapper.get('.tsum').trigger('click');
    expect(wrapper.emitted('open-thread')).toEqual([['m1']]);
    wrapper.unmount();
  });
});
