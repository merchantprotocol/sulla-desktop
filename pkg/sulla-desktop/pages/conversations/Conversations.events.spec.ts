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

const ME = 'user-me';
const orgServer = { id: 'org-srv', name: 'Acme HQ', visibility: 'organization', orgId: 'org-1', ownerUserId: ME, notificationDefault: 'all' };
const publicServer = { id: 'pub-srv', name: 'Makers', visibility: 'public', ownerUserId: 'someone-else', notificationDefault: 'all' };
// A public server the viewer owns, where Cloud still reports joined:false, lists no members and refuses the read.
const ownedPublicServer = { id: 'own-srv', name: 'Community', visibility: 'public', ownerUserId: ME, notificationDefault: 'all', joined: false };
// Listed in Discover but not joined: it must stay off the rail until the viewer joins it.
const listedServer = { id: 'garden-srv', name: 'Gardeners', visibility: 'public', ownerUserId: 'someone-else', notificationDefault: 'all', discovery: 'listed' };
const textChannel = (id: string, serverId: string) => ({ id, serverId, name: id, kind: 'text', private: false, notificationLevel: 'all' });

/** A fake main process: answers every channel the page reads, records every write, and keeps server-side state. */
class FakeConversationsMain {
  readonly orgChannels = [textChannel('general', 'org-srv')];
  joined = false;
  gardenJoined = false;
  createdCount = 0;
  profilesSupported = true;
  createOutcome: 'saved' | 'not_supported' = 'saved';
  createdServer: Record<string, unknown> | null = null;
  presenceSupported = true;

  answer(channel: string, arg?: unknown): Promise<unknown> {
    switch (channel) {
    case 'org-conversations:organizations': return Promise.resolve([{ orgId: 'org-1', name: 'Acme', memberCount: 2 }]);
    case 'org-conversations:directory': return Promise.resolve({ directory: { people: [{ id: ME, name: 'Ada Owner' }, { id: 'user-bea', name: 'Bea Member' }] } });
    case 'org-conversations:participant': return Promise.resolve({ userId: ME });
    case 'org-conversations:memberships': return Promise.resolve({ memberships: [{ userId: ME, role: 'owner' }, { userId: 'user-bea', role: 'member' }] });
    case 'org-conversations:inbox': return Promise.resolve({ messages: [] });
    case 'org-conversations:contact-requests': return Promise.resolve({ requests: [] });
    case 'org-conversations:invitations': return Promise.resolve({ invitations: [] });
    case 'accounts:profile': return Promise.resolve({ id: ME, displayName: 'Ada Owner' });
    case 'sulla-cloud-connection:get-status': return Promise.resolve({ signedIn: true, channel: { state: 'connected' } });
    // The main process answers the rail with joined public servers only (Cloud's scope=joined).
    case 'conversation-servers:list': return Promise.resolve(arg === 'org-1' ? [orgServer] : [publicServer, ownedPublicServer, ...(this.gardenJoined ? [{ ...listedServer, joined: true }] : []), ...(this.createdServer ? [this.createdServer] : [])]);
    case 'conversation-servers:create':
      this.createdServer = { id: 'new-srv', name: (arg as { name: string }).name, visibility: 'public', ownerUserId: ME, notificationDefault: 'all', joined: true };
      return Promise.resolve({ server: this.createdServer, profile: this.createOutcome });
    case 'conversation-servers:profile-support': return Promise.resolve({ supported: this.profilesSupported });
    case 'conversation-servers:update-profile': return Promise.resolve({ ok: true, profile: { name: 'Community', description: '', agentPolicy: 'free', a2aEnabled: false, discovery: 'unlisted', category: null } });
    case 'conversation-servers:discover': return Promise.resolve([
      { id: listedServer.id, name: listedServer.name, visibility: 'public', discovery: 'listed', joined: this.gardenJoined,
        description: 'Seed swaps and plot plans.', category: 'small_business', agentPolicy: 'mention', a2aEnabled: true, memberCount: 214, onlineCount: 11 },
      // An older-Cloud row: no profile fields and no presence answer.
      { id: 'bots-srv', name: 'Bot Garage', visibility: 'public', discovery: 'listed', joined: false, category: 'agents_a2a' },
    ]);
    case 'conversation-servers:presence-heartbeat': return Promise.resolve(this.presenceSupported ? { ok: true, renewIntervalSeconds: 30 } : undefined);
    case 'conversation-servers:presence-release': return Promise.resolve({ ok: true, renewIntervalSeconds: null });
    case 'conversation-servers:channels': return Promise.resolve(arg === 'org-srv' ? [...this.orgChannels] : [textChannel('lobby', 'pub-srv')]);
    case 'conversation-servers:members': return Promise.resolve(arg === 'pub-srv' && this.joined ? [{ userId: ME, role: 'member' }] : []);
    case 'conversation-servers:channel-agents': return Promise.resolve([]);
    case 'conversation-servers:channel-preference': return Promise.resolve({ level: 'all', preference: null, channelOverride: null });
    case 'conversation-servers:unread': return Promise.resolve({ channels: [] });
    case 'conversation-servers:capabilities': return Promise.resolve({ conversationChannelThreads: false, conversationChannelReactions: false, conversationChannelPins: false });
    case 'conversation-servers:messages-full': return Promise.resolve({ messages: [], hasMore: false, nextBefore: null, latestSeq: 0 });
    // Cloud refuses a non-member's public channel read; the page must offer Join instead of an error.
    case 'conversation-servers:messages': return this.joined && (arg as { serverId?: string } | undefined)?.serverId !== 'own-srv' ? Promise.resolve({ messages: [], hasMore: false }) : Promise.reject(new Error('Conversation server request failed (403)'));
    case 'conversation-servers:join': if (arg === listedServer.id) this.gardenJoined = true; else this.joined = true; return Promise.resolve({ ok: true, serverId: arg });
    case 'conversation-servers:create-channel': return this.createChannel(arg as { serverId: string; name: string; kind: string; private: boolean });
    default: return Promise.resolve(undefined);
    }
  }

