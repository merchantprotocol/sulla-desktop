// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Praxeic Inc.
// SPDX-License-Identifier: GPL-2.0-or-later
import { describe, expect, it, vi } from 'vitest';
import { ChannelInboundDelivery } from '../../../channels/ChannelInboundDelivery';
import { InboundEventProcessor } from '../../../channels/InboundEventProcessor';
import { InboundRouterService } from '../../../channels/InboundRouterService';
import { InMemoryConversationBindingRepository } from '../../../channels/InMemoryConversationBindingRepository';
import { SlackChannelAdapter } from '../../../channels/SlackChannelAdapter';
import { SlackRoutingEventBuffer } from '../../../channels/SlackRoutingEventBuffer';
import { SlackRoutingSettingsService } from '../../../channels/SlackRoutingSettingsService';
import { SlackWorkspaceAccountRegistry } from '../../../channels/SlackWorkspaceAccountRegistry';
import { SlackWorkspaceMemberTrust } from '../../../channels/SlackWorkspaceMemberTrust';
import type { InboundMessage } from '../../../channels/types';
import { SlackWorkspaceChannelCatalog } from '../../../../main/cloud/slack/SlackWorkspaceChannelCatalog';
import { SlackRoutingIpcRegistrar } from '../../../../main/cloud/slack/SlackRoutingIpcRegistrar';
import { SlackWorkspaceRegistrar } from '../../../../main/cloud/slack/SlackWorkspaceRegistrar';
import { SlackWebApiClient } from '../../../integrations/slack/SlackWebApiClient';

const message: InboundMessage = {
  channel: 'slack', workspaceId: 'T1', conversationId: 'D1', threadKey: 'root', messageTs: 'root',
  senderId: 'U1', text: 'hello', isDirectMessage: true, eventId: 'event-1',
};
const context = { fetchRecent: async() => [] };
const channelRule = {
  channelId: 'C1', channelName: 'factory', agentId: 'factory-agent', replyWhen: 'every_message' as const,
  repo: 'praxeic/sulla-desktop', stagingUrl: 'https://staging.example.test/',
};

describe('Slack inbound normalization and deduplication', () => {
  it('accepts message, app_mention, thread_broadcast, and file_share; ignores edits and bot messages', () => {
    // risk: inbound message integrity and duplicate event delivery
    const adapter = new SlackChannelAdapter();
    const frame = { teamId: 'T1', eventId: 'event-1' };
    const base = { user: 'U1', channel: 'C1', channel_type: 'channel', ts: '1.2', text: 'hello' };
    expect(adapter.normalize({ type: 'message', ...base }, frame)?.deduplicationKey).toBe('slack:T1:C1:1.2');
    expect(adapter.normalize({ type: 'app_mention', ...base }, { ...frame, eventId: 'event-2' })?.isAppMention).toBe(true);
    expect(adapter.normalize({ type: 'message', subtype: 'thread_broadcast', ...base }, frame)).not.toBeNull();
    expect(adapter.normalize({ type: 'message', subtype: 'file_share', ...base }, frame)).not.toBeNull();
    expect(adapter.normalize({ type: 'message', subtype: 'message_changed', ...base }, frame)).toBeNull();
    expect(adapter.normalize({ type: 'message', bot_id: 'B1', ...base }, frame)).toBeNull();
  });

  it('delivers a message/app_mention pair once even with different Slack event ids', async() => {
    // risk: duplicate messages triggering duplicate agent work
    const receipts = new InMemoryConversationBindingRepository();
    const router = { route: vi.fn(async() => ({ binding: { kind: 'inbox', channel: 'slack', workspaceId: 'T1', conversationId: 'C1', target: { kind: 'chat', threadId: 'thread-1' } }, content: 'hello', trustLevel: 'directive' as const })) };
    const delivery = { deliver: vi.fn(async() => {}) };
    const processor = new InboundEventProcessor(new SlackChannelAdapter(), receipts, router as any, delivery);
    const event = { user: 'U1', channel: 'C1', channel_type: 'channel', ts: '1.2', text: 'hello' };
    await processor.handle({ id: 'q1', teamId: 'T1', eventId: 'e1', event: { type: 'message', ...event } });
    await processor.handle({ id: 'q2', teamId: 'T1', eventId: 'e2', event: { type: 'app_mention', ...event } });
    expect(router.route).toHaveBeenCalledTimes(1);
    expect(delivery.deliver).toHaveBeenCalledTimes(1);
  });

  it('delivers chat messages on the bound agent websocket channel', async() => {
    // risk: replies reaching the wrong agent conversation
    const bus = { send: vi.fn(async() => true) };
    const chat = { send: vi.fn(async() => {}) };
    await new ChannelInboundDelivery(chat, { send: vi.fn(async() => {}) }).deliver({
      kind: 'channel', channel: 'slack', workspaceId: 'T1', conversationId: 'C1', agentId: 'specialist-agent',
      target: { kind: 'chat', threadId: 'thread-1' },
    }, message, 'content', 'directive');
    expect(chat.send).toHaveBeenCalledWith('thread-1', 'content', expect.any(Object), 'specialist-agent');
    expect(bus.send).not.toHaveBeenCalled();
  });
});

