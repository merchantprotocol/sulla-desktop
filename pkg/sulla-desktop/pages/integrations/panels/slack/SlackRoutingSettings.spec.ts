// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Praxeic Inc.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.
// @vitest-environment jsdom
//
// risk: the Routing tab must show the approved sections and save exactly what the human picked.

import { flushPromises, mount } from '@vue/test-utils';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import SlackRoutingSettings from './SlackRoutingSettings.vue';

const invoke = vi.fn();
const ipcEvents = vi.hoisted(() => ({ on: vi.fn(), removeListener: vi.fn() }));
vi.mock('@pkg/utils/ipcRenderer', () => ({ ipcRenderer: {
  invoke: (...args: unknown[]) => invoke(...args),
  on: (...args: unknown[]) => ipcEvents.on(...args),
  removeListener: (...args: unknown[]) => ipcEvents.removeListener(...args),
} }));
vi.mock('@pkg/composables/useTheme', async() => {
  const { ref } = await import('vue');
  return { useTheme: () => ({ isDark: ref(false) }) };
});

const stored = { channels: [{ channelId: 'C1', channelName: 'factory', agentId: 'slack-product-owner', replyWhen: 'every_message' }] };

describe('Slack Routing tab', () => {
  beforeEach(() => {
    invoke.mockReset();
    ipcEvents.on.mockClear();
    ipcEvents.removeListener.mockClear();
    invoke.mockImplementation(async(channel: string, key?: string) => {
      if (channel === 'sulla-settings-get') {
        if (key === 'channels.slack.routing') return stored;
        if (key === 'channels.slack.ownerUserId') return 'U1';
      }
      if (channel === 'slack-routing:list-agents') return [{ slug: 'slack-product-owner', name: 'Slack Product Owner', status: 'active' }];
      if (channel === 'slack-routing:list-channels') return [{ id: 'C1', name: 'factory', isMember: true }, { id: 'C2', name: 'support', isMember: false }];
      if (channel === 'slack-routing:list-users') throw new Error("No handler registered for 'slack-routing:list-users'");
      return undefined;
    });
  });

  it('shows every approved section with the stored channel and the recommended trust default', async() => {
    const wrapper = mount(SlackRoutingSettings);
    await flushPromises();
    const text = wrapper.text();
    for (const heading of ['Watched channels', 'Direct messages from teammates', 'Direct messages from you', 'Who can give it work', 'What the thread will show']) expect(text).toContain(heading);
    expect(text).toContain('+ Watch another channel');
    expect(text).toContain("Ask in the thread when the repo isn't clear");
    expect(wrapper.findAll('[data-testid="slack-channel-row"]')).toHaveLength(1);
    const channelRow = wrapper.get('[data-testid="slack-channel-row"]');
    expect((channelRow.get('select[aria-label="Channel for row 1"]').element as HTMLSelectElement).value).toBe('C1');
    expect((channelRow.get('select[aria-label="Agent for row 1"]').element as HTMLSelectElement).value).toBe('slack-product-owner');
    expect((channelRow.get('select[aria-label="Reply when for row 1"]').element as HTMLSelectElement).value).toBe('every_message');
    expect((wrapper.find('input[name="slack-trust-mode"]:checked').element as HTMLInputElement).value).toBe('workspace_members');
    // No people list from the backend yet: the owner account falls back to a typed member ID.
    expect(wrapper.find('input[placeholder^="Your Slack member ID"]').exists()).toBe(true);
  });

  it('adds a channel with repo and staging link and saves the agreed shape', async() => {
    const wrapper = mount(SlackRoutingSettings);
    await flushPromises();
    await wrapper.find('button[type="button"].border-dashed').trigger('click');
    const row = wrapper.findAll('[data-testid="slack-channel-row"]')[1];
    await row.find('select').setValue('C2');
    await row.find('input[placeholder^="Repo"]').setValue('praxeic/sulla-desktop');
    await row.find('input[placeholder^="Staging"]').setValue('https://staging.example.com');
    await wrapper.find('form').trigger('submit');
    await flushPromises();
    const routing = invoke.mock.calls.find(call => call[0] === 'sulla-settings-set' && call[1] === 'channels.slack.routing')?.[2];
    expect(routing.channels[1]).toEqual({ channelId: 'C2', channelName: 'support', agentId: '', replyWhen: 'mentions_only', repo: 'praxeic/sulla-desktop', stagingUrl: 'https://staging.example.com' });
    expect(wrapper.text()).toContain('Routing saved.');
  });

  // risk: settings integrity — a save stays on one complete snapshot and controls cannot be edited while IPC writes are in flight.
  it('saves the pre-submit snapshot and disables every routing field until the writes finish', async() => {
    let resolveRoutingWrite!: () => void;
    const routingWrite = new Promise<void>(resolve => { resolveRoutingWrite = resolve });
    const getBaseImplementation = invoke.getMockImplementation()!;
    invoke.mockImplementation(async(channel: string, ...args: unknown[]) => {
      if (channel === 'sulla-settings-set' && args[0] === 'channels.slack.routing') return routingWrite;
      return getBaseImplementation(channel, ...args);
    });

    const wrapper = mount(SlackRoutingSettings);
    await flushPromises();
    const ownerInput = wrapper.get('input[placeholder^="Your Slack member ID"]');
    await ownerInput.setValue('U9');
    await wrapper.get('form').trigger('submit');

    expect((wrapper.get('[data-testid="slack-routing-fields"]').element as HTMLFieldSetElement).disabled).toBe(true);
    await ownerInput.setValue('U10');
    resolveRoutingWrite();
    await flushPromises();

    const savedOwner = invoke.mock.calls.find(call => call[0] === 'sulla-settings-set' && call[1] === 'channels.slack.ownerUserId')?.[2];
    expect(savedOwner).toBe('U9');
    expect((wrapper.get('[data-testid="slack-routing-fields"]').element as HTMLFieldSetElement).disabled).toBe(false);
  });

  it('shows no status banner when the status handler is missing', async() => {
    const wrapper = mount(SlackRoutingSettings);
    await flushPromises();
    expect(wrapper.find('[data-testid="slack-routing-signing-secret-banner"]').exists()).toBe(false);
    expect(wrapper.find('[data-testid="slack-routing-registration-error"]').exists()).toBe(false);
  });

  it('asks for the signing secret and hides unknown registration error codes', async() => {
    const base = invoke.getMockImplementation()!;
    invoke.mockImplementation(async(channel: string, ...args: unknown[]) => channel === 'slack-routing:status'
      ? { signingSecretConfigured: false, workspaceRegistered: false, lastRegistrationError: 'unexpected_remote_error' }
      : base(channel, ...args));
    const wrapper = mount(SlackRoutingSettings);
    await flushPromises();
    expect(wrapper.find('[data-testid="slack-routing-signing-secret-banner"]').text()).toBe('Add your Slack signing secret (Account tab) to receive Slack messages');
    expect(wrapper.find('[data-testid="slack-routing-registration-error"]').text()).toBe('Slack registration failed. Try reconnecting Slack or check the Slack setup.');
    expect(wrapper.find('[data-testid="slack-routing-registration-error"]').text()).not.toContain('unexpected_remote_error');
  });

  it('shows the workspace verification hint while the first Slack event is pending', async() => {
    const base = invoke.getMockImplementation()!;
    invoke.mockImplementation(async(channel: string, ...args: unknown[]) => channel === 'slack-routing:status'
      ? { signingSecretConfigured: true, workspaceRegistered: false, claimStatus: 'pending' }
      : base(channel, ...args));
    const wrapper = mount(SlackRoutingSettings);
    await flushPromises();

    expect(wrapper.get('[data-testid="slack-routing-claim-status"]').text()).toBe('Waiting for the first Slack event to verify this workspace');
  });

  it('re-reads live registration status when main broadcasts a change', async() => {
    // risk: a freshly saved signing secret must update the visible status without leaving the Routing tab
    let registrationError: string | undefined;
    let workspaceRegistered = false;
    const base = invoke.getMockImplementation()!;
    invoke.mockImplementation(async(channel: string, ...args: unknown[]) => channel === 'slack-routing:status'
      ? { signingSecretConfigured: registrationError !== 'signing_secret_missing', workspaceRegistered, lastRegistrationError: registrationError }
      : base(channel, ...args));
    const wrapper = mount(SlackRoutingSettings);
    await flushPromises();
    expect(wrapper.find('[data-testid="slack-routing-registration-error"]').exists()).toBe(false);

    registrationError = 'ownership_mismatch';
    const listener = ipcEvents.on.mock.calls.find(([channel]) => channel === 'slack-routing:status-changed')?.[1] as (() => void) | undefined;
    expect(listener).toBeDefined();
    listener?.();
    await flushPromises();
    expect(wrapper.get('[data-testid="slack-routing-registration-error"]').text()).toContain('This Slack bot doesn’t belong to that workspace or app');
    expect(wrapper.get('[data-testid="slack-routing-registration-error"] code').text()).toBe('ownership_mismatch');

    registrationError = undefined;
    workspaceRegistered = true;
    listener?.();
    await flushPromises();
    expect(wrapper.get('[data-testid="slack-routing-registration-status"]').text()).toBe('Registered with Sulla Cloud');
    wrapper.unmount();
    expect(ipcEvents.removeListener).toHaveBeenCalledWith('slack-routing:status-changed', listener);
  });

  // Story: a person registering a Slack workspace is told what went wrong for each failure so they can fix it
  // Asked: 2026-12-30 · Source: Slack factory brief, registration errors
  // Catches: a known error code showing the raw code, the catch-all message, or another code's message
  it('explains every known registration error in its own plain words', async() => {
    const codes = [
      'workspace_claimed', 'ownership_mismatch', 'verification_unavailable', 'registration_failed', 'account_list_failed',
      'missing_team_id', 'missing_bot_id', 'missing_app_id', 'signing_secret_missing', 'invalid_signing_secret', 'secret_store_unavailable',
    ];
    const base = invoke.getMockImplementation()!;
    const messageFor = async(error: string) => {
      invoke.mockImplementation(async(channel: string, ...args: unknown[]) => channel === 'slack-routing:status'
        ? { signingSecretConfigured: true, workspaceRegistered: false, lastRegistrationError: error }
        : base(channel, ...args));
      const wrapper = mount(SlackRoutingSettings);
      await flushPromises();
      const message = wrapper.get('[data-testid="slack-routing-registration-error"]').text();
      wrapper.unmount();
      return message;
    };
    const fallback = await messageFor('unexpected_remote_error');
    const messages: string[] = [];
    for (const code of codes) {
      const message = await messageFor(code);
      expect(message, code).not.toBe('');
      expect(message, code).not.toBe(fallback);
      expect(message, code).not.toContain(code);
      messages.push(message);
    }
    expect(new Set(messages).size).toBe(codes.length);
    // The Slack-side verification outage is the same failure to the person, so it reads the same.
    const slackOutage = await messageFor('slack_verification_unavailable');
    expect(slackOutage).not.toBe(fallback);
    expect(slackOutage).toBe(await messageFor('verification_unavailable'));
  });
});