  private async createChannel(input: { serverId: string; name: string; kind: string; private: boolean }): Promise<unknown> {
    this.createdCount += 1;
    // Held open briefly so a second click lands while the first create is still in flight.
    await new Promise(resolve => setTimeout(resolve, 5));
    const created = { id: `${ input.name }-id`, serverId: input.serverId, name: input.name, kind: input.kind, private: input.private, memberUserIds: [ME] };
    this.orgChannels.push({ ...textChannel(created.id, created.serverId), name: created.name });
    return created;
  }
}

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

  it('draws the Discover card profile and filters by the sidebar category', async () => {
    // risk: data accuracy; cards must show Cloud's profile, no online text without presence, and the category filter must narrow the grid
    wrapper = mount(Conversations, { props: { tabId: 'tab-1' }, attachTo: document.body });
    await wrapper.get('[aria-label="Discover public servers"]').trigger('click');
    await flushPromises();
    await vi.waitFor(() => expect(wrapper!.findAll('.scard')).toHaveLength(2));

    const [garden, bots] = wrapper.findAll('.scard');
    expect(garden.get('.desc').text()).toBe('Seed swaps and plot plans.');
    expect(garden.findAll('.st > span').map(span => span.text())).toEqual(['11 online', '214 members']);
    expect(garden.find('.st .dot').exists()).toBe(true);
    expect(garden.findAll('.tags .pill').map(pill => [pill.classes().filter(name => name !== 'pill').join(), pill.text()])).toEqual([
      ['agent', 'Agents: When @mentioned'], ['acc', 'Public a2a'], ['idle', 'Small business'],
    ]);
    expect(bots.find('.desc').exists()).toBe(false);
    expect(bots.text()).not.toContain('online');
    expect(bots.findAll('.tags .pill').map(pill => pill.text())).toEqual(['Agents and a2a']);

    const rows = wrapper.findAll('nav[aria-label="Discover"] button.ch');
    expect(rows.map(row => row.get('.nm').text())).toEqual(['Featured', 'Automation', 'Small business', 'Developers', 'Creators', 'Agents and a2a', 'Support']);
    expect(rows[0].classes()).toContain('on');
    await rows[5].trigger('click');
    expect(wrapper.findAll('.scard').map(card => card.get('.bd b').text())).toEqual(['Bot Garage']);
    expect(wrapper.get('nav[aria-label="Discover"] button.ch.on .nm').text()).toBe('Agents and a2a');
    await wrapper.get('nav[aria-label="Discover"] button[data-category="support"]').trigger('click');
    expect(wrapper.findAll('.scard')).toHaveLength(0);
    expect(wrapper.text()).toContain('No public servers are listed in this category yet.');
    expect(callsTo('conversation-servers:discover')).toHaveLength(1);
  });

  it('sends the presence heartbeat only while a server is open and the window is focused', async () => {
    // risk: data accuracy + cost; presence must follow the open server and window focus, and stay silent when unsupported
    const focus = vi.spyOn(document, 'hasFocus').mockReturnValue(true);
    try {
      wrapper = mount(Conversations, { props: { tabId: 'tab-1' }, attachTo: document.body });
      await flushPromises();
      expect(callsTo('conversation-servers:presence-heartbeat')).toEqual([]); // DM home: no server open

      await openServer(wrapper, 'Open Makers · Public');
      await vi.waitFor(() => expect(callsTo('conversation-servers:presence-heartbeat')).toHaveLength(1));
      const [[, first]] = callsTo('conversation-servers:presence-heartbeat') as [string, { serverId: string; leaseId: string }][];
      expect(first.serverId).toBe('pub-srv');
      expect(first.leaseId).toMatch(/^[A-Za-z0-9_-]{8,64}$/);

      focus.mockReturnValue(false);
      window.dispatchEvent(new Event('blur'));
      await openServer(wrapper, 'Open Acme HQ · Organization');
      // Unfocused: no release for the old server and no lease for the new one.
      expect(callsTo('conversation-servers:presence-release')).toEqual([]);
      expect(callsTo('conversation-servers:presence-heartbeat')).toHaveLength(1);

      focus.mockReturnValue(true);
      window.dispatchEvent(new Event('focus'));
      await flushPromises();
      expect(callsTo('conversation-servers:presence-heartbeat').map(call => (call[1] as { serverId: string }).serverId)).toEqual(['pub-srv', 'org-srv']);

      await wrapper.get('[aria-label="Discover public servers"]').trigger('click');
      await flushPromises();
      expect(callsTo('conversation-servers:presence-release')).toEqual([['conversation-servers:presence-release', { serverId: 'org-srv', leaseId: first.leaseId }]]);
    } finally {
      focus.mockRestore();
    }
  });

  it('stays silent and keeps working when the main process has no presence channel', async () => {
    // risk: reliability; an older main process or Cloud must not show an error or retry presence
    main.presenceSupported = false;
    const focus = vi.spyOn(document, 'hasFocus').mockReturnValue(true);
    try {
      wrapper = mount(Conversations, { props: { tabId: 'tab-1' }, attachTo: document.body });
      await openServer(wrapper, 'Open Acme HQ · Organization');
      await vi.waitFor(() => expect(callsTo('conversation-servers:presence-heartbeat')).toHaveLength(1));
      await flushPromises();
      expect(wrapper.find('.composer textarea').exists()).toBe(true);
      expect(wrapper.text()).not.toMatch(/presence|online count/i);
    } finally {
      focus.mockRestore();
    }
  });
});