describe('Slack workspace membership trust', () => {
  const activeMember = { id: 'U1', team_id: 'T1' };

  it('trusts active and matching enterprise members but rejects guests, external users, bots, and deleted accounts', async() => {
    // risk: only members of the Slack workspace can obtain directive authority
    const accounts = new SlackWorkspaceAccountRegistry();
    accounts.register('T1', 'account-1');
    const api = { userInfo: vi.fn()
      .mockResolvedValueOnce({ user: activeMember })
      .mockResolvedValueOnce({ user: { id: 'U2', team_id: 'T2', enterprise_user: { teams: ['T1', 'T2'] } } })
      .mockResolvedValueOnce({ user: { id: 'U3', team_id: 'T1', is_restricted: true } })
      .mockResolvedValueOnce({ user: { id: 'U4', team_id: 'T1', is_ultra_restricted: true } })
      .mockResolvedValueOnce({ user: { id: 'U5', team_id: 'T2' } })
      .mockResolvedValueOnce({ user: { id: 'U6', team_id: 'T1', is_stranger: true } })
      .mockResolvedValueOnce({ user: { id: 'U7', team_id: 'T1', is_bot: true } })
      .mockResolvedValueOnce({ user: { id: 'U8', team_id: 'T1', is_app_user: true } })
      .mockResolvedValueOnce({ user: { id: 'U9', team_id: 'T1', deleted: true } }) };
    const trust = new SlackWorkspaceMemberTrust(api as any, accounts, { issue: vi.fn(async() => ({} as any)) }, { allows: async() => false });
    expect(await trust.allows(message)).toBe(true);
    expect(await trust.allows({ ...message, senderId: 'U2' })).toBe(true);
    for (const senderId of ['U3', 'U4', 'U5', 'U6', 'U7', 'U8', 'U9']) {
      expect(await trust.allows({ ...message, senderId })).toBe(false);
    }
  });

  it('fails closed on lookup errors and caches the negative result without logging error details', async() => {
    // risk: Slack API outage must not create directive authority
    const accounts = new SlackWorkspaceAccountRegistry();
    accounts.register('T1', 'account-1');
    const api = { userInfo: vi.fn().mockRejectedValue(new Error('opaque private details')) };
    const logger = { warn: vi.fn() };
    const trust = new SlackWorkspaceMemberTrust(api as any, accounts, { issue: vi.fn(async() => ({} as any)) }, { allows: async() => false }, undefined, Date.now, logger);
    expect(await trust.allows(message)).toBe(false);
    expect(await trust.allows(message)).toBe(false);
    expect(api.userInfo).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(logger.warn.mock.calls)).not.toContain('opaque private details');
  });

  it.each([
    ['workspace_members', false, 'workspace_members'],
    ['anyone', true, 'anyone'],
    ['picked_users', false, 'picked_users'],
  ] as const)('applies trustMode=%s to nonmember senders', async(_label, expected, trustMode) => {
    // risk: trust settings must not accidentally grant or remove directive authority
    const accounts = new SlackWorkspaceAccountRegistry();
    accounts.register('T1', 'account-1');
    const trust = new SlackWorkspaceMemberTrust({ userInfo: vi.fn(async() => ({ user: { id: 'U1', team_id: 'T2' } })) } as any,
      accounts, { issue: async() => ({} as any) }, { allows: async() => false }, { getOwnerUserId: async() => undefined, getTrustMode: async() => trustMode });
    expect(await trust.allows(message)).toBe(expected);
  });

  it('uses directorUserIds in picked_users mode and treats the configured owner as trusted', async() => {
    // risk: explicit user picks and owner authority remain deterministic
    const settings = { getOwnerUserId: async() => 'U1', getTrustMode: async() => 'picked_users' as const };
    const trust = new SlackWorkspaceMemberTrust({ userInfo: vi.fn() } as any, new SlackWorkspaceAccountRegistry(), { issue: vi.fn() } as any,
      { allows: async(candidate: InboundMessage) => candidate.senderId === 'U2' }, settings);
    expect(await trust.allows(message)).toBe(true);
    expect(await trust.allows({ ...message, senderId: 'U2' })).toBe(true);
  });
});

