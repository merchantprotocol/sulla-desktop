// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Praxeic Inc.
// SPDX-License-Identifier: GPL-2.0-or-later

import { describe, expect, it, vi } from 'vitest';

import { SlackRoutingConfig } from './SlackRoutingConfig';
import { SlackRoutingSettingsClient } from './SlackRoutingSettingsClient';

describe('SlackRoutingConfig', () => {
  const config = new SlackRoutingConfig();

  it('defaults to full workspace members, ask when the repo is unclear, and notify only when needed', () => {
    expect(config.normalize({})).toEqual(config.defaults());
    expect(config.defaults()).toMatchObject({ trustMode: 'workspace_members', routing: { askWhenRepoUnclear: true, teammateDms: { notify: 'when_needed' } } });
  });

  it('keeps valid stored rules (including repo and staging link) and drops broken ones', () => {
    const state = config.normalize({
      routing:       JSON.stringify({ channels: [{ channelId: 'C1', channelName: '#factory', agentId: 'slack-product-owner', replyWhen: 'every_message', repo: 'praxeic/sulla-desktop', stagingUrl: 'https://staging.example.com' }, { agentId: 'x' }, { channelId: 'C2', replyWhen: 'bogus' }] }),
      trustMode:     'nonsense',
      pickedUserIds: 'U1, U2',
    });
    expect(state.routing.channels).toEqual([
      { channelId: 'C1', channelName: 'factory', agentId: 'slack-product-owner', replyWhen: 'every_message', repo: 'praxeic/sulla-desktop', stagingUrl: 'https://staging.example.com' },
      { channelId: 'C2', agentId: '', replyWhen: 'mentions_only' },
    ]);
    expect(state.trustMode).toBe('workspace_members');
    expect(state.pickedUserIds).toEqual(['U1', 'U2']);
  });

  it('explains duplicate channels, bad repos, bad links and an empty pick list', () => {
    const state = config.defaults();
    state.routing.channels = [
      { channelId: 'C1', agentId: '', replyWhen: 'mentions_only', repo: 'not a repo' },
      { channelId: 'C1', agentId: '', replyWhen: 'mentions_only', stagingUrl: 'staging' },
    ];
    state.trustMode = 'picked_users';
    expect(config.validate(state)).toEqual([
      'C1: repo must look like owner/name.',
      'C1 is listed twice.',
      'C1: staging link must start with https://.',
      'Pick at least one person who can give it work.',
    ]);
  });
});

describe('SlackRoutingSettingsClient', () => {
  it('saves every agreed setting key and nothing when validation fails', async() => {
    const invoke = vi.fn(async() => undefined);
    const client = new SlackRoutingSettingsClient({ invoke });
    const state = new SlackRoutingConfig().defaults();
    state.routing.channels = [{ channelId: 'C1', agentId: 'slack-product-owner', replyWhen: 'every_message', repo: '' }];
    state.ownerUserId = ' U9 ';
    expect(await client.save(state)).toEqual([]);
    expect(invoke.mock.calls).toEqual([
      ['sulla-settings-set', 'channels.slack.routing', { channels: [{ channelId: 'C1', agentId: 'slack-product-owner', replyWhen: 'every_message' }], teammateDms: { agentId: '', notify: 'when_needed' }, ownerDms: { agentId: '' }, askWhenRepoUnclear: true }, 'json'],
      ['sulla-settings-set', 'channels.slack.ownerUserId', 'U9', 'string'],
      ['sulla-settings-set', 'channels.slack.trustMode', 'workspace_members', 'string'],
      ['sulla-settings-set', 'channels.slack.directorUserIds', [], 'json'],
    ]);
    invoke.mockClear();
    state.trustMode = 'picked_users';
    expect(await client.save(state)).toHaveLength(1);
    expect(invoke).not.toHaveBeenCalled();
  });

  it('falls back to typed ids when the backend has no channel list yet', async() => {
    const client = new SlackRoutingSettingsClient({
      invoke: vi.fn(async(channel: string) => {
        if (channel === 'agent-definitions:list') return [{ slug: 'b', name: 'Beta', status: 'active' }, { slug: 'a', name: 'Alpha', status: 'active' }, { slug: 'old', name: 'Old', status: 'archive' }];
        throw new Error(`No handler registered for '${ channel }'`);
      }),
    });
    expect(await client.listChannels()).toBeNull();
    expect(await client.listAgents()).toEqual([{ slug: 'a', name: 'Alpha' }, { slug: 'b', name: 'Beta' }]);
  });
});
