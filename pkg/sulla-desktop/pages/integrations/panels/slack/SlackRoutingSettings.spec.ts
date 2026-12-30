// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Praxeic Inc.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.
// @vitest-environment jsdom
//
// risk: the Routing tab must show the approved sections and save exactly what the human picked.

import { flushPromises, mount } from '@vue/test-utils';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const invoke = vi.fn();
vi.mock('@pkg/utils/ipcRenderer', () => ({ ipcRenderer: { invoke: (...args: unknown[]) => invoke(...args) } }));

import SlackRoutingSettings from './SlackRoutingSettings.vue';

const stored = { channels: [{ channelId: 'C1', channelName: 'factory', agentId: 'slack-product-owner', replyWhen: 'every_message' }] };

describe('Slack Routing tab', () => {
  beforeEach(() => {
    invoke.mockReset();
    invoke.mockImplementation(async(channel: string, key?: string) => {
      if (channel === 'sulla-settings-get') return key === 'channels.slack.routing' ? stored : undefined;
      if (channel === 'agent-definitions:list') return [{ slug: 'slack-product-owner', name: 'Slack Product Owner', status: 'active' }];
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
});
