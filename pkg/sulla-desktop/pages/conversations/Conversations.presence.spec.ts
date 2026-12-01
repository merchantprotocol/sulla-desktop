// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// @vitest-environment jsdom

// Presence through the wired page: the real Conversations.vue, ConversationsPageController and
// ConversationServerPresenceHeartbeat, with only Electron's renderer IPC faked. The page must lease the open
// server only while it is on screen and signed in, and release the lease whenever either stops being true.

import { flushPromises, mount, type VueWrapper } from '@vue/test-utils';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const { invoke, on } = vi.hoisted(() => ({ invoke: vi.fn(), on: vi.fn() }));
vi.mock('@pkg/utils/ipcRenderer', () => ({ ipcRenderer: { invoke, on, removeListener: vi.fn() } }));
vi.mock('@pkg/pages/SecretaryMode.vue', () => ({ default: { name: 'SecretaryMode', render: () => null } }));

import Conversations from './Conversations.vue';
import { FakeConversationsMain } from './ConversationsPageSpecFixtures';

function callsTo(channel: string): unknown[][] {
  return invoke.mock.calls.filter(call => call[0] === channel);
}

/** Delivers a Cloud status push the way main does, through the page's registered listener. */
function pushCloudStatus(status: { signedIn: boolean }): void {
  const listener = on.mock.calls.filter(call => call[0] === 'sulla-cloud-connection:status-changed').at(-1)?.[1] as ((event: unknown, value: unknown) => void) | undefined;
  expect(listener).toBeTypeOf('function');
  listener!({}, { ...status, channel: { state: 'connected' } });
}

async function openServer(wrapper: VueWrapper, label: string): Promise<void> {
  await vi.waitFor(() => expect(wrapper.find(`[aria-label="${ label }"]`).exists()).toBe(true));
  await wrapper.get(`[aria-label="${ label }"]`).trigger('click');
  await flushPromises();
}

describe('Conversations page presence (window, tab and sign-in state → presence IPC)', () => {
  let main: FakeConversationsMain;
  let wrapper: VueWrapper | null = null;

  beforeEach(() => {
    main = new FakeConversationsMain();
    invoke.mockReset();
    on.mockReset();
    invoke.mockImplementation((channel: string, arg?: unknown) => main.answer(channel, arg));
  });

  afterEach(() => {
    wrapper?.unmount();
    wrapper = null;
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
      await flushPromises();
      // Blur releases the open server's lease at once.
      expect(callsTo('conversation-servers:presence-release')).toEqual([['conversation-servers:presence-release', { serverId: 'pub-srv', leaseId: first.leaseId }]]);
      await openServer(wrapper, 'Open Acme HQ · Organization');
      // Unfocused: no second release and no lease for the new server.
      expect(callsTo('conversation-servers:presence-release')).toHaveLength(1);
      expect(callsTo('conversation-servers:presence-heartbeat')).toHaveLength(1);

      focus.mockReturnValue(true);
      window.dispatchEvent(new Event('focus'));
      await flushPromises();
      expect(callsTo('conversation-servers:presence-heartbeat').map(call => (call[1] as { serverId: string }).serverId)).toEqual(['pub-srv', 'org-srv']);

      await wrapper.get('[aria-label="Discover public servers"]').trigger('click');
      await flushPromises();
      expect(callsTo('conversation-servers:presence-release').at(-1)).toEqual(['conversation-servers:presence-release', { serverId: 'org-srv', leaseId: first.leaseId }]);
    } finally {
      focus.mockRestore();
    }
  });

  it('releases the lease once and stops renewing while its browser tab is hidden behind another', async () => {
    // risk: data accuracy; a background Conversations tab (kept mounted with v-show) must not keep the user online
    const focus = vi.spyOn(document, 'hasFocus').mockReturnValue(true);
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      wrapper = mount(Conversations, { props: { tabId: 'tab-1', isVisible: true }, attachTo: document.body });
      await openServer(wrapper, 'Open Makers · Public');
      await vi.waitFor(() => expect(callsTo('conversation-servers:presence-heartbeat')).toHaveLength(1));

      await wrapper.setProps({ isVisible: false });
      await flushPromises();
      await vi.advanceTimersByTimeAsync(5 * 60_000);
      expect(callsTo('conversation-servers:presence-release').map(call => (call[1] as { serverId: string }).serverId)).toEqual(['pub-srv']);
      expect(callsTo('conversation-servers:presence-heartbeat')).toHaveLength(1);

      await wrapper.setProps({ isVisible: true });
      await flushPromises();
      expect(callsTo('conversation-servers:presence-heartbeat')).toHaveLength(2);
    } finally {
      vi.useRealTimers();
      focus.mockRestore();
    }
  });

  it('resumes presence after a "signed out" answer when Cloud then reports the user still signed in', async () => {
    // risk: data accuracy; one stale 401 must not silence the heartbeat for the rest of the session
    main.presenceAnswer = { ok: false, reason: 'signed_out' };
    const focus = vi.spyOn(document, 'hasFocus').mockReturnValue(true);
    try {
      wrapper = mount(Conversations, { props: { tabId: 'tab-1' }, attachTo: document.body });
      await openServer(wrapper, 'Open Makers · Public');
      await vi.waitFor(() => expect(callsTo('conversation-servers:presence-heartbeat')).toHaveLength(1));
      await flushPromises();

      main.presenceAnswer = { ok: true, renewIntervalSeconds: 30 };
      pushCloudStatus({ signedIn: true });
      await flushPromises();
      expect(callsTo('conversation-servers:presence-heartbeat')).toHaveLength(2);
    } finally {
      focus.mockRestore();
    }
  });

  it('releases the open server\'s lease when Cloud reports the user signed out, and sends nothing more', async () => {
    // risk: auth + data accuracy; signing out must stop counting the user online and stop all presence requests
    const focus = vi.spyOn(document, 'hasFocus').mockReturnValue(true);
    try {
      wrapper = mount(Conversations, { props: { tabId: 'tab-1' }, attachTo: document.body });
      await openServer(wrapper, 'Open Makers · Public');
      await vi.waitFor(() => expect(callsTo('conversation-servers:presence-heartbeat')).toHaveLength(1));

      pushCloudStatus({ signedIn: false });
      await flushPromises();
      expect(callsTo('conversation-servers:presence-release').map(call => (call[1] as { serverId: string }).serverId)).toEqual(['pub-srv']);
      window.dispatchEvent(new Event('focus'));
      await flushPromises();
      expect(callsTo('conversation-servers:presence-heartbeat')).toHaveLength(1);
    } finally {
      focus.mockRestore();
    }
  });

  it('releases the lease when the page is hidden for good (window close or reload)', async () => {
    // risk: data accuracy; closing the window must not leave the user online until the TTL runs out
    const focus = vi.spyOn(document, 'hasFocus').mockReturnValue(true);
    try {
      wrapper = mount(Conversations, { props: { tabId: 'tab-1' }, attachTo: document.body });
      await openServer(wrapper, 'Open Makers · Public');
      await vi.waitFor(() => expect(callsTo('conversation-servers:presence-heartbeat')).toHaveLength(1));

      window.dispatchEvent(new Event('pagehide'));
      await flushPromises();
      expect(callsTo('conversation-servers:presence-release').map(call => (call[1] as { serverId: string }).serverId)).toEqual(['pub-srv']);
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
