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

  // risk: unsafe link handling — insecure staging URLs are rejected and HTTPS remains accepted.
  it('requires HTTPS for optional staging URLs', () => {
    const state = config.defaults();
    state.routing.channels = [{ channelId: 'C1', agentId: '', replyWhen: 'mentions_only', stagingUrl: 'http://staging.example.com' }];
    expect(config.validate(state)).toEqual(['C1: staging link must start with https://.']);

    state.routing.channels[0].stagingUrl = 'https://staging.example.com';
    expect(config.validate(state)).toEqual([]);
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

  // risk: settings integrity — an edit during sequential IPC writes cannot mix two versions of the routing state.
  it('captures all setting values before the first asynchronous write', async() => {
    let resolveRoutingWrite!: () => void;
    const routingWrite = new Promise<void>(resolve => { resolveRoutingWrite = resolve });
    const invoke = vi.fn(async(channel: string, key?: string) => channel === 'sulla-settings-set' && key === 'channels.slack.routing' ? routingWrite : undefined);
    const client = new SlackRoutingSettingsClient({ invoke });
    const state = new SlackRoutingConfig().defaults();
    state.ownerUserId = 'U9';
    state.trustMode = 'picked_users';
    state.pickedUserIds = ['U1'];

    const saving = client.save(state);
    state.ownerUserId = 'U10';
    state.trustMode = 'anyone';
    state.pickedUserIds[0] = 'U2';
    resolveRoutingWrite();
    await saving;

    expect(invoke.mock.calls.map(call => call.slice(1, 3))).toEqual([
      ['channels.slack.routing', expect.any(Object)],
      ['channels.slack.ownerUserId', 'U9'],
      ['channels.slack.trustMode', 'picked_users'],
      ['channels.slack.directorUserIds', ['U1']],
    ]);
  });

  it('uses the legacy agent list only when the routing agent handler is missing', async() => {
    const invoke = vi.fn(async(channel: string) => {
      if (channel === 'agent-definitions:list') return [{ slug: 'b', name: 'Beta', status: 'active' }, { slug: 'a', name: 'Alpha', status: 'active' }, { slug: 'old', name: 'Old', status: 'archive' }];
      throw new Error(`No handler registered for '${ channel }'`);
    });
    const client = new SlackRoutingSettingsClient({ invoke });
    expect(await client.listChannels()).toBeNull();
    expect(await client.listAgents()).toEqual([{ slug: 'a', name: 'Alpha' }, { slug: 'b', name: 'Beta' }]);
    expect(invoke).toHaveBeenCalledWith('slack-routing:list-agents');
    expect(invoke).toHaveBeenCalledWith('agent-definitions:list');
  });

  it('prefers the Slack routing agent list and filters unavailable rows', async() => {
    const invoke = vi.fn(async(channel: string) => {
      if (channel === 'slack-routing:list-agents') return [
        { slug: 'b', name: 'Beta', status: 'active' },
        { slug: 'a', name: 'Alpha', status: 'active' },
        { slug: 'old', name: 'Old', status: 'archive' },
      ];
      return [];
    });
    const client = new SlackRoutingSettingsClient({ invoke });

    expect(await client.listAgents()).toEqual([{ slug: 'a', name: 'Alpha' }, { slug: 'b', name: 'Beta' }]);
    expect(invoke).toHaveBeenCalledWith('slack-routing:list-agents');
    expect(invoke).not.toHaveBeenCalledWith('agent-definitions:list');
  });

  it('does not use the legacy agent list when the routing list fails for another reason', async() => {
    const invoke = vi.fn(async(channel: string) => {
      if (channel === 'slack-routing:list-agents') throw new Error('Slack service unavailable');
      return [{ slug: 'legacy', name: 'Legacy agent', status: 'active' }];
    });
    const client = new SlackRoutingSettingsClient({ invoke });

    expect(await client.listAgents()).toEqual([]);
    expect(invoke).toHaveBeenCalledTimes(1);
  });

  it('normalizes Slack workspace claim status and defaults unknown values safely', async() => {
    const statuses = [
      { signingSecretConfigured: true, workspaceRegistered: false, claimStatus: 'pending' },
      { signingSecretConfigured: true, workspaceRegistered: true, claimStatus: 'verified' },
      { signingSecretConfigured: true, workspaceRegistered: false, claimStatus: 'unexpected' },
    ];
    const client = new SlackRoutingSettingsClient({ invoke: vi.fn(async() => statuses.shift()) });

    await expect(client.status()).resolves.toMatchObject({ claimStatus: 'pending' });
    await expect(client.status()).resolves.toMatchObject({ claimStatus: 'verified' });
    await expect(client.status()).resolves.toMatchObject({ claimStatus: 'unknown' });
  });
});
