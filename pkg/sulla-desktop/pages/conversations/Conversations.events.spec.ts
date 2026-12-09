// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// @vitest-environment jsdom

// Integration coverage for the wired page: the real Conversations.vue, ConversationsPageController,
// controllers, gateways and DesktopConversationServersIpc, with only Electron's renderer IPC faked.
// A broken emit/listener route anywhere between a click and the IPC call fails these specs.

import { flushPromises, mount, type VueWrapper } from '@vue/test-utils';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const { invoke } = vi.hoisted(() => ({ invoke: vi.fn() }));
vi.mock('@pkg/utils/ipcRenderer', () => ({ ipcRenderer: { invoke, on: vi.fn(), removeListener: vi.fn() } }));
vi.mock('@pkg/pages/SecretaryMode.vue', () => ({ default: { name: 'SecretaryMode', render: () => null } }));

import Conversations from './Conversations.vue';
import { FakeConversationsMain } from './ConversationsPageSpecFixtures';

function callsTo(channel: string): unknown[][] {
  return invoke.mock.calls.filter(call => call[0] === channel);
}

async function openServer(wrapper: VueWrapper, label: string): Promise<void> {
  await vi.waitFor(() => expect(wrapper.find(`[aria-label="${ label }"]`).exists()).toBe(true));
  await wrapper.get(`[aria-label="${ label }"]`).trigger('click');
  await flushPromises();
}

