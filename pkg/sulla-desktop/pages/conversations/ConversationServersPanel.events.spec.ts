// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// @vitest-environment jsdom

import { flushPromises, mount } from '@vue/test-utils';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const { invoke } = vi.hoisted(() => ({ invoke: vi.fn() }));
vi.mock('@pkg/utils/ipcRenderer', () => ({ ipcRenderer: { invoke, on: vi.fn(), removeListener: vi.fn() } }));

import ConversationServersPanel from './components/ConversationServersPanel.vue';

const publicServer = { id: 'public', name: 'Public', visibility: 'public', ownerUserId: 'owner', notificationDefault: 'all' };
const orgServer = { id: 'org', name: 'Organization', visibility: 'organization', orgId: 'org-id', ownerUserId: 'owner', notificationDefault: 'all' };
const secondOrgServer = { id: 'second-org', name: 'Second organization', visibility: 'organization', orgId: 'second-org-id', ownerUserId: 'owner', notificationDefault: 'all' };
const channels = {
  public: [{ id: 'public-channel', serverId: 'public', name: 'general', kind: 'text', private: false, notificationLevel: 'all' }],
  org: [{ id: 'org-channel', serverId: 'org', name: 'team', kind: 'text', private: false, notificationLevel: 'all' }],
  secondOrg: [{ id: 'second-org-channel', serverId: 'second-org', name: 'second-team', kind: 'text', private: false, notificationLevel: 'all' }],
};

class Deferred<T> {
  promise: Promise<T>;
  resolve!: (value: T) => void;

  constructor() {
    this.promise = new Promise<T>((resolve) => { this.resolve = resolve; });
  }
}

function invokeResult(channel: string, arg?: unknown): unknown {
  if (channel === 'org-conversations:organizations') return [{ orgId: 'org-id', name: 'Organization' }];
  if (channel === 'conversation-servers:list') return (arg as string | undefined) === 'org-id' ? [orgServer] : [publicServer];
  if (channel === 'conversation-servers:channels') return (arg as string) === 'org' ? channels.org : channels.public;
  if (channel === 'conversation-servers:members') return [];
  if (channel === 'conversation-servers:channel-preference') return { preference: null, channelOverride: null };
  if (channel === 'conversation-servers:messages') return { messages: [] };
  if (channel === 'conversation-servers:messages-full') return { messages: [], hasMore: false, nextBefore: null, latestSeq: 0 };
  if (channel === 'conversation-servers:capabilities') return {
    conversationChannelThreads: true, conversationChannelReactions: true, conversationChannelPins: true,
  };
  if (channel === 'conversation-servers:unread') return { channels: [] };
  return undefined;
}

async function selectServer(wrapper: ReturnType<typeof mount>, server: string): Promise<void> {
  await wrapper.get(`[aria-label="${server} server"]`).trigger('click');
  await vi.waitFor(() => expect(wrapper.find('textarea').exists()).toBe(true));
  await flushPromises();
}

