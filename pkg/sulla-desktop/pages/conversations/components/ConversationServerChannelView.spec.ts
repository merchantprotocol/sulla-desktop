// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// @vitest-environment jsdom

import { flushPromises, mount } from '@vue/test-utils';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const { invoke } = vi.hoisted(() => ({ invoke: vi.fn() }));
vi.mock('@pkg/utils/ipcRenderer', () => ({ ipcRenderer: { invoke, on: vi.fn(), removeListener: vi.fn() } }));

import { ConversationChannelComposer } from '../ConversationChannelComposer';
import ConversationServerChannelView from './ConversationServerChannelView.vue';

const server = { id: 'server-a', name: 'Organization', visibility: 'organization' as const, orgId: 'org-a', ownerUserId: 'owner', notificationDefault: 'all' as const };
const channel = { id: 'channel-a', serverId: 'server-a', name: 'team', kind: 'text' as const, private: false, notificationLevel: 'all' as const };
const cloudPage = {
  messages: [{
    id: 'message-a', orgId: 'org-a', serverId: 'server-a', channelId: 'channel-a', authorUserId: 'user-a',
    authorAgentId: null, seq: 1, kind: 'text', body: 'Timeline survives a panel refresh',
    createdAt: '2026-11-28T12:00:00.000Z', threadRootId: null, replyCount: 0, reactions: [], pinnedAt: null,
  }],
  hasMore: false, nextBefore: null, latestSeq: 1,
};

describe('ConversationServerChannelView selection reactivity', () => {
  beforeEach(() => {
    invoke.mockReset();
    invoke.mockImplementation((channelName: string) => {
      if (channelName === 'conversation-servers:capabilities') return Promise.resolve({
        conversationChannelThreads: true, conversationChannelReactions: true, conversationChannelPins: true,
      });
      if (channelName === 'conversation-servers:messages-full') return Promise.resolve(cloudPage);
      if (channelName === 'conversation-servers:thread') return Promise.resolve({
        supported: true,
        value: { root: cloudPage.messages[0], replies: [], hasMore: false, nextBefore: null, latestSeq: 1 },
      });
      return Promise.resolve(undefined);
    });
  });

  it('does not reselect or refetch when the panel refreshes props with identical ids', async () => {
    // risk: data accuracy; reselecting identical IDs would erase loaded messages, thread and paging state
    const wrapper = mount(ConversationServerChannelView, { props: {
      server,
      orgId: 'org-a',
      currentUserId: 'user-a',
      channels: [channel],
      members: [],
      memberNames: [],
      orgMembers: [],
      unreadByChannel: {},
      selectedChannelId: 'channel-a',
      composer: new ConversationChannelComposer(),
      canManageServer: false,
      serverLoading: false,
      serverError: '',
    } });
    await flushPromises();
    expect(wrapper.text()).toContain('Timeline survives a panel refresh');
    expect(invoke.mock.calls.filter(([name]) => name === 'conversation-servers:messages-full')).toHaveLength(1);

    await wrapper.setProps({
      server: { ...server, name: 'Organization renamed' },
      channels: [{ ...channel, name: 'team-renamed' }],
      members: [],
      memberNames: [],
      orgMembers: [],
    });
    await flushPromises();

    expect(invoke.mock.calls.filter(([name]) => name === 'conversation-servers:messages-full')).toHaveLength(1);
    expect(wrapper.text()).toContain('Timeline survives a panel refresh');
    expect(wrapper.text()).toContain('Organization renamed');
    wrapper.unmount();
  });

  it('refreshes org capabilities when the panel finishes a reload', async () => {
    // risk: capability accuracy; a completed panel reload must not retain stale interaction flags
    const wrapper = mount(ConversationServerChannelView, { props: {
      server,
      orgId: 'org-a',
      currentUserId: 'user-a',
      channels: [channel],
      members: [],
      memberNames: [],
      orgMembers: [],
      unreadByChannel: {},
      selectedChannelId: 'channel-a',
      composer: new ConversationChannelComposer(),
      canManageServer: false,
      serverLoading: false,
      serverError: '',
    } });
    await flushPromises();
    expect(invoke.mock.calls.filter(([name]) => name === 'conversation-servers:capabilities')).toHaveLength(1);

    await wrapper.setProps({ serverLoading: true });
    await wrapper.setProps({ serverLoading: false });
    await flushPromises();

    expect(invoke.mock.calls.filter(([name]) => name === 'conversation-servers:capabilities')).toHaveLength(2);
    wrapper.unmount();
  });

  it('blocks replies in announcement threads for non-managers but allows a manager', async () => {
    // risk: authorization; only server managers may post replies in announcement threads
    const wrapper = mount(ConversationServerChannelView, { props: {
      server,
      orgId: 'org-a',
      currentUserId: 'user-a',
      channels: [{ ...channel, kind: 'announcement' }],
      members: [],
      memberNames: [],
      orgMembers: [],
      unreadByChannel: {},
      selectedChannelId: 'channel-a',
      composer: new ConversationChannelComposer(),
      canManageServer: false,
      serverLoading: false,
      serverError: '',
    } });
    await flushPromises();
    await wrapper.get('button[aria-label="Open thread"]').trigger('click');
    await flushPromises();
    expect(wrapper.find('form.cc-thread-reply').exists()).toBe(false);

    await wrapper.setProps({ canManageServer: true });
    expect(wrapper.find('form.cc-thread-reply').exists()).toBe(true);
    wrapper.unmount();
  });
});