describe('Slack routing settings and inbound agent routing', () => {
  it('creates a per-channel agent thread and emits the stable routing line', async() => {
    // risk: channel-specific work must reach its configured agent with stable routing metadata
    const bindings = new InMemoryConversationBindingRepository();
    const create = vi.fn(async(_title: string, metadata: { conversationId: string; kind: string; agentId?: string }) => `thread-${metadata.kind}-${metadata.conversationId}`);
    const settings = {
      getSettings: async() => ({ channels: [channelRule], askWhenRepoUnclear: true }),
      getOwnerUserId: async() => undefined,
      getTrustMode: async() => 'workspace_members' as const,
    };
    const events = new SlackRoutingEventBuffer();
    const router = new InboundRouterService(bindings, { allows: async() => true }, { create } as any, context, undefined, settings, events);
    const result = await router.route({ ...message, conversationId: 'C1', threadKey: '1', isDirectMessage: false });
    expect(result?.binding).toMatchObject({ kind: 'channel', agentId: 'factory-agent', target: { kind: 'chat', threadId: 'thread-channel-C1' } });
    expect(result?.content).toContain('Routing: repo=praxeic/sulla-desktop; stagingUrl=https://staging.example.test/; replyWhen=every_message; askWhenRepoUnclear=true');
    expect(result?.content.indexOf('repo=')).toBeLessThan(result?.content.indexOf('stagingUrl='));
    expect(create).toHaveBeenCalledWith('Slack · factory', expect.objectContaining({ kind: 'channel', agentId: 'factory-agent' }));
    expect(events.list()).toMatchObject([{ status: 'routed', channelName: 'factory', summary: 'Slack channel message routed' }]);
  });

  it('applies mentions_only to app_mention or an explicit bot mention only', async() => {
    // risk: the agent must not wake on ordinary channel traffic when configured for mentions
    const accounts = new SlackWorkspaceAccountRegistry();
    accounts.register('T1', 'account-1', 'B1');
    const settings = { getSettings: async() => ({ channels: [{ ...channelRule, replyWhen: 'mentions_only' as const }], askWhenRepoUnclear: false }), getOwnerUserId: async() => undefined };
    const create = vi.fn(async(_title: string, metadata: { kind: string; conversationId: string }) => `${metadata.kind}-${metadata.conversationId}-${create.mock.calls.length}`);
    const router = new InboundRouterService(new InMemoryConversationBindingRepository(), { allows: async() => true }, { create } as any, context, accounts, settings as any);
    const ordinary = await router.route({ ...message, conversationId: 'C1', isDirectMessage: false });
    expect(ordinary?.binding.kind).toBe('inbox');
    expect(ordinary?.binding.agentId).toBeUndefined();
    const mention = await router.route({ ...message, conversationId: 'C1', isDirectMessage: false, isAppMention: true, eventId: 'event-2' });
    expect(mention?.binding).toMatchObject({ kind: 'channel', agentId: 'factory-agent' });
    const botMention = await router.route({ ...message, conversationId: 'C2', isDirectMessage: false, text: 'please <@B1> help', eventId: 'event-3' });
    expect(botMention?.binding.kind).toBe('inbox');
    const secondRuleSettings = { getSettings: async() => ({ channels: [{ ...channelRule, channelId: 'C2', replyWhen: 'mentions_only' as const }], askWhenRepoUnclear: false }), getOwnerUserId: async() => undefined };
    const mentionRouter = new InboundRouterService(new InMemoryConversationBindingRepository(), { allows: async() => true }, { create: async() => 'mention-thread' }, context, accounts, secondRuleSettings as any);
    const botMentionRouted = await mentionRouter.route({ ...message, conversationId: 'C2', isDirectMessage: false, text: 'please <@B1> help', eventId: 'event-4' });
    expect(botMentionRouted?.binding).toMatchObject({ kind: 'channel', agentId: 'factory-agent' });
  });

  it('routes owner DMs to ownerDms.agentId as directives and teammate DMs with notify policy', async() => {
    // risk: owner instructions and teammate escalation policy must use separate destinations
    const ownerRouter = new InboundRouterService(new InMemoryConversationBindingRepository(), { allows: async() => false }, { create: async() => 'owner-thread' }, context,
      undefined, { getSettings: async() => ({ channels: [], ownerDms: { agentId: 'owner-agent' }, askWhenRepoUnclear: true }), getOwnerUserId: async() => 'U1' } as any);
    const owner = await ownerRouter.route(message);
    expect(owner?.binding).toMatchObject({ kind: 'dm_person', agentId: 'owner-agent' });
    expect(owner?.trustLevel).toBe('directive');
    const teammateRouter = new InboundRouterService(new InMemoryConversationBindingRepository(), { allows: async() => false }, { create: async() => 'teammate-thread' }, context,
      undefined, { getSettings: async() => ({ channels: [], teammateDms: { agentId: 'triage-agent', notify: 'when_needed' }, askWhenRepoUnclear: false }), getOwnerUserId: async() => 'OWNER' } as any);
    const teammate = await teammateRouter.route(message);
    expect(teammate?.binding).toMatchObject({ agentId: 'triage-agent' });
    expect(teammate?.trustLevel).toBe('information_only');
    expect(teammate?.content).toContain('Routing: notify=when_needed; askWhenRepoUnclear=false');
    expect(teammate?.content).toContain('notify/notify_user');
  });

  it('preserves unmatched channel inbox and unmatched DM behavior', async() => {
    // risk: unconfigured Slack sources must preserve existing fallback behavior
    const bindings = new InMemoryConversationBindingRepository();
    const router = new InboundRouterService(bindings, { allows: async() => true }, { create: vi.fn()
      .mockResolvedValueOnce('inbox-thread').mockResolvedValueOnce('dm-thread') } as any, context,
    undefined, { getSettings: async() => ({ channels: [], askWhenRepoUnclear: false }), getOwnerUserId: async() => undefined } as any);
    const first = await router.route({ ...message, conversationId: 'C1', threadKey: '1', isDirectMessage: false });
    const second = await router.route({ ...message, conversationId: 'C2', threadKey: '1', isDirectMessage: false });
    const direct = await router.route(message);
    expect(first?.binding).toMatchObject({ kind: 'inbox', target: { kind: 'chat', threadId: 'inbox-thread' } });
    expect(second?.binding.target).toEqual(first?.binding.target);
    expect(direct?.binding).toMatchObject({ kind: 'dm_person', target: { kind: 'chat', threadId: 'dm-thread' } });
    expect(direct?.binding.agentId).toBeUndefined();
  });

  it('keeps existing thread bindings ahead of new routing rules', async() => {
    // risk: Slack replies must continue the original agent/job conversation
    const bindings = new InMemoryConversationBindingRepository();
    const binding = await bindings.save({ kind: 'thread_reply', channel: 'slack', workspaceId: 'T1', conversationId: 'C1', threadKey: 'root',
      agentId: 'bound-agent', target: { kind: 'chat', threadId: 'existing-thread' } });
    const create = vi.fn(async() => 'should-not-create');
    const router = new InboundRouterService(bindings, { allows: async() => true }, { create } as any, context, undefined,
      { getSettings: async() => ({ channels: [channelRule], askWhenRepoUnclear: false }), getOwnerUserId: async() => undefined } as any);
    const result = await router.route({ ...message, conversationId: 'C1', threadKey: 'root', isDirectMessage: false });
    expect(result?.binding).toEqual(binding);
    expect(create).not.toHaveBeenCalled();
  });

  it('drops malformed routing values once and retains the valid entries', async() => {
    // risk: malformed persisted settings must not route to an unintended agent
    const settingsData = {
      channels: [channelRule, { channelId: '', agentId: 'bad', replyWhen: 'every_message' }],
      teammateDms: { agentId: 'bad', notify: 'maybe' }, ownerDms: { agentId: '' }, askWhenRepoUnclear: 'yes',
    };
    const settings = { get: vi.fn(async(property: string) => property === 'channels.slack.routing' ? settingsData : undefined) };
    const logger = { warn: vi.fn() };
    const service = new SlackRoutingSettingsService(settings as any, logger);
    expect(await service.getSettings()).toEqual({ channels: [channelRule], askWhenRepoUnclear: false });
    await service.getSettings();
    expect(logger.warn).toHaveBeenCalledTimes(1);
  });
});