describe('Conversations page wiring (component events → controllers → IPC)', () => {
  let main: FakeConversationsMain;
  let wrapper: VueWrapper | null = null;

  beforeEach(() => {
    main = new FakeConversationsMain();
    invoke.mockReset();
    invoke.mockImplementation((channel: string, arg?: unknown) => main.answer(channel, arg));
  });

  afterEach(() => {
    wrapper?.unmount();
    wrapper = null;
  });

  it('saves a channel bell change as that channel\'s notification preference', async () => {
    // risk: notification settings; the sidebar bell must reach set-channel-notification for the right server and channel
    wrapper = mount(Conversations, { props: { tabId: 'tab-1' }, attachTo: document.body });
    await openServer(wrapper, 'Open Acme HQ · Organization');
    await vi.waitFor(() => expect(wrapper!.find('button.bell').exists()).toBe(true));

    await wrapper.get('button.bell').trigger('click');
    const nothing = wrapper.findAll('.notify-menu button[role="menuitemradio"]').find(button => button.text().startsWith('Nothing'));
    expect(nothing).toBeDefined();
    await nothing!.trigger('click');
    await flushPromises();

    expect(callsTo('conversation-servers:set-channel-notification')).toEqual([
      ['conversation-servers:set-channel-notification', { serverId: 'org-srv', channelId: 'general', level: 'nothing' }],
    ]);
    // The managers-only "Default for everyone" group is a different write and must not fire.
    expect(callsTo('conversation-servers:set-channel-override')).toHaveLength(0);
    expect(wrapper.find('.notify-menu').exists()).toBe(false);
  });

  it.each(['sidebar bell', 'channel header bell'] as const)('waits for revocation before opening settings from the %s and requests replacement on close', async entryPoint => {
    // risk: decision authority; neither bell may expose notification controls until main confirms revocation
    let acknowledge!: (value: boolean) => void;
    const revoke = vi.fn(() => new Promise<boolean>(resolve => { acknowledge = resolve; }));
    const replace = vi.fn(async () => true);
    wrapper = mount(Conversations, { props: { tabId: 'tab-1', revokeBeforeSubview: revoke, replaceBeforeDecisionSurface: replace }, attachTo: document.body });
    await openServer(wrapper, 'Open Community · Public');

    const bell = entryPoint === 'sidebar bell' ? wrapper.get('button.bell') : wrapper.get('[aria-label="Notifications"]');
    await bell.trigger('click');
    expect(revoke).toHaveBeenCalledOnce();
    expect(wrapper.find('.notify-menu').exists()).toBe(false);

    acknowledge(true);
    await flushPromises();
    expect(wrapper.find('.notify-menu').exists()).toBe(true);
    expect(wrapper.get('.notify-menu').text()).toContain('Default for everyone');

    await bell.trigger('click');
    await flushPromises();
    expect(replace).toHaveBeenCalledOnce();
    // A successful replacement request leaves the revoked host on the non-decision settings surface.
    expect(wrapper.find('.notify-menu').exists()).toBe(true);
  });

  it.each(['sidebar bell', 'channel header bell'] as const)('keeps notification settings closed when the %s revoke acknowledgement is negative', async entryPoint => {
    // risk: fail closed; a rejected acknowledgement must never expose either bell's notification controls
    const revoke = vi.fn(async () => false);
    wrapper = mount(Conversations, { props: { tabId: 'tab-1', revokeBeforeSubview: revoke }, attachTo: document.body });
    await openServer(wrapper, 'Open Community · Public');

    const bell = entryPoint === 'sidebar bell' ? wrapper.get('button.bell') : wrapper.get('[aria-label="Notifications"]');
    await bell.trigger('click');
    await flushPromises();

    expect(revoke).toHaveBeenCalledOnce();
    expect(wrapper.find('.notify-menu').exists()).toBe(false);
  });

  it.each(['server switch', 'home rail', 'discover rail'] as const)('requests a fresh host when leaving server settings through %s', async exit => {
    // risk: authority recovery; alternate navigation must not leave this enrolled host permanently revoked
    const revoke = vi.fn(async () => true);
    const replace = vi.fn(async () => true);
    wrapper = mount(Conversations, { props: { tabId: 'tab-1', revokeBeforeSubview: revoke, replaceBeforeDecisionSurface: replace }, attachTo: document.body });
    await openServer(wrapper, 'Open Community · Public');
    await wrapper.get('[aria-label="Server settings"]').trigger('click');
    await flushPromises();
    expect(wrapper.find('.srv-notify').exists()).toBe(true);

    const navigation = exit === 'server switch'
      ? wrapper.get('[aria-label="Open Acme HQ · Organization"]')
      : exit === 'home rail'
        ? wrapper.get('[aria-label="Direct messages"]')
        : wrapper.get('[aria-label="Discover public servers"]');
    await navigation.trigger('click');
    await flushPromises();

    expect(replace).toHaveBeenCalledOnce();
  });

  it('ignores a rapid second server-settings toggle while the revoke acknowledgement is pending', async () => {
    // risk: state consistency; duplicate clicks must not toggle back to the decision surface after one revoke
    let acknowledge!: (value: boolean) => void;
    const revoke = vi.fn(() => new Promise<boolean>(resolve => { acknowledge = resolve; }));
    wrapper = mount(Conversations, { props: { tabId: 'tab-1', revokeBeforeSubview: revoke }, attachTo: document.body });
    await openServer(wrapper, 'Open Community · Public');

    const settings = wrapper.get('[aria-label="Server settings"]');
    await settings.trigger('click');
    await settings.trigger('click');
    expect(revoke).toHaveBeenCalledOnce();
    expect(wrapper.find('.srv-notify').exists()).toBe(false);

    acknowledge(true);
    await flushPromises();
    expect(wrapper.find('.srv-notify').exists()).toBe(true);
  });

  it('does not open server settings on a new server when navigation wins the pending revoke race', async () => {
    // risk: stale async intent; an acknowledgement for the old view must not open settings after a server switch
    let acknowledge!: (value: boolean) => void;
    const revoke = vi.fn(() => new Promise<boolean>(resolve => { acknowledge = resolve; }));
    const replace = vi.fn(async () => true);
    wrapper = mount(Conversations, { props: { tabId: 'tab-1', revokeBeforeSubview: revoke, replaceBeforeDecisionSurface: replace }, attachTo: document.body });
    await openServer(wrapper, 'Open Community · Public');

    await wrapper.get('[aria-label="Server settings"]').trigger('click');
    await wrapper.get('[aria-label="Open Acme HQ · Organization"]').trigger('click');
    acknowledge(true);
    await flushPromises();

    expect(wrapper.find('.srv-notify').exists()).toBe(false);
    expect(replace).toHaveBeenCalledOnce();
  });

  it('creates exactly one channel from the dialog\'s Create channel button, even on a double click', async () => {
    // risk: duplicate side effect; a double submit must not create two channels in Cloud
    wrapper = mount(Conversations, { props: { tabId: 'tab-1' }, attachTo: document.body });
    await openServer(wrapper, 'Open Acme HQ · Organization');
    await vi.waitFor(() => expect(wrapper!.find('[aria-label="Create channel"]').exists()).toBe(true));

    await wrapper.get('[aria-label="Create channel"]').trigger('click');
    await wrapper.get('#create-channel-name').setValue('design-review');
    const confirm = wrapper.get('[aria-label="Create a channel"] .mfoot .btn.pri');
    await confirm.trigger('click');
    await confirm.trigger('click');
    await vi.waitFor(() => expect(wrapper!.find('[aria-label="Create a channel"]').exists()).toBe(false));
    await flushPromises();

    expect(callsTo('conversation-servers:create-channel')).toEqual([
      ['conversation-servers:create-channel', { serverId: 'org-srv', name: 'design-review', kind: 'text', private: false }],
    ]);
    expect(main.createdCount).toBe(1);
    // The new channel is opened in the sidebar after the reload.
    expect(wrapper.find('.ch.on .nm').text()).toBe('design-review');
  });

  it('joins a public server from the locked composer and unlocks posting', async () => {
    // risk: membership; the locked composer's Join must call join for this server once, then let the member post
    wrapper = mount(Conversations, { props: { tabId: 'tab-1' }, attachTo: document.body });
    await openServer(wrapper, 'Open Makers · Public');
    await vi.waitFor(() => expect(wrapper!.find('.composer.locked').exists()).toBe(true));
    expect(wrapper.find('.composer textarea').exists()).toBe(false);
    const join = wrapper.findAll('.composer.locked button').find(button => button.text() === 'Join server');
    expect(join).toBeDefined();

    await join!.trigger('click');
    await flushPromises();

    expect(callsTo('conversation-servers:join')).toEqual([['conversation-servers:join', 'pub-srv']]);
    await vi.waitFor(() => expect(wrapper!.find('.composer textarea').exists()).toBe(true));
    expect(wrapper.find('.composer.locked').exists()).toBe(false);
  });

  it('never asks the owner of a public server to join, even with joined:false and an empty, refused history', async () => {
    // risk: membership; the owner of Sulla Community got a locked composer, no cog and a "Member" self row
    wrapper = mount(Conversations, { props: { tabId: 'tab-1' }, attachTo: document.body });
    await openServer(wrapper, 'Open Community · Public');
    await vi.waitFor(() => expect(wrapper!.find('.composer textarea').exists()).toBe(true));
    expect(wrapper.find('.composer.locked').exists()).toBe(false);
    expect(wrapper.findAll('button').some(button => button.text() === 'Join server')).toBe(false);
    expect(wrapper.find('[aria-label="Server settings"]').exists()).toBe(true);
    expect(wrapper.find('button.bell').exists()).toBe(true);
  });

  it('keeps a listed public server off the rail until it is joined from Discover, then stays on Discover with the toast', async () => {
    // risk: membership; a listed-but-not-joined server sat on the rail as if joined, with a locked composer
    wrapper = mount(Conversations, { props: { tabId: 'tab-1' }, attachTo: document.body });
    await vi.waitFor(() => expect(wrapper!.find('[aria-label="Open Makers · Public"]').exists()).toBe(true));
    expect(wrapper.find('[aria-label="Open Gardeners · Public"]').exists()).toBe(false);

    await wrapper.get('[aria-label="Discover public servers"]').trigger('click');
    await flushPromises();
    let join: ReturnType<VueWrapper['findAll']>[number] | undefined;
    await vi.waitFor(() => {
      join = wrapper!.findAll('.scard button').find(button => button.text() === 'Join');
      expect(join).toBeDefined();
    });
    expect(wrapper.find('.toast').exists()).toBe(false);
    await join!.trigger('click');
    await flushPromises();

    expect(callsTo('conversation-servers:join')).toEqual([['conversation-servers:join', 'garden-srv']]);
    // As in the mockup: the rail gains the server, Discover stays open, the card flips and the toast confirms it.
    await vi.waitFor(() => expect(wrapper!.find('[aria-label="Open Gardeners · Public"]').exists()).toBe(true));
    expect(wrapper.find('[aria-label="Open Gardeners · Public"]').attributes('aria-pressed')).toBe('false');
    expect(wrapper.find('.scard .pill.ok').text()).toBe('Joined');
    expect(wrapper.get('.toast').text()).toBe('Joined Gardeners · it\'s on your rail');
    // Organization servers are untouched by the joined-only public scope.
    expect(wrapper.find('[aria-label="Open Acme HQ · Organization"]').exists()).toBe(true);

    // Only Open (or the rail) opens it; the click also clears the toast, as in the mockup.
    const open = wrapper.findAll('.scard button').find(button => button.text() === 'Open');
    await open!.trigger('pointerdown');
    await open!.trigger('click');
    await flushPromises();
    expect(wrapper.find('.toast').exists()).toBe(false);
    await vi.waitFor(() => expect(wrapper!.find('[aria-label="Open Gardeners · Public"]').attributes('aria-pressed')).toBe('true'));
  });

  it('creates a public server with the chosen profile and says plainly when Cloud could not store it', async () => {
    // risk: data accuracy; the create payload must carry the owner's choices, and an old Cloud must not look like it saved them
    main.createOutcome = 'not_supported';
    wrapper = mount(Conversations, { props: { tabId: 'tab-1' }, attachTo: document.body });
    await vi.waitFor(() => expect(wrapper!.find('[aria-label="Create or join a server"]').exists()).toBe(true));
    await wrapper.get('[aria-label="Create or join a server"]').trigger('click');
    await wrapper.get('#create-server-name').setValue('Bakers');
    const create = wrapper.get('[aria-label="Create a server"] .mfoot .btn.pri');
    // Listed by default: no description or category yet, so nothing is sent.
    await create.trigger('click');
    await flushPromises();
    expect(callsTo('conversation-servers:create')).toHaveLength(0);
    expect(wrapper.get('[aria-label="Create a server"]').text()).toContain('Add a description');

    await wrapper.get('#create-server-description').setValue('Sourdough and schedules');
    await wrapper.get('#create-server-category').setValue('creators');
    await wrapper.findAll('[aria-label="Create a server"] .opt').find(button => button.text().startsWith('Freely'))!.trigger('click');
    // Honest preview: stored settings only, and #agents-a2a is not listed as a created channel (CLOUD-2).
    expect(wrapper.get('.mprev').text()).toContain('Agent rule: agents post freely (saved)');
    expect(wrapper.get('.mprev').text()).toContain('#agents-a2a will be enabled for this server');
    expect(wrapper.findAll('.mprev .ch .nm').map(channel => channel.text())).toEqual(['general']);
    await create.trigger('click');
    await flushPromises();

    expect(callsTo('conversation-servers:create')).toEqual([['conversation-servers:create', {
      name: 'Bakers', visibility: 'public', description: 'Sourdough and schedules', category: 'creators', discovery: 'listed', agentPolicy: 'free', a2aEnabled: true,
    }]]);
    await vi.waitFor(() => expect(wrapper!.text()).toContain('does not store server profiles yet'));
  });

  it('lets the owner edit the server profile from the settings cog and saves only the change', async () => {
    // risk: permissions and data accuracy; only managers get the editor, and the PATCH carries exactly the edited field
    wrapper = mount(Conversations, { props: { tabId: 'tab-1' }, attachTo: document.body });
    await openServer(wrapper, 'Open Makers · Public');
    expect(wrapper.find('[aria-label="Server settings"]').exists()).toBe(false);
    expect(wrapper.text()).not.toContain('Edit server profile');

    await openServer(wrapper, 'Open Community · Public');
    await vi.waitFor(() => expect(wrapper!.find('[aria-label="Server settings"]').exists()).toBe(true));
    await wrapper.get('[aria-label="Server settings"]').trigger('click');
    const edit = wrapper.findAll('button').find(button => button.text() === 'Edit server profile');
    expect(edit).toBeDefined();
    await edit!.trigger('click');
    await flushPromises();
    const dialog = () => wrapper!.get('[aria-label="Server profile"]');
    await vi.waitFor(() => expect(dialog().find('.btn.pri').attributes('disabled')).toBeUndefined());

    await dialog().findAll('.opt').find(button => button.text().startsWith('Freely'))!.trigger('click');
    await dialog().get('.btn.pri').trigger('click');
    await flushPromises();

    expect(callsTo('conversation-servers:update-profile')).toEqual([['conversation-servers:update-profile', { serverId: 'own-srv', changes: { agentPolicy: 'free' } }]]);
    await vi.waitFor(() => expect(wrapper!.find('[aria-label="Server profile"]').exists()).toBe(false));
  });

  it('keeps the profile editor read-only on a Cloud without server profiles', async () => {
    // risk: honest degradation; no write is attempted when Cloud cannot store the profile
    main.profilesSupported = false;
    wrapper = mount(Conversations, { props: { tabId: 'tab-1' }, attachTo: document.body });
    await openServer(wrapper, 'Open Community · Public');
    await vi.waitFor(() => expect(wrapper!.find('[aria-label="Server settings"]').exists()).toBe(true));
    await wrapper.get('[aria-label="Server settings"]').trigger('click');
    await wrapper.findAll('button').find(button => button.text() === 'Edit server profile')!.trigger('click');
    await flushPromises();
    await vi.waitFor(() => expect(wrapper!.get('[aria-label="Server profile"]').text()).toContain('does not store server profiles yet'));
    expect(wrapper.get('[aria-label="Server profile"] .btn.pri').attributes('disabled')).toBeDefined();
    expect(callsTo('conversation-servers:update-profile')).toHaveLength(0);
  });

  it('waits for acknowledged revocation before rendering server settings and the profile editor, then requests shell replacement on return', async () => {
    // risk: authority; server settings and the profile form must never render in the still-authorized decision host
    let mayDecide = true;
    const pendingAcks: ((ack: boolean) => void)[] = [];
    const revoke = vi.fn(() => new Promise<boolean>(resolve => pendingAcks.push(ack => {
      if (ack) mayDecide = false;
      resolve(ack);
    })));
    const replace = vi.fn(async () => true);
    wrapper = mount(Conversations, { props: { tabId: 'tab-1', revokeBeforeSubview: revoke, replaceBeforeDecisionSurface: replace }, attachTo: document.body });
    await openServer(wrapper, 'Open Community · Public');

    await wrapper.get('[aria-label="Server settings"]').trigger('click');
    expect(revoke).toHaveBeenCalledOnce();
    expect(mayDecide).toBe(true);
    expect(wrapper.find('.srv-notify').exists()).toBe(false);
    pendingAcks.shift()!(true);
    await flushPromises();
    expect(mayDecide).toBe(false);
    expect(wrapper.find('.srv-notify').exists()).toBe(true);

    await wrapper.get('.srv-edit').trigger('click');
    expect(revoke).toHaveBeenCalledTimes(2);
    expect(wrapper.find('[aria-label="Server profile"]').exists()).toBe(false);
    pendingAcks.shift()!(true);
    await flushPromises();
    expect(wrapper.find('[aria-label="Server profile"]').exists()).toBe(true);
    expect(mayDecide).toBe(false);

    await wrapper.get('[aria-label="Close"]').trigger('click');
    await flushPromises();
    expect(replace).toHaveBeenCalledOnce();
    // Until the shell swaps in a fresh host, this revoked renderer must not reveal the decision surface.
    expect(wrapper.find('[aria-label="Server profile"]').exists()).toBe(true);
  });

  it('keeps the Conversations decision surface visible when server-settings revocation is not acknowledged', async () => {
    // risk: fail closed; a lost/negative revoke acknowledgement must not expose the in-place settings subview
    const revoke = vi.fn(async () => false);
    wrapper = mount(Conversations, { props: { tabId: 'tab-1', revokeBeforeSubview: revoke }, attachTo: document.body });
    await openServer(wrapper, 'Open Community · Public');

    await wrapper.get('[aria-label="Server settings"]').trigger('click');
    await flushPromises();

    expect(revoke).toHaveBeenCalledOnce();
    expect(wrapper.find('.srv-notify').exists()).toBe(false);
    expect(wrapper.find('[aria-label="Channels"]').exists()).toBe(true);
  });

  it('draws the Discover card profile and filters by the sidebar category', async () => {
    // risk: data accuracy; cards must show Cloud's profile, no online text without presence, and the category filter must narrow the grid
    wrapper = mount(Conversations, { props: { tabId: 'tab-1' }, attachTo: document.body });
    await wrapper.get('[aria-label="Discover public servers"]').trigger('click');
    await flushPromises();
    await vi.waitFor(() => expect(wrapper!.findAll('.scard')).toHaveLength(2));

    const [garden, bots] = wrapper.findAll('.scard');
    // Cloud's profile reaches the card: description, counts, agent policy, a2a and category.
    expect(garden.text()).toContain('Seed swaps and plot plans.');
    expect(garden.text()).toMatch(/11\b.*online/);
    expect(garden.text()).toMatch(/214\b.*members/);
    expect(garden.text()).toContain('@mentioned');
    expect(garden.text()).toContain('a2a');
    // An older-Cloud row without presence never claims an online count.
    expect(bots.text()).not.toContain('online');

    // Choosing a category narrows the grid locally, without another Discover request.
    await wrapper.get('nav[aria-label="Discover"] button[data-category="agents_a2a"]').trigger('click');
    expect(wrapper.findAll('.scard')).toHaveLength(1);
    expect(wrapper.get('.scard').text()).toContain('Bot Garage');
    await wrapper.get('nav[aria-label="Discover"] button[data-category="support"]').trigger('click');
    expect(wrapper.findAll('.scard')).toHaveLength(0);
    expect(callsTo('conversation-servers:discover')).toHaveLength(1);
  });
});