describe('ConversationServersPanel composer events', () => {
  beforeEach(() => {
    invoke.mockReset();
    invoke.mockImplementation((channel: string, arg?: unknown) => Promise.resolve(invokeResult(channel, arg)));
  });

  it('keeps DMs as the starting view and groups public servers before organization servers', async () => {
    // risk: navigation; an organization server must not appear in the public group or replace DMs on entry
    const wrapper = mount(ConversationServersPanel, { props: { orgId: 'org-id', currentUserId: 'user', people: [] }, slots: { default: '<div data-test="dm-view">DM inbox</div>' } });
    await flushPromises();
    expect(wrapper.find('[data-test="dm-view"]').exists()).toBe(true);
    expect(wrapper.find('[aria-label="Direct messages and People"]').classes()).toContain('selected');
    expect(wrapper.find('.cs-group').text()).toBe('Public');
    expect(wrapper.findAll('.cs-server-icon.cs-public').map(button => button.attributes('aria-label'))).toEqual(['Public server']);
    expect(wrapper.findAll('.cs-server-icon.cs-org').map(button => button.attributes('aria-label'))).toEqual(['Organization server']);
    expect(wrapper.find('.cs-server-add[aria-label="Create server"]').exists()).toBe(true);
    wrapper.unmount();
  });

  it('populates the server rail when DMs is selected during the initial server load', async () => {
    // risk: navigation; an in-flight initial load must still publish its server list after the DM home is chosen
    const organizations = new Deferred<{ orgId: string; name: string }[]>();
    invoke.mockImplementation((channel: string, arg?: unknown) => channel === 'org-conversations:organizations'
      ? organizations.promise
      : Promise.resolve(invokeResult(channel, arg)));
    const wrapper = mount(ConversationServersPanel, { props: { orgId: 'org-id', currentUserId: 'user', people: [] } });

    await wrapper.get('[aria-label="Direct messages and People"]').trigger('click');
    organizations.resolve([{ orgId: 'org-id', name: 'Organization' }]);
    await vi.waitFor(() => expect(wrapper.findAll('.cs-server-icon.cs-public')).toHaveLength(1));

    expect(wrapper.findAll('.cs-server-icon.cs-org').map(button => button.attributes('aria-label'))).toEqual(['Organization server']);
    expect(wrapper.find('[data-test="dm-view"]').exists()).toBe(true);
    wrapper.unmount();
  });

  it('never renders members from the previous organization after switching servers during a members request', async () => {
    // risk: tenant isolation; a delayed member response from org A cannot render after selecting org B
    const previousMembers = new Deferred<{ userId: string; role: string }[]>();
    invoke.mockImplementation((channel: string, arg?: unknown) => {
      if (channel === 'org-conversations:organizations') return Promise.resolve([
        { orgId: 'org-id', name: 'Organization' },
        { orgId: 'second-org-id', name: 'Second organization' },
      ]);
      if (channel === 'conversation-servers:list') {
        if (arg === 'org-id') return Promise.resolve([orgServer]);
        if (arg === 'second-org-id') return Promise.resolve([secondOrgServer]);
        return Promise.resolve([publicServer]);
      }
      if (channel === 'conversation-servers:channels') return Promise.resolve(arg === 'org' ? channels.org : channels.secondOrg);
      if (channel === 'conversation-servers:members' && arg === 'org') return previousMembers.promise;
      if (channel === 'conversation-servers:members') return Promise.resolve([{ userId: 'second-owner', role: 'owner' }]);
      if (channel === 'conversation-servers:channel-preference') return Promise.resolve({ preference: null, channelOverride: null });
      if (channel === 'conversation-servers:unread') return Promise.resolve({ channels: [] });
      if (channel === 'org-conversations:directory' && arg === 'second-org-id') return Promise.resolve({
        directory: { people: [{ userId: 'second-owner', displayName: 'Second organization owner' }] },
      });
      if (channel === 'org-conversations:memberships' && arg === 'second-org-id') return Promise.resolve({
        memberships: [{ userId: 'second-owner', role: 'owner' }],
      });
      return Promise.resolve(undefined);
    });
    const wrapper = mount(ConversationServersPanel, {
      props: { orgId: 'org-id', currentUserId: 'owner', people: [{ userId: 'old-member', displayName: 'Old organization member', role: 'member' }] },
    });
    await flushPromises();
    await wrapper.get('[aria-label="Organization server"]').trigger('click');
    await vi.waitFor(() => expect(invoke).toHaveBeenCalledWith('conversation-servers:members', 'org'));

    await wrapper.get('[aria-label="Second organization server"]').trigger('click');
    await vi.waitFor(() => expect(wrapper.find('[aria-label="second-team, notifications All messages"]').exists()).toBe(true));
    expect(wrapper.findAll('.cs-member-name').map(member => member.text())).toContain('Second organization owner');
    previousMembers.resolve([{ userId: 'old-member', role: 'member' }]);
    await flushPromises();

    expect(wrapper.findAll('.cs-member-name').map(member => member.text())).toContain('Second organization owner');
    expect(wrapper.findAll('.cs-member-name').map(member => member.text())).not.toContain('Old organization member');
    wrapper.unmount();
  });

  it('shows Support and an unknown channel kind instead of dropping either channel', async () => {
    // risk: data integrity; Cloud channel kinds unsupported by the older Desktop union remain visible
    invoke.mockImplementation((channel: string, arg?: unknown) => {
      if (channel === 'conversation-servers:channels') return Promise.resolve([
        { id: 'support-1', serverId: 'org', name: 'help-desk', kind: 'support', private: false, notificationLevel: 'all' },
        { id: 'unknown-1', serverId: 'org', name: 'custom-room', kind: 'forum', private: false, notificationLevel: 'all' },
      ]);
      return Promise.resolve(invokeResult(channel, arg));
    });
    const wrapper = mount(ConversationServersPanel, { props: { orgId: 'org-id', currentUserId: 'user', people: [] } });
    await flushPromises();
    await wrapper.get('[aria-label="Organization server"]').trigger('click');
    await vi.waitFor(() => expect(wrapper.findAll('.cs-channel-row')).toHaveLength(2));

    expect(wrapper.get('.cs-channel-group[aria-label="SUPPORT"]').text()).toContain('help-desk');
    expect(wrapper.get('.cs-channel-group[aria-label="OTHER"]').text()).toContain('custom-room');
    wrapper.unmount();
  });

  it('matches Cloud channel-kind groups, keeping private announcements and agents in their kind groups', async () => {
    // risk: data accuracy; private announcement/agent channels retain their kind while only private text enters PRIVATE
    const organizationChannels = [
      { id: 'team-channel', serverId: 'org', name: 'team', kind: 'text', private: false, notificationLevel: 'all' },
      { id: 'private-text', serverId: 'org', name: 'private-text', kind: 'text', private: true, notificationLevel: 'all' },
      { id: 'private-announcement', serverId: 'org', name: 'private-announcement', kind: 'announcement', private: true, notificationLevel: 'all' },
      { id: 'private-agent', serverId: 'org', name: 'private-agent', kind: 'a2a', private: true, notificationLevel: 'all' },
      { id: 'support-channel', serverId: 'org', name: 'support', kind: 'support', private: false, notificationLevel: 'all' },
    ];
    const publicChannels = [
      { id: 'public-announcement', serverId: 'public', name: 'announcements', kind: 'announcement', private: false, notificationLevel: 'all' },
      { id: 'public-text', serverId: 'public', name: 'channels', kind: 'text', private: false, notificationLevel: 'all' },
      { id: 'public-support', serverId: 'public', name: 'support', kind: 'support', private: false, notificationLevel: 'all' },
      { id: 'public-agent', serverId: 'public', name: 'agents', kind: 'a2a', private: false, notificationLevel: 'all' },
    ];
    invoke.mockImplementation((channel: string, arg?: unknown) => {
      if (channel === 'conversation-servers:channels') return Promise.resolve(arg === 'org' ? organizationChannels : publicChannels);
      return Promise.resolve(invokeResult(channel, arg));
    });
    const wrapper = mount(ConversationServersPanel, { props: { orgId: 'org-id', currentUserId: 'user', people: [] } });
    await flushPromises();
    await wrapper.get('[aria-label="Organization server"]').trigger('click');
    await vi.waitFor(() => expect(wrapper.findAll('.cs-channel-row')).toHaveLength(5));

    expect(wrapper.findAll('.cs-channel-group').map(group => group.attributes('aria-label')))
      .toEqual(['TEAM', 'PRIVATE', 'ANNOUNCEMENTS', 'AGENTS', 'SUPPORT']);
    expect(wrapper.findAll('.cs-channel-group[aria-label="PRIVATE"] .cs-channel-row')).toHaveLength(1);
    expect(wrapper.find('.cs-channel-group[aria-label="ANNOUNCEMENTS"] .cs-channel-lock').exists()).toBe(true);
    expect(wrapper.find('.cs-channel-group[aria-label="AGENTS"] .cs-channel-lock').exists()).toBe(true);

    await wrapper.get('[aria-label="Public server"]').trigger('click');
    await vi.waitFor(() => expect(wrapper.findAll('.cs-channel-row')).toHaveLength(4));
    expect(wrapper.findAll('.cs-channel-group').map(group => group.attributes('aria-label')))
      .toEqual(['ANNOUNCEMENTS', 'CHANNELS', 'SUPPORT', 'AGENTS']);
    wrapper.unmount();
  });

  it('opens an accessible, searchable public-only directory from the accessible compass control', async () => {
    // risk: tenant isolation; directory results must never expose organization servers
    invoke.mockImplementation((channel: string, arg?: unknown) => Promise.resolve(
      channel === 'conversation-servers:list' && arg === undefined
        ? [publicServer, { ...orgServer, id: 'leaked-org', name: 'Hidden organization' }]
        : invokeResult(channel, arg),
    ));
    const wrapper = mount(ConversationServersPanel, { props: { orgId: 'org-id', currentUserId: 'user', people: [] } });
    await flushPromises();
    const compass = wrapper.get('button[aria-label="Discover public servers"]');
    expect(compass.attributes('title')).toBe('Discover public servers');
    expect((compass.element as HTMLElement).tagName).toBe('BUTTON');
    await compass.trigger('click');
    expect(wrapper.find('[role="dialog"][aria-label="Discover public servers"]').exists()).toBe(true);
    expect(wrapper.findAll('.cs-discover-results li').map(row => row.text())).toEqual(['PU Public Open']);
    await wrapper.get('input[type="search"]').setValue('hidden');
    expect(wrapper.findAll('.cs-discover-results li')).toHaveLength(0);
    await wrapper.get('input[type="search"]').setValue('public');
    await wrapper.get('.cs-discover-results button').trigger('click');
    await vi.waitFor(() => expect(wrapper.find('[aria-label="general, notifications All messages"]').exists()).toBe(true));
    expect(wrapper.find('[role="dialog"]').exists()).toBe(false);
    expect(wrapper.find('.cs-rail [aria-label="Direct messages and People"]').exists()).toBe(true);
    expect(wrapper.find('.cs-rail [aria-label="Back"]').exists()).toBe(true);
    wrapper.unmount();
  });

  it('explains membership is required when a public directory result cannot be opened', async () => {
    // risk: access control; directory discovery must not imply that private membership can be bypassed
    invoke.mockImplementation((channel: string, arg?: unknown) => {
      if (channel === 'conversation-servers:channels' && arg === 'public') return Promise.reject(new Error('Request failed (403)'));
      return Promise.resolve(invokeResult(channel, arg));
    });
    const wrapper = mount(ConversationServersPanel, { props: { orgId: 'org-id', currentUserId: 'user', people: [] } });
    await flushPromises();
    // A native button exposes the same activation behavior to keyboard and pointer users.
    await wrapper.get('[aria-label="Discover public servers"]').trigger('click');
    await wrapper.get('.cs-discover-results button').trigger('click');
    await vi.waitFor(() => expect(wrapper.find('[role="alert"]').text()).toBe('Membership is required to open this public server.'));
    expect(wrapper.find('button[aria-label*="Join"]').exists()).toBe(false);
    wrapper.unmount();
  });

  it('creates a public server without an orgId', async () => {
    // risk: tenant isolation; public creation must not inherit or send an organization scope
    const wrapper = mount(ConversationServersPanel, { props: { orgId: 'current-org', currentUserId: 'user', people: [] } });
    await flushPromises();
    invoke.mockImplementation((channel: string, arg?: unknown) => channel === 'conversation-servers:create'
      ? Promise.resolve({ id: 'created-public', name: 'Open community', visibility: 'public', ownerUserId: 'user' })
      : Promise.resolve(invokeResult(channel, arg)));
    await wrapper.get('.cs-server-add').trigger('click');
    expect(wrapper.find('form[aria-label="Create server"]').exists()).toBe(true);
    await wrapper.get('input').setValue('  Open community  ');
    await wrapper.get('form[aria-label="Create server"]').trigger('submit');
    expect(invoke).toHaveBeenCalledWith('conversation-servers:create', { name: 'Open community', visibility: 'public' });
    wrapper.unmount();
  });

  it('creates an organization server using only a membership-backed organization option', async () => {
    // risk: tenant isolation; organization creation must use an authorized membership and its exact orgId
    const wrapper = mount(ConversationServersPanel, { props: { orgId: 'current-org', currentUserId: 'user', people: [] } });
    await flushPromises();
    invoke.mockImplementation((channel: string, arg?: unknown) => channel === 'org-conversations:organizations'
      ? Promise.resolve([{ orgId: 'member-org', name: 'Member org', memberCount: 2 }])
      : channel === 'conversation-servers:create'
        ? Promise.resolve({ id: 'created-org', name: 'Team hub', visibility: 'organization', orgId: 'member-org', ownerUserId: 'user' })
        : Promise.resolve(invokeResult(channel, arg)));
    // Refresh membership-backed org options before opening the dialog.
    await wrapper.setProps({ orgId: 'updated-org' });
    await flushPromises();
    await wrapper.get('.cs-server-add').trigger('click');
    await wrapper.get('input').setValue('Team hub');
    await wrapper.get('select').setValue('organization');
    const orgSelect = wrapper.findAll('select')[1];
    expect(orgSelect.findAll('option').map(option => option.text())).toEqual(['Member org']);
    await orgSelect.setValue('member-org');
    await wrapper.get('form[aria-label="Create server"]').trigger('submit');
    expect(invoke).toHaveBeenCalledWith('conversation-servers:create', {
      name: 'Team hub', visibility: 'organization', orgId: 'member-org',
    });
    wrapper.unmount();
  });

  it('does not invoke IPC for a blank name or a missing organization selection', async () => {
    // risk: invalid tenant-scoped writes; blank names and absent membership selections must be rejected
    invoke.mockImplementation((channel: string, arg?: unknown) => Promise.resolve(
      channel === 'org-conversations:organizations' ? [] : invokeResult(channel, arg),
    ));
    const wrapper = mount(ConversationServersPanel, { props: { orgId: 'current-org', currentUserId: 'user', people: [] } });
    await flushPromises();
    await wrapper.get('.cs-server-add').trigger('click');
    await wrapper.get('input').setValue('   ');
    await wrapper.get('form[aria-label="Create server"]').trigger('submit');
    expect(invoke).not.toHaveBeenCalledWith('conversation-servers:create', expect.anything());

    await wrapper.get('input').setValue('No organization');
    await wrapper.get('select').setValue('organization');
    await wrapper.get('form[aria-label="Create server"]').trigger('submit');
    expect(invoke).not.toHaveBeenCalledWith('conversation-servers:create', expect.anything());
    wrapper.unmount();
  });

  it('opens the selected server channel view and pins Back to the bottom of the rail', async () => {
    // risk: navigation; an org server opens Cloud-style channels instead of nesting the old four-column inbox
    const wrapper = mount(ConversationServersPanel, { props: { orgId: 'org-id', currentUserId: 'user', people: [] } });
    await flushPromises();
    await wrapper.get('[aria-label="Organization server"]').trigger('click');
    // The Channels container mounts immediately on selection, before async channels/preferences resolve.
    await vi.waitFor(() => expect(wrapper.find('[aria-label="team, notifications All messages"]').exists()).toBe(true));
    expect(wrapper.get('.cs-rail').element.lastElementChild?.getAttribute('aria-label')).toBe('Back');
    await wrapper.get('[aria-label="Back"]').trigger('click');
    expect(wrapper.emitted('exit')).toHaveLength(1);
    wrapper.unmount();
  });

  it('applies a notification preference to a non-selected row without switching channels', async () => {
    // risk: navigation/data accuracy; row-scoped settings must not silently change the active channel
    const organizationChannels = [
      { id: 'org-channel', serverId: 'org', name: 'team', kind: 'text', private: false, notificationLevel: 'all' },
      { id: 'private-channel', serverId: 'org', name: 'private', kind: 'text', private: true, notificationLevel: 'all' },
    ];
    invoke.mockImplementation((channel: string, arg?: unknown) => {
      if (channel === 'conversation-servers:channels' && arg === 'org') return Promise.resolve(organizationChannels);
      if (channel === 'conversation-servers:set-channel-notification') return Promise.resolve({ preference: 'nothing' });
      return Promise.resolve(invokeResult(channel, arg));
    });
    const wrapper = mount(ConversationServersPanel, { props: { orgId: 'org-id', currentUserId: 'user', people: [] } });
    await flushPromises();
    await wrapper.get('[aria-label="Organization server"]').trigger('click');
    await vi.waitFor(() => expect(wrapper.findAll('.cs-channel-row')).toHaveLength(2));

    let rows = wrapper.findAll('.cs-channel-row');
    expect(rows[0].classes()).toContain('active');
    await rows[1].get('.cs-bell').trigger('click');
    expect(wrapper.findAll('.cs-channel-row')[0].classes()).toContain('active');
    const nothing = wrapper.findAll('.cs-channel-row')[1].findAll('.cs-notification-menu button').find(button => button.text() === 'Nothing');
    expect(nothing).toBeDefined();
    await nothing!.trigger('click');

    expect(invoke).toHaveBeenCalledWith('conversation-servers:set-channel-notification', {
      serverId: 'org', channelId: 'private-channel', level: 'nothing',
    });
    await flushPromises();
    rows = wrapper.findAll('.cs-channel-row');
    expect(rows[0].classes()).toContain('active');
    expect(rows[1].classes()).not.toContain('active');
    wrapper.unmount();
  });

  it('drops an old organization directory response after the selected server switches organizations', async () => {
    // risk: tenant isolation; delayed members and channels from the prior organization must not render in the current server
    const oldDirectory = new Deferred<{ directory: { people: { userId: string; displayName: string }[] } }>();
    const oldMemberships = new Deferred<{ memberships: { userId: string; role: string }[] }>();
    let delayOldOrganization = false;
    invoke.mockImplementation((channel: string, arg?: unknown) => {
      if (channel === 'org-conversations:organizations') return Promise.resolve([
        { orgId: 'org-id', name: 'Organization' },
        { orgId: 'second-org-id', name: 'Second organization' },
      ]);
      if (channel === 'conversation-servers:list') {
        if (arg === 'org-id') return Promise.resolve([orgServer]);
        if (arg === 'second-org-id') return Promise.resolve([secondOrgServer]);
        return Promise.resolve([publicServer]);
      }
      if (channel === 'conversation-servers:channels') {
        if (arg === 'org') return Promise.resolve(channels.org);
        if (arg === 'second-org') return Promise.resolve(channels.secondOrg);
        return Promise.resolve(channels.public);
      }
      if (channel === 'conversation-servers:members' || channel === 'conversation-servers:unread') {
        return Promise.resolve(channel.endsWith(':unread') ? { channels: [] } : []);
      }
      if (channel === 'conversation-servers:channel-preference') return Promise.resolve({ preference: null, channelOverride: null });
      if (channel === 'org-conversations:directory' && arg === 'org-id') {
        return delayOldOrganization
          ? oldDirectory.promise
          : Promise.resolve({ directory: { people: [{ userId: 'old-member', displayName: 'Old organization member' }] } });
      }
      if (channel === 'org-conversations:memberships' && arg === 'org-id') {
        return delayOldOrganization ? oldMemberships.promise : Promise.resolve({ memberships: [{ userId: 'old-member', role: 'member' }] });
      }
      if (channel === 'org-conversations:directory' && arg === 'second-org-id') {
        return Promise.resolve({ directory: { people: [{ userId: 'second-member', displayName: 'Second organization member' }] } });
      }
      if (channel === 'org-conversations:memberships' && arg === 'second-org-id') {
        return Promise.resolve({ memberships: [{ userId: 'second-member', role: 'owner' }] });
      }
      return Promise.resolve(undefined);
    });

    const wrapper = mount(ConversationServersPanel, {
      props: { orgId: 'second-org-id', currentUserId: 'owner', people: [{ userId: 'second-member', displayName: 'Second organization member', role: 'owner' }] },
    });
    await flushPromises();
    delayOldOrganization = true;

    await wrapper.get('[aria-label="Organization server"]').trigger('click');
    await flushPromises();
    expect(invoke).toHaveBeenCalledWith('org-conversations:directory', 'org-id');

    await wrapper.get('[aria-label="Second organization server"]').trigger('click');
    await vi.waitFor(() => expect(wrapper.find('[aria-label="second-team, notifications All messages"]').exists()).toBe(true));
    expect(wrapper.findAll('.cs-member-name').map((member) => member.text())).toContain('Second organization member');

    oldDirectory.resolve({ directory: { people: [{ userId: 'old-member', displayName: 'Old organization member' }] } });
    oldMemberships.resolve({ memberships: [{ userId: 'old-member', role: 'member' }] });
    await flushPromises();

    expect(wrapper.find('[aria-label="second-team, notifications All messages"]').exists()).toBe(true);
    expect(wrapper.findAll('.cs-member-name').map((member) => member.text())).toContain('Second organization member');
    expect(wrapper.findAll('.cs-member-name').map((member) => member.text())).not.toContain('Old organization member');
    wrapper.unmount();
  });

  it.each([
    { groupId: 'team', kind: 'text', privateChannel: false },
    { groupId: 'private', kind: 'text', privateChannel: true },
    { groupId: 'announcements', kind: 'announcement', privateChannel: false },
    { groupId: 'agents', kind: 'a2a', privateChannel: false },
  ])('creates a $groupId channel through the validated channel-admin IPC path', async ({ groupId, kind, privateChannel }) => {
    // risk: tenant isolation and data integrity; channel creation must target the selected server with the group’s kind
    invoke.mockImplementation((channel: string, arg?: unknown) => {
      if (channel !== 'conversation-servers:create-channel') return Promise.resolve(invokeResult(channel, arg));
      const input = arg as { serverId: string; name: string; kind: string; private: boolean; memberUserIds?: string[] };
      return Promise.resolve({
        id: 'new-channel', serverId: input.serverId, name: input.name, kind: input.kind,
        private: input.private, memberUserIds: input.memberUserIds ?? [],
      });
    });
    const wrapper = mount(ConversationServersPanel, { props: {
      orgId: 'org-id', currentUserId: 'owner', people: [{ userId: 'member', displayName: 'Lee', role: 'member' }],
    } });
    await flushPromises();
    await wrapper.get('[aria-label="Organization server"]').trigger('click');
    await wrapper.get(`[aria-label="Create ${groupId} channel"]`).trigger('click');
    const dialog = wrapper.get(`[role="dialog"][aria-label="Create ${groupId} channel"]`);
    await dialog.get('input').setValue('  roadmap  ');
    if (privateChannel) await dialog.get('input[type="checkbox"]').setValue(true);
    await dialog.trigger('submit');
    await flushPromises();

    expect(invoke).toHaveBeenCalledWith('conversation-servers:create-channel', {
      serverId: 'org', name: 'roadmap', kind, private: privateChannel,
      ...(privateChannel ? { memberUserIds: ['member'] } : {}),
    });
    wrapper.unmount();
  });

  it('sends Enter to the composer source channel even after selection changes', async () => {
    // risk: privacy; an async channel switch must not redirect a message to a different destination
    let finishSend!: () => void;
    invoke.mockImplementation((channel: string, arg?: unknown) => channel === 'conversation-servers:send-message'
      ? new Promise(resolve => { finishSend = () => resolve(undefined); })
      : Promise.resolve(invokeResult(channel, arg)));
    const wrapper = mount(ConversationServersPanel, { props: { orgId: 'org-id', currentUserId: 'user', people: [] } });
    await flushPromises();
    await selectServer(wrapper, 'Public');
    const textarea = wrapper.get('textarea');
    await textarea.setValue('private message');
    await textarea.trigger('keydown', { key: 'Enter' });
    expect(invoke).toHaveBeenCalledWith('conversation-servers:send-message', {
      serverId: 'public', channelId: 'public-channel', body: 'private message',
    });

    await selectServer(wrapper, 'Organization');
    finishSend();
    await flushPromises();
    expect(invoke).toHaveBeenCalledWith('conversation-servers:send-message', {
      serverId: 'public', channelId: 'public-channel', body: 'private message',
    });
    wrapper.unmount();
  });

  it('routes a late old-composer input to its source draft, not the selected organization draft', async () => {
    // risk: draft integrity; late input from a public composer must not overwrite an organization draft
    const wrapper = mount(ConversationServersPanel, { props: { orgId: 'org-id', currentUserId: 'user', people: [] } });
    await flushPromises();
    await selectServer(wrapper, 'Public');
    const oldTextarea = wrapper.get('textarea').element as HTMLTextAreaElement;
    await selectServer(wrapper, 'Organization');
    const currentTextarea = wrapper.get('textarea');
    await currentTextarea.setValue('organization draft');

    oldTextarea.dataset.serverId = 'public';
    oldTextarea.dataset.channelId = 'public-channel';
    oldTextarea.value = 'late public input';
    oldTextarea.dispatchEvent(new Event('input', { bubbles: true }));
    await flushPromises();

    await selectServer(wrapper, 'Public');
    expect((wrapper.get('textarea').element as HTMLTextAreaElement).value).toBe('late public input');
    await selectServer(wrapper, 'Organization');
    expect((wrapper.get('textarea').element as HTMLTextAreaElement).value).toBe('organization draft');
    wrapper.unmount();
  });
});