describe('Slack settings read-only IPC and data sources', () => {
  it('registers only the four requested read-only routes', async() => {
    // risk: routing configuration changes remain on the existing settings IPC
    const handlers = new Map<string, (...args: any[]) => any>();
    const ipc = { handle: (name: string, handler: (...args: any[]) => any) => handlers.set(name, handler) };
    const registrar = { status: () => ({ signingSecretConfigured: true, workspaceRegistered: true }) };
    const events = new SlackRoutingEventBuffer();
    events.record('factory', 'Slack channel message routed', 'routed');
    new SlackRoutingIpcRegistrar({ listChannels: async() => [{ id: 'C1', name: 'factory', isMember: true }], listUsers: async() => [{ id: 'U1', name: 'owner' }] }, events, registrar as any).register(ipc as any);
    expect([...handlers.keys()]).toEqual(['slack-routing:list-channels', 'slack-routing:list-users', 'slack-routing:recent-events', 'slack-routing:status']);
    expect(await handlers.get('slack-routing:list-channels')?.()).toEqual([{ id: 'C1', name: 'factory', isMember: true }]);
    expect(await handlers.get('slack-routing:list-users')?.()).toEqual([{ id: 'U1', name: 'owner' }]);
    expect(await handlers.get('slack-routing:recent-events')?.()).toMatchObject([{ status: 'routed' }]);
    expect(await handlers.get('slack-routing:status')?.()).toMatchObject({ signingSecretConfigured: true, workspaceRegistered: true });
  });

  it('paginates public/private channels and users for credential-capable accounts even when their connected flag is false', async() => {
    // risk: settings pickers must use all vault-backed Slack credential accounts and avoid truncation
    const api = {
      authTest: vi.fn(async() => ({ team_id: 'T1' })),
      conversationsList: vi.fn().mockResolvedValueOnce({ channels: [{ id: 'C1', name: 'factory', is_member: true, is_private: false }], response_metadata: { next_cursor: 'next' } })
        .mockResolvedValueOnce({ channels: [{ id: 'C2', name: 'private', is_member: false, is_private: true }], response_metadata: { next_cursor: '' } }),
      usersList: vi.fn().mockResolvedValueOnce({ members: [{ id: 'U1', name: 'owner' }], response_metadata: { next_cursor: 'next' } })
        .mockResolvedValueOnce({ members: [{ id: 'U2', name: 'teammate' }], response_metadata: { next_cursor: '' } }),
    };
    const catalog = new SlackWorkspaceChannelCatalog(api as any,
      { getAccounts: async() => [{ account_id: 'a1', connected: false, credentialRequired: true }] } as any,
      { issue: async() => ({} as any) }, { warn: vi.fn() });
    expect(await catalog.listChannels()).toEqual([{ id: 'C1', name: 'factory', isMember: true }, { id: 'C2', name: 'private', isMember: false }]);
    expect(await catalog.listUsers()).toEqual([{ id: 'U1', name: 'owner' }, { id: 'U2', name: 'teammate' }]);
    expect(api.conversationsList).toHaveBeenNthCalledWith(2, 'next', {}, 'a1');
    expect(api.usersList).toHaveBeenNthCalledWith(2, 'next', {}, 'a1');
  });

  it('passes a changed signing secret to registration and never includes it in log output', async() => {
    // risk: Slack signing secret must reach Cloud in the signed registration body but never application logs
    const secret = 'fake-signing-secret-0000';
    const logger = { warn: vi.fn(), info: vi.fn() };
    const cloud = { registerWorkspace: vi.fn(async() => ({ ok: true as const, signingSecretStored: true })) };
    const registrar = new SlackWorkspaceRegistrar(cloud as any, new SlackWorkspaceAccountRegistry(), {
      getAccounts: async() => [{ account_id: 'a1', connected: false, credentialRequired: true }],
      getIntegrationValue: async() => null,
    } as any, { issue: async() => ({} as any) }, {
      authTest: async() => ({ team_id: 'T1', bot_id: 'B1' }),
      botsInfo: async() => ({ bot: { app_id: 'A1' } }),
    } as any, { read: async() => secret }, logger);
    await registrar.registerConnectedWorkspaces();
    expect(cloud.registerWorkspace).toHaveBeenCalledWith('A1', 'T1', secret);
    expect(registrar.status()).toMatchObject({ signingSecretConfigured: true, workspaceRegistered: true });
    expect(JSON.stringify(logger.warn.mock.calls)).not.toContain(secret);
    expect(JSON.stringify(logger.info.mock.calls)).not.toContain(secret);
    expect(JSON.stringify(logger.warn.mock.calls)).toContain('connection_status_false_credential_account_attempted');
  });

  it('logs a reason code for accounts skipped before Slack API registration', async() => {
    // risk: misconfigured/unsupported accounts cannot silently prevent webhook registration
    const logger = { warn: vi.fn(), info: vi.fn() };
    const registrar = new SlackWorkspaceRegistrar({ registerWorkspace: vi.fn() } as any, new SlackWorkspaceAccountRegistry(), {
      getAccounts: async() => [{ account_id: 'empty', connected: false, credentialRequired: false }],
      getIntegrationValue: async() => null,
    } as any, { issue: async() => ({} as any) }, {} as any, { read: async() => undefined }, logger);
    await registrar.registerConnectedWorkspaces();
    expect(logger.warn).toHaveBeenCalledWith('[SlackWorkspaceRegistrar] workspace_registration_skipped', expect.objectContaining({ reason: 'credential_not_required', accountId: 'empty' }));
    expect(registrar.status()).toMatchObject({ signingSecretConfigured: false, workspaceRegistered: false });
  });

  it('sends Slack API list methods through their normal broker-backed Web API shape', async() => {
    // risk: routing API calls must remain account-scoped and omit archived channels
    const transport = { call: vi.fn(async() => ({ status: 200, body: { ok: true, channels: [] } })) };
    const api = new SlackWebApiClient(transport as any, { resolve: vi.fn(async() => 'a1') } as any);
    await api.conversationsList('next', {} as any, 'a1');
    expect(transport.call).toHaveBeenCalledWith(expect.objectContaining({
      accountId: 'a1', method: 'conversations.list',
      body: { types: 'public_channel,private_channel', exclude_archived: true, limit: 200, cursor: 'next' },
    }));
    await api.usersList('next', {} as any, 'a1');
    expect(transport.call).toHaveBeenLastCalledWith(expect.objectContaining({ method: 'users.list', body: { limit: 200, cursor: 'next' } }));
  });
});
