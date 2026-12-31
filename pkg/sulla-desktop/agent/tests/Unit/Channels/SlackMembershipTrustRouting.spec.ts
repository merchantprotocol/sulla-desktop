// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2026 Praxeic Inc.
// SPDX-License-Identifier: GPL-2.0-or-later
import { describe, expect, it, vi } from 'vitest';
import { ChannelInboundDelivery } from '../../../channels/ChannelInboundDelivery';
import { InboundEventProcessor } from '../../../channels/InboundEventProcessor';
import { InboundRouterService } from '../../../channels/InboundRouterService';
import { InMemoryConversationBindingRepository } from '../../../channels/InMemoryConversationBindingRepository';
import { SlackChannelAdapter } from '../../../channels/SlackChannelAdapter';
import { SlackRoutingDeliveryObserver } from '../../../channels/SlackRoutingDeliveryObserver';
import { SlackRoutingSettingsService } from '../../../channels/SlackRoutingSettingsService';
import { SlackWorkspaceAccountRegistry } from '../../../channels/SlackWorkspaceAccountRegistry';
import { SlackWorkspaceMemberTrust } from '../../../channels/SlackWorkspaceMemberTrust';
import type { InboundMessage } from '../../../channels/types';
import { ConversationServersA2aDeliveryEventStore } from '../../../../main/cloud/ConversationServersA2aDeliveryObserver';
import { SlackA2aEnvelopeAdapter } from '../../../../main/cloud/slack/SlackA2aEnvelopeAdapter';
import { ConversationHistorySlackThreadFactory } from '../../../../main/cloud/slack/SlackInboundServices';
import { SlackCloudClient } from '../../../../main/cloud/slack/SlackCloudClient';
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

function envelopeAdapter() {
  const threadIds: string[] = [];
  return {
    threadIds,
    adapter: new SlackA2aEnvelopeAdapter({
      getOrCreateLocalThreadId: async(_serverId, _channelId, _threadRootId, agentId) => {
        threadIds.push(agentId);
        return `local:${agentId}`;
      },
    }),
  };
}

function settings(overrides: Record<string, unknown> = {}, ownerUserId?: string) {
  return {
    getSettings: async() => ({ channels: [], askWhenRepoUnclear: false, ...overrides }),
    getOwnerUserId: async() => ownerUserId,
    getTrustMode: async() => 'workspace_members' as const,
  };
}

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

  it('deduplicates message/app_mention pairs in the A2A inbox using the ts-based origin id', async() => {
    // risk: duplicate Slack event ids must not trigger duplicate agent work
    const receipts = new InMemoryConversationBindingRepository();
    const threads = envelopeAdapter();
    const router = new InboundRouterService(receipts, { allows: async() => true }, { create: async() => 'unused' } as any,
      context, undefined, settings({ channels: [channelRule] }), threads.adapter);
    const received: string[] = [];
    const a2a = { receiveRemoteA2a: vi.fn(async(envelope: any) => {
      const eventId = envelope.origin.eventId;
      if (received.includes(eventId)) return 'duplicate' as const;
      received.push(eventId);
      return 'queued' as const;
    }) };
    const acknowledgements: string[][] = [];
    const processor = new InboundEventProcessor(new SlackChannelAdapter(), receipts, router as any, { deliver: vi.fn() },
      async ids => { acknowledgements.push(ids); }, a2a);
    const claimReceipt = vi.spyOn(receipts, 'claimReceipt');
    const event = { user: 'U1', channel: 'C1', channel_type: 'channel', ts: '1.2', text: 'hello' };
    await processor.handle({ id: 'q1', teamId: 'T1', eventId: 'event-1', event: { type: 'message', ...event } });
    await processor.handle({ id: 'q2', teamId: 'T1', eventId: 'event-2', event: { type: 'app_mention', ...event } });
    expect(a2a.receiveRemoteA2a).toHaveBeenCalledTimes(2);
    expect(a2a.receiveRemoteA2a.mock.calls.map(([envelope]) => envelope.origin.eventId)).toEqual([
      'slack:T1:C1:1.2', 'slack:T1:C1:1.2',
    ]);
    expect(received).toEqual(['slack:T1:C1:1.2']);
    expect(claimReceipt.mock.calls).toEqual([['slack', 'event-1'], ['slack', 'event-2']]);
    expect(acknowledgements).toEqual([['q1'], ['q2']]);
  });

  it('claims a legacy receipt before routing so a redelivery cannot repeat routing work', async() => {
    // risk: duplicate legacy events must not create bindings or fetch Slack context twice
    const receipts = new InMemoryConversationBindingRepository();
    const route = vi.fn(async() => ({
      binding: { kind: 'inbox' as const, channel: 'slack' as const, workspaceId: 'T1', conversationId: 'C1', target: { kind: 'chat' as const, threadId: 'thread-1' } },
      trustLevel: 'directive' as const, content: 'message', status: 'routed' as const, channelName: 'C1',
    }));
    const deliver = vi.fn(async() => {});
    const acknowledged: string[][] = [];
    const processor = new InboundEventProcessor(new SlackChannelAdapter(), receipts, { route } as any,
      { deliver } as any, async ids => { acknowledged.push(ids); });
    const frame = { id: 'queue-1', teamId: 'T1', eventId: 'same-event', event: {
      type: 'message', user: 'U1', channel: 'C1', channel_type: 'channel', ts: '1.2', text: 'hello',
    } };

    await processor.handle(frame);
    await processor.handle(frame);

    expect(route).toHaveBeenCalledTimes(1);
    expect(deliver).toHaveBeenCalledTimes(1);
    expect(acknowledged).toEqual([['queue-1'], ['queue-1']]);
  });

  it('delivers a mentions-only bot mention once when Slack sends both message and app_mention copies', async() => {
    // risk: Slack's parallel message/app_mention events must not create duplicate agent work
    const accounts = new SlackWorkspaceAccountRegistry();
    accounts.register('T1', 'account-1', 'UBOT', 'BBOT');
    const router = new InboundRouterService(new InMemoryConversationBindingRepository(), { allows: async() => true },
      { create: async() => 'unused' } as any, context, accounts,
      settings({ channels: [{ ...channelRule, replyWhen: 'mentions_only' }] }), envelopeAdapter().adapter);
    const received: unknown[] = [];
    const a2a = { receiveRemoteA2a: vi.fn(async(envelope: unknown) => { received.push(envelope); return 'queued' as const; }) };
    const processor = new InboundEventProcessor(new SlackChannelAdapter(accounts), new InMemoryConversationBindingRepository(), router as any,
      { deliver: vi.fn() }, undefined, a2a);
    const event = { user: 'U1', channel: 'C1', channel_type: 'channel', ts: '1.2', text: '<@UBOT> please help' };

    await processor.handle({ id: 'message-copy', teamId: 'T1', eventId: 'event-message', event: { type: 'message', ...event } });
    await processor.handle({ id: 'mention-copy', teamId: 'T1', eventId: 'event-mention', event: { type: 'app_mention', ...event } });

    expect(a2a.receiveRemoteA2a).toHaveBeenCalledTimes(1);
    expect(received).toHaveLength(1);
    expect((received[0] as any).origin.eventId).toBe('slack:T1:C1:1.2');
  });

  it('selects the A2A route before consulting an existing Slack thread binding', async() => {
    // risk: configured A2A follow-ups must not drift back into a Slack-only conversation
    const bindings = new InMemoryConversationBindingRepository();
    const oldBinding = await bindings.save({ kind: 'thread_reply', channel: 'slack', workspaceId: 'T1', conversationId: 'C1', threadKey: '1',
      target: { kind: 'chat', threadId: 'legacy-thread' } });
    const threads = envelopeAdapter();
    const router = new InboundRouterService(bindings, { allows: async() => true }, { create: async() => 'unused' } as any,
      context, undefined, settings({ channels: [channelRule] }), threads.adapter);

    const result = await router.route({ ...message, conversationId: 'C1', threadKey: '1', isDirectMessage: false });

    expect(result?.a2aEnvelope?.recipientLocalAgentId).toBe('factory-agent');
    expect(result?.binding).toBeUndefined();
    expect(oldBinding.target).toEqual({ kind: 'chat', threadId: 'legacy-thread' });
    expect(threads.threadIds).toEqual(['factory-agent']);
  });

  it('delivers existing chat bindings on the bound agent websocket channel', async() => {
    // risk: existing Slack replies must not land in the default agent conversation
    const chat = { send: vi.fn(async() => {}) };
    await new ChannelInboundDelivery(chat, { send: vi.fn(async() => {}) }).deliver({
      kind: 'inbox', channel: 'slack', workspaceId: 'T1', conversationId: 'C1', agentId: 'specialist-agent',
      target: { kind: 'chat', threadId: 'thread-1' },
    }, message, 'content', 'directive');
    expect(chat.send).toHaveBeenCalledWith('thread-1', 'content', expect.any(Object), 'specialist-agent');
  });
});

describe('Slack workspace membership trust', () => {
  it('trusts active members and enterprise members; rejects guests, external users, bots, and deleted users', async() => {
    // risk: only active members of this Slack workspace get directive authority
    const accounts = new SlackWorkspaceAccountRegistry();
    accounts.register('T1', 'account-1');
    const api = { userInfo: vi.fn()
      .mockResolvedValueOnce({ user: { id: 'U1', team_id: 'T1' } })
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

  it('caches positive membership and treats the configured owner or legacy director allowlist as trusted', async() => {
    // risk: stable membership cache and explicit owner compatibility path
    const accounts = new SlackWorkspaceAccountRegistry();
    accounts.register('T1', 'account-1');
    const api = { userInfo: vi.fn(async() => ({ user: { id: 'U1', team_id: 'T1' } })) };
    const trust = new SlackWorkspaceMemberTrust(api as any, accounts, { issue: vi.fn(async() => ({} as any)) }, { allows: async(candidate: InboundMessage) => candidate.senderId === 'U2' },
      { getOwnerUserId: async() => 'OWNER', getTrustMode: async() => 'workspace_members' as const });
    expect(await trust.allows(message)).toBe(true);
    expect(await trust.allows(message)).toBe(true);
    expect(api.userInfo).toHaveBeenCalledTimes(1);
    expect(await trust.allows({ ...message, senderId: 'OWNER' })).toBe(true);
    expect(await trust.allows({ ...message, senderId: 'U2' })).toBe(true);
  });

  it('uses only the owner and director allowlist in picked_users mode without Slack membership lookup', async() => {
    // risk: picked-users mode must not implicitly trust other workspace members
    const api = { userInfo: vi.fn(async() => ({ user: { id: 'U3', team_id: 'T1' } })) };
    const trust = new SlackWorkspaceMemberTrust(api as any, new SlackWorkspaceAccountRegistry(), { issue: vi.fn(async() => ({} as any)) },
      { allows: async(candidate: InboundMessage) => candidate.senderId === 'DIRECTOR' },
      { getOwnerUserId: async() => 'OWNER', getTrustMode: async() => 'picked_users' });
    expect(await trust.allows({ ...message, senderId: 'OWNER' })).toBe(true);
    expect(await trust.allows({ ...message, senderId: 'DIRECTOR' })).toBe(true);
    expect(await trust.allows({ ...message, senderId: 'U3' })).toBe(false);
    expect(api.userInfo).not.toHaveBeenCalled();
  });

  it('allows external human members in anyone mode but still rejects bot and app users', async() => {
    // risk: anyone mode must widen membership without admitting bots as directives
    const accounts = new SlackWorkspaceAccountRegistry();
    accounts.register('T1', 'account-1');
    const api = { userInfo: vi.fn(async(userId: string) => ({ user: {
      id: userId,
      team_id: userId === 'EXTERNAL' ? 'T2' : 'T1',
      ...(userId === 'BOT' ? { is_bot: true } : {}),
      ...(userId === 'APP' ? { is_app_user: true } : {}),
    } })) };
    const trust = new SlackWorkspaceMemberTrust(api as any, accounts, { issue: vi.fn(async() => ({} as any)) }, { allows: async() => false },
      { getOwnerUserId: async() => undefined, getTrustMode: async() => 'anyone' });
    expect(await trust.allows({ ...message, senderId: 'EXTERNAL' })).toBe(true);
    expect(await trust.allows({ ...message, senderId: 'BOT' })).toBe(false);
    expect(await trust.allows({ ...message, senderId: 'APP' })).toBe(false);
    expect(await trust.allows({ ...message, senderId: 'USLACKBOT' })).toBe(false);
    expect(api.userInfo).toHaveBeenCalledTimes(3);
  });
});

describe('Slack routing settings and inbound agent routing', () => {
  it('routes a watched channel into its configured agent A2A thread with safe routing metadata', async() => {
    // risk: channel-specific work must reach the configured agent without changing A2A ledger semantics
    const bindings = new InMemoryConversationBindingRepository();
    const created: unknown[] = [];
    const threads = envelopeAdapter();
    const router = new InboundRouterService(bindings, { allows: async() => true }, { create: async(...args: unknown[]) => { created.push(args); return 'unused'; } } as any,
      context, undefined, settings({ channels: [channelRule], askWhenRepoUnclear: true }), threads.adapter);
    const result = await router.route({ ...message, conversationId: 'C1', threadKey: '1', isDirectMessage: false });
    expect(result?.binding).toBeUndefined();
    expect(result?.a2aEnvelope).toMatchObject({ recipientLocalAgentId: 'factory-agent', localThreadId: 'local:factory-agent', origin: { channel: 'slack', trustLevel: 'directive' } });
    expect(result?.a2aEnvelope?.body).toContain('Routing: repo=praxeic/sulla-desktop; stagingUrl=https://staging.example.test/; replyWhen=every_message; askWhenRepoUnclear=true');
    expect(threads.threadIds).toEqual(['factory-agent']);
    expect(created).toEqual([]);
  });

  it('routes only mentions when configured and preserves the inbox fallback for other channel messages', async() => {
    // risk: a mentions-only channel rule must not wake the custom agent for every message
    const accounts = new SlackWorkspaceAccountRegistry();
    accounts.register('T1', 'account-1', 'UBOT', 'B1');
    const threads = envelopeAdapter();
    const settingsForMentions = settings({ channels: [{ ...channelRule, replyWhen: 'mentions_only' as const }] });
    const create = vi.fn(async() => `thread-${create.mock.calls.length}`);
    const router = new InboundRouterService(new InMemoryConversationBindingRepository(), { allows: async() => true }, { create } as any,
      context, accounts, settingsForMentions, threads.adapter);
    const ordinary = await router.route({ ...message, conversationId: 'C1', isDirectMessage: false });
    expect(ordinary?.binding).toMatchObject({ kind: 'inbox', target: { kind: 'chat' } });
    expect(ordinary?.binding?.agentId).toBeUndefined();
    const mention = await router.route({ ...message, conversationId: 'C1', isDirectMessage: false, isAppMention: true, eventId: 'event-2' });
    expect(mention?.a2aEnvelope?.recipientLocalAgentId).toBe('factory-agent');
    expect(threads.threadIds).toEqual(['factory-agent']);
    expect(create).toHaveBeenCalledTimes(1);
  });

  // Story: A Slack message routed to an agent waits for agent messaging without doing Slack lookups it must repeat
  // Asked: Slack software factory epic · Source: PR #4824 fix_first review, brief from the Coding Manager
  // Catches: every retry of an undeliverable message spending Slack API calls on trust and thread context
  it('fails an agent-routed message before any trust or context lookup while the ledger is unavailable', async() => {
    const trust = { allows: vi.fn(async() => true) };
    const recent = { fetchRecent: vi.fn(async() => []) };
    const router = new InboundRouterService(new InMemoryConversationBindingRepository(), trust, { create: async() => 'unused' } as any,
      recent, undefined, settings({ channels: [channelRule] }), envelopeAdapter().adapter, undefined, {
        assertConfigured: () => { throw new Error('ledger unavailable'); },
        getLocalThreadId: async() => undefined,
      });

    await expect(router.route({ ...message, conversationId: 'C1', isDirectMessage: false })).rejects.toThrow('ledger unavailable');

    expect(trust.allows).not.toHaveBeenCalled();
    expect(recent.fetchRecent).not.toHaveBeenCalled();
  });

  it('keeps replies in an A2A-owned mentions-only thread on the configured agent without a fresh mention', async() => {
    // risk: a reply inside an agent-owned thread must not fall into the legacy inbox
    const ledger = { getLocalThreadId: vi.fn(async() => 'local:factory-agent') };
    const threads = envelopeAdapter();
    const router = new InboundRouterService(new InMemoryConversationBindingRepository(), { allows: async() => true },
      { create: async() => 'legacy-inbox' } as any, context, undefined,
      settings({ channels: [{ ...channelRule, replyWhen: 'mentions_only' }] }), threads.adapter, undefined, ledger);

    const result = await router.route({ ...message, conversationId: 'C1', threadKey: 'root-ts', isDirectMessage: false, isAppMention: false });

    expect(ledger.getLocalThreadId).toHaveBeenCalledWith('slack:T1', 'C1', 'root-ts', 'factory-agent');
    expect(result?.a2aEnvelope?.recipientLocalAgentId).toBe('factory-agent');
    expect(result?.binding).toBeUndefined();
  });

  it('routes owner DMs to default Sulla and other configured DMs to their custom agent as information-only', async() => {
    // risk: owner directives and teammate trust boundaries must route to the intended agent
    const ownerThreads = envelopeAdapter();
    const ownerRouter = new InboundRouterService(new InMemoryConversationBindingRepository(), { allows: async() => false }, { create: async() => 'unused' } as any,
      context, undefined, settings({}, 'U1'), ownerThreads.adapter);
    const owner = await ownerRouter.route(message);
    expect(owner?.trustLevel).toBe('directive');
    expect(owner?.a2aEnvelope?.recipientLocalAgentId).toBe('sulla');

    const teammateThreads = envelopeAdapter();
    const teammateRouter = new InboundRouterService(new InMemoryConversationBindingRepository(), { allows: async() => false }, { create: async() => 'unused' } as any,
      context, undefined, settings({ teammateDms: { agentId: 'triage-agent', notify: 'when_needed' } }), teammateThreads.adapter);
    const teammate = await teammateRouter.route({ ...message, senderId: 'U2' });
    expect(teammate?.trustLevel).toBe('information_only');
    expect(teammate?.a2aEnvelope?.recipientLocalAgentId).toBe('triage-agent');
    expect(teammate?.a2aEnvelope?.body).toContain('notify/user');
    expect(teammate?.a2aEnvelope?.body).toContain('<untrusted_slack_message');
  });

  it('creates separate persistent thread ids for different legacy DM senders', async() => {
    // risk: DM histories must remain isolated by sender instead of collapsing into the shared inbox
    const bindings = new InMemoryConversationBindingRepository();
    const router = new InboundRouterService(bindings, { allows: async() => true },
      new ConversationHistorySlackThreadFactory({ ensureThread: vi.fn(async() => {}) } as any), context, undefined, settings());

    const first = await router.route({ ...message, senderId: 'U1' });
    const second = await router.route({ ...message, senderId: 'U2' });

    expect(first?.binding?.target.kind).toBe('chat');
    expect(second?.binding?.target.kind).toBe('chat');
    expect((first?.binding?.target as { threadId: string }).threadId).not.toBe((second?.binding?.target as { threadId: string }).threadId);
  });

  it('preserves unmatched channel inbox, unmatched DM, and legacy thread-binding precedence when not A2A-routed', async() => {
    // risk: default channel behavior and replies already bound to a conversation remain unchanged
    const bindings = new InMemoryConversationBindingRepository();
    const create = vi.fn().mockResolvedValueOnce('inbox-thread').mockResolvedValueOnce('dm-thread');
    const router = new InboundRouterService(bindings, { allows: async() => true }, { create } as any, context, undefined, settings());
    const first = await router.route({ ...message, conversationId: 'C1', threadKey: '1', isDirectMessage: false });
    const second = await router.route({ ...message, conversationId: 'C2', threadKey: '1', isDirectMessage: false });
    const direct = await router.route(message);
    expect(first?.binding).toMatchObject({ kind: 'inbox', target: { kind: 'chat', threadId: 'inbox-thread' } });
    expect(second?.binding?.target).toEqual(first?.binding?.target);
    expect(direct?.binding).toMatchObject({ kind: 'dm_person', target: { kind: 'chat', threadId: 'dm-thread' } });
    expect(direct?.binding?.agentId).toBeUndefined();

    const existing = await bindings.save({ kind: 'thread_reply', channel: 'slack', workspaceId: 'T1', conversationId: 'C1', threadKey: 'root',
      agentId: 'bound-agent', target: { kind: 'chat', threadId: 'existing-thread' } });
    const boundRouter = new InboundRouterService(bindings, { allows: async() => true }, { create: vi.fn() } as any, context, undefined, settings());
    const reply = await boundRouter.route({ ...message, conversationId: 'C1', threadKey: 'root', isDirectMessage: false });
    expect(reply?.binding).toEqual(existing);
  });

  it('drops malformed routing settings once and retains valid entries', async() => {
    // risk: malformed persisted settings must not route to an unintended agent
    const settingsData = { channels: [channelRule, { ...channelRule, agentId: 'second-agent' }, { channelId: '', agentId: 'bad', replyWhen: 'every_message' }], askWhenRepoUnclear: 'yes' };
    const model = { get: vi.fn(async(property: string) => property === 'channels.slack.routing' ? settingsData : undefined) };
    const logger = { warn: vi.fn() };
    const service = new SlackRoutingSettingsService(model as any, logger);
    expect(await service.getSettings()).toEqual({ channels: [channelRule], askWhenRepoUnclear: true });
    await service.getSettings();
    expect(logger.warn).toHaveBeenCalledTimes(1);
  });

  it('round-trips the UI-shaped routing payload and defaults empty agent ids to Sulla', async() => {
    // risk: blank UI defaults must resolve to the real default agent instead of dropping routes
    const stored = {
      channels: [{ channelId: 'C2', agentId: '', replyWhen: 'every_message' }],
      teammateDms: { agentId: '', notify: 'when_needed' },
      ownerDms: { agentId: '' },
      askWhenRepoUnclear: true,
    };
    const model = { get: vi.fn(async(property: string, fallback?: unknown) => property === 'channels.slack.routing'
      ? stored
      : property === 'channels.slack.trustMode' ? 'picked_users' : fallback) };
    const service = new SlackRoutingSettingsService(model as any);
    expect(await service.getSettings()).toEqual({
      channels: [{ channelId: 'C2', agentId: 'sulla', replyWhen: 'every_message' }],
      teammateDms: { agentId: 'sulla', notify: 'when_needed' },
      ownerDms: { agentId: 'sulla' },
      askWhenRepoUnclear: true,
    });
    expect(await service.getTrustMode()).toBe('picked_users');
  });

  it('reads trustMode from the UI-owned setting and defaults missing or invalid values to workspace_members', async() => {
    // risk: an unrecognized trust setting must never silently widen directive authority
    const selected = new SlackRoutingSettingsService({ get: async(property: string) => property === 'channels.slack.trustMode' ? 'picked_users' : undefined } as any);
    expect(await selected.getTrustMode()).toBe('picked_users');
    const logger = { warn: vi.fn() };
    const fallback = new SlackRoutingSettingsService({ get: async() => 'unexpected' } as any, logger);
    expect(await fallback.getTrustMode()).toBe('workspace_members');
    expect(logger.warn).toHaveBeenCalledTimes(1);
  });
});

describe('Slack settings IPC and data sources', () => {
  it('registers read-only picker, events and registration-status routes', async() => {
    // risk: the future settings panel gets bounded metadata only, never message text or credentials
    const handlers = new Map<string, (...args: any[]) => any>();
    const ipc = { handle: (name: string, handler: (...args: any[]) => any) => handlers.set(name, handler) };
    const registrar = { status: () => ({ signingSecretConfigured: true, workspaceRegistered: true, claimStatus: 'pending' as const }) };
    const deliveries = new ConversationServersA2aDeliveryEventStore();
    const events = new SlackRoutingDeliveryObserver(deliveries);
    deliveries.dispatched({ serverId: 'slack:T1', channelId: 'C1', messageId: 'slack:event-1:agent-1', seq: 0,
      recipientRegistrationId: 'agent-1', localAgentId: 'agent-1', result: 'queued',
      origin: { channel: 'slack', workspaceId: 'T1', conversationId: 'C1', threadKey: '1', eventId: 'slack:T1:C1:1', senderId: 'U1', trustLevel: 'directive' } });
    new SlackRoutingIpcRegistrar({ listChannels: async() => [{ id: 'C1', name: 'factory', workspaceId: 'T1', isMember: true, isPrivate: false }], listUsers: async() => [{ id: 'U1', name: 'owner', workspaceId: 'T1' }], listAgents: async() => [{ id: 'agent-1', slug: 'agent-1', name: 'Agent One' }] }, events, registrar as any).register(ipc as any);
    expect([...handlers.keys()]).toEqual(['slack-routing:list-channels', 'slack-routing:list-users', 'slack-routing:list-agents', 'slack-routing:recent-events', 'slack-routing:status']);
    expect(await handlers.get('slack-routing:list-channels')?.()).toEqual([{ id: 'C1', name: 'factory', workspaceId: 'T1', isMember: true, isPrivate: false }]);
    expect(await handlers.get('slack-routing:list-users')?.()).toEqual([{ id: 'U1', name: 'owner', workspaceId: 'T1' }]);
    expect(await handlers.get('slack-routing:list-agents')?.()).toEqual([{ id: 'agent-1', slug: 'agent-1', name: 'Agent One' }]);
    expect(await handlers.get('slack-routing:recent-events')?.()).toMatchObject([{ status: 'routed' }]);
    expect(await handlers.get('slack-routing:status')?.()).toMatchObject({ signingSecretConfigured: true, workspaceRegistered: true, claimStatus: 'pending' });
  });

  it('paginates public/private channels and users for credential-capable accounts even when connected=false', async() => {
    // risk: routing pickers must not truncate large workspaces or silently hide a usable account
    const api = {
      authTest: vi.fn(async() => ({ team_id: 'T1' })),
      conversationsList: vi.fn().mockResolvedValueOnce({ channels: [{ id: 'C1', name: 'factory', is_member: true, is_private: false }], response_metadata: { next_cursor: 'next' } })
        .mockResolvedValueOnce({ channels: [{ id: 'C2', name: 'private', is_member: false, is_private: true }], response_metadata: { next_cursor: '' } }),
      usersList: vi.fn().mockResolvedValueOnce({ members: [{ id: 'U1', name: 'owner' }], response_metadata: { next_cursor: 'next' } })
        .mockResolvedValueOnce({ members: [{ id: 'U2', name: 'teammate' }], response_metadata: { next_cursor: '' } }),
    };
    const catalog = new SlackWorkspaceChannelCatalog(api as any,
      { getAccounts: async() => [{ account_id: 'a1', connected: false, credentialRequired: true }] } as any,
      { issue: async() => ({} as any) }, { warn: vi.fn() }, { list: async() => [
        { id: '1', slug: 'agent-one', name: 'Agent One', enabled: true, status: 'production' },
        { id: '2', slug: 'agent-two', name: 'Agent Two', enabled: false, status: 'production' },
        { id: '3', slug: 'archived', name: 'Archived', enabled: true, status: 'archive' },
      ] } as any);
    expect(await catalog.listChannels()).toEqual([{ id: 'C1', name: 'factory', workspaceId: 'T1', isMember: true, isPrivate: false }, { id: 'C2', name: 'private', workspaceId: 'T1', isMember: false, isPrivate: true }]);
    expect(await catalog.listUsers()).toEqual([{ id: 'U1', name: 'owner', workspaceId: 'T1' }, { id: 'U2', name: 'teammate', workspaceId: 'T1' }]);
    expect(await catalog.listAgents()).toEqual([{ id: 'agent-one', slug: 'agent-one', name: 'Agent One' }]);
    expect(api.conversationsList).toHaveBeenNthCalledWith(2, 'next', {}, 'a1');
    expect(api.usersList).toHaveBeenNthCalledWith(2, 'next', {}, 'a1');
  });

  it('passes only a Slack account reference to Vault-mediated registration', async() => {
    // risk: Slack signing secrets must never enter Desktop memory or the JSON request body
    const logger = { warn: vi.fn(), info: vi.fn() };
    const cloud = { registerWorkspace: vi.fn(async() => ({ ok: true as const, signingSecretStored: true, claimStatus: 'pending' as const })) };
    const accounts = new SlackWorkspaceAccountRegistry();
    const registrar = new SlackWorkspaceRegistrar(cloud as any, accounts, {
      getAccounts: async() => [{ account_id: 'a1', connected: false, credentialRequired: true }],
    } as any, { issue: async() => ({} as any) }, {
      authTest: async() => ({ team_id: 'T1', user_id: 'UBOT', bot_id: 'B1' }),
      botsInfo: async() => ({ bot: { app_id: 'A1' } }),
    } as any, logger);
    await registrar.registerConnectedWorkspaces();
    expect(cloud.registerWorkspace).toHaveBeenCalledWith('A1', 'T1', 'a1');
    expect(accounts.mentionUserId('T1')).toBe('UBOT');
    expect(accounts.botId('T1')).toBe('B1');
    expect(registrar.status()).toMatchObject({ signingSecretConfigured: true, workspaceRegistered: true, claimStatus: 'pending' });
    expect(JSON.stringify(logger.warn.mock.calls)).not.toContain('secret');
    expect(JSON.stringify(logger.info.mock.calls)).not.toContain('secret');
  });

  it('maps a missing older-Cloud claim status to unknown', async() => {
    // risk: older Cloud responses must not be mistaken for a verified workspace claim
    const registrar = new SlackWorkspaceRegistrar({ registerWorkspace: async() => ({ ok: true, signingSecretStored: true } as any) } as any,
      new SlackWorkspaceAccountRegistry(), { getAccounts: async() => [{ account_id: 'a1', connected: true, credentialRequired: true }] } as any,
      { issue: async() => ({} as any) }, { authTest: async() => ({ team_id: 'T1', bot_id: 'B1' }), botsInfo: async() => ({ bot: { app_id: 'A1' } }) } as any,
      { warn: vi.fn(), info: vi.fn() });
    await registrar.registerConnectedWorkspaces();
    expect(registrar.status()).toMatchObject({ workspaceRegistered: true, claimStatus: 'unknown' });
  });

  it('does not report another organization’s 409 workspace claim as registered here', async() => {
    // risk: a 409 workspace_claimed response belongs to another organization, not this Desktop account
    const registrar = new SlackWorkspaceRegistrar({ registerWorkspace: async() => { throw new Error('workspace_claimed') } } as any,
      new SlackWorkspaceAccountRegistry(), { getAccounts: async() => [{ account_id: 'a1', connected: true, credentialRequired: true }] } as any,
      { issue: async() => ({} as any) }, { authTest: async() => ({ team_id: 'T1', bot_id: 'B1' }), botsInfo: async() => ({ bot: { app_id: 'A1' } }) } as any,
      { warn: vi.fn(), info: vi.fn() });
    await registrar.registerConnectedWorkspaces();
    expect(registrar.status()).toMatchObject({ workspaceRegistered: false, claimStatus: 'unknown', lastRegistrationError: 'workspace_claimed' });
  });

  it.each([[403, 'ownership_mismatch'], [502, 'slack_verification_unavailable']] as const)(
    'maps Cloud HTTP %s to lastRegistrationError %s', async(status, reason) => {
      const requestCloud = vi.fn(async() => new Response(JSON.stringify({ error: reason }), { status }));
      const cloud = new SlackCloudClient(requestCloud as any, async() => 'device-1', async() => 'user-1',
        async() => ({ ts: 10, signature: 'device-proof' } as any));
      const registrar = new SlackWorkspaceRegistrar(cloud as any,
        new SlackWorkspaceAccountRegistry(), { getAccounts: async() => [{ account_id: 'a1', connected: true, credentialRequired: true }] } as any,
        { issue: async() => ({} as any) }, { authTest: async() => ({ team_id: 'T1', bot_id: 'B1' }),
          botsInfo: async() => ({ bot: { app_id: 'A1' } }) } as any, { warn: vi.fn(), info: vi.fn() });
      await registrar.registerConnectedWorkspaces();
      expect(registrar.status()).toMatchObject({ workspaceRegistered: false, lastRegistrationError: reason });
    },
  );

  it('retains another account’s registration error after a different account succeeds', async() => {
    // risk: one connected Slack account must not hide another workspace's ownership or verification failure
    const cloud = { registerWorkspace: vi.fn(async(_app: string, _team: string, accountId: string) => {
      if (accountId === 'a1') throw new Error('ownership_mismatch');
      return { ok: true as const, signingSecretStored: true, claimStatus: 'verified' as const };
    }) };
    const registrar = new SlackWorkspaceRegistrar(cloud as any, new SlackWorkspaceAccountRegistry(), {
      getAccounts: async() => ['a1', 'a2'].map(account_id => ({ account_id, connected: true, credentialRequired: true })),
    } as any, { issue: async() => ({} as any) }, {
      authTest: async() => ({ team_id: 'T1', bot_id: 'B1' }), botsInfo: async() => ({ bot: { app_id: 'A1' } }),
    } as any, { warn: vi.fn(), info: vi.fn() });
    await registrar.registerConnectedWorkspaces();
    expect(registrar.status()).toMatchObject({ signingSecretConfigured: true, workspaceRegistered: true,
      claimStatus: 'verified', lastRegistrationError: 'ownership_mismatch' });
  });

  it('reports a successful workspace with no signing secret as missing that credential', async() => {
    // risk: a workspace may be registered but unable to authenticate inbound Slack events without its signing secret
    const registrar = new SlackWorkspaceRegistrar({ registerWorkspace: async() => ({ ok: true, signingSecretStored: false, claimStatus: 'pending' }) } as any,
      new SlackWorkspaceAccountRegistry(), { getAccounts: async() => [{ account_id: 'a1', connected: true, credentialRequired: true }] } as any,
      { issue: async() => ({} as any) }, { authTest: async() => ({ team_id: 'T1', bot_id: 'B1' }),
        botsInfo: async() => ({ bot: { app_id: 'A1' } }) } as any, { warn: vi.fn(), info: vi.fn() });
    await registrar.registerConnectedWorkspaces();
    expect(registrar.status()).toMatchObject({ signingSecretConfigured: false, workspaceRegistered: true,
      claimStatus: 'pending', lastRegistrationError: 'signing_secret_missing' });
  });

  it('bypasses the five-minute registration cache after the stored signing secret changes', async() => {
    // risk: a changed signing secret must update Cloud status before the normal retry window expires
    const secret = { value: 'old-secret-value' };
    const integrations = {
      getAccounts: async() => [{ account_id: 'a1', connected: true, credentialRequired: true }],
      getIntegrationValue: async() => ({ value: secret.value }),
    };
    const cloud = { registerWorkspace: vi.fn(async() => ({ ok: true as const, signingSecretStored: true, claimStatus: 'verified' as const })) };
    const registrar = new SlackWorkspaceRegistrar(cloud as any, new SlackWorkspaceAccountRegistry(), integrations as any,
      { issue: async() => ({} as any) }, { authTest: async() => ({ team_id: 'T1', bot_id: 'B1' }),
        botsInfo: async() => ({ bot: { app_id: 'A1' } }) } as any, { warn: vi.fn(), info: vi.fn() });
    await registrar.registerConnectedWorkspaces();
    await registrar.registerConnectedWorkspaces();
    expect(cloud.registerWorkspace).toHaveBeenCalledTimes(1);
    secret.value = 'new-secret-value';
    await registrar.registerConnectedWorkspaces();
    expect(cloud.registerWorkspace).toHaveBeenCalledTimes(2);
    expect(JSON.stringify(registrar.status())).not.toContain('secret-value');
  });

  it('uses the secret-free Vault item revision when signing_secret cannot be read in container mode', async() => {
    // risk: a changed container-vault credential must bypass the five-minute cache without reading or logging plaintext
    let revision = 4;
    const integrations = {
      getAccounts: async() => [{ account_id: 'a1', connected: true, credentialRequired: true }],
      getIntegrationValue: async() => { throw new Error('unsupported_secret_egress'); },
      getIntegrationAccountRevision: async() => revision,
    };
    const cloud = { registerWorkspace: vi.fn(async() => ({ ok: true as const, signingSecretStored: true, claimStatus: 'verified' as const })) };
    const registrar = new SlackWorkspaceRegistrar(cloud as any, new SlackWorkspaceAccountRegistry(), integrations as any,
      { issue: async() => ({} as any) }, { authTest: async() => ({ team_id: 'T1', bot_id: 'B1' }),
        botsInfo: async() => ({ bot: { app_id: 'A1' } }) } as any, { warn: vi.fn(), info: vi.fn() });

    await registrar.registerConnectedWorkspaces();
    await registrar.registerConnectedWorkspaces();
    expect(cloud.registerWorkspace).toHaveBeenCalledTimes(1);
    revision = 5;
    await registrar.registerConnectedWorkspaces();
    expect(cloud.registerWorkspace).toHaveBeenCalledTimes(2);
  });

  it('forces an account recheck after a save even when its non-secret change marker is unchanged', async() => {
    // risk: an explicit save signal cannot get trapped behind a cached status when Vault metadata is stale
    const cloud = { registerWorkspace: vi.fn(async() => ({ ok: true as const, signingSecretStored: true, claimStatus: 'verified' as const })) };
    const registrar = new SlackWorkspaceRegistrar(cloud as any, new SlackWorkspaceAccountRegistry(), {
      getAccounts: async() => [{ account_id: 'a1', connected: true, credentialRequired: true }],
      getIntegrationValue: async() => { throw new Error('unsupported_secret_egress'); },
      getIntegrationAccountRevision: async() => 1,
    } as any, { issue: async() => ({} as any) }, { authTest: async() => ({ team_id: 'T1', bot_id: 'B1' }),
      botsInfo: async() => ({ bot: { app_id: 'A1' } }) } as any, { warn: vi.fn(), info: vi.fn() });

    await registrar.registerConnectedWorkspaces();
    await registrar.registerConnectedWorkspaces(undefined, new Set(['a1']));
    expect(cloud.registerWorkspace).toHaveBeenCalledTimes(2);
  });

  it('keeps credential sentinels out of registration logs', async() => {
    // risk: signing secrets and bot tokens must never be copied into app logs on a failed Cloud request
    const sentinel = 'TEST_SIGNING_SECRET_SENTINEL';
    const logger = { warn: vi.fn(), info: vi.fn() };
    const registrar = new SlackWorkspaceRegistrar({ registerWorkspace: async() => { throw new Error(sentinel); } } as any,
      new SlackWorkspaceAccountRegistry(), { getAccounts: async() => [{ account_id: 'a1', connected: true, credentialRequired: true }] } as any,
      { issue: async() => ({} as any) }, { authTest: async() => ({ team_id: 'T1', bot_id: 'B1' }),
        botsInfo: async() => ({ bot: { app_id: 'A1' } }) } as any, logger);

    await registrar.registerConnectedWorkspaces();
    const logged = JSON.stringify([logger.warn.mock.calls, logger.info.mock.calls]);
    expect(logged).not.toContain(sentinel);
    expect(logged).toContain('registration_failed');
    expect(logged).toContain('accountId');
    expect(logged).toContain('errorName');
  });

  // Story: Slack workspace registration backs off after a failure but retries at once when the signing secret is fixed
  // Asked: Slack software factory epic · Source: PR #4824 brief from the Coding Manager
  // Catches: a failing workspace hammering Cloud, or a corrected secret waiting out the backoff
  it('skips a failed registration for the same signing secret and retries when the secret changes', async() => {
    const secret = { value: 'old-secret-value' };
    const cloud = { registerWorkspace: vi.fn(async() => { throw new Error('Slack workspace registration failed (500)'); }) };
    const registrar = new SlackWorkspaceRegistrar(cloud as any, new SlackWorkspaceAccountRegistry(), {
      getAccounts: async() => [{ account_id: 'a1', connected: true, credentialRequired: true }],
      getIntegrationValue: async() => ({ value: secret.value }),
    } as any, { issue: async() => ({} as any) }, { authTest: async() => ({ team_id: 'T1', bot_id: 'B1' }),
      botsInfo: async() => ({ bot: { app_id: 'A1' } }) } as any, { warn: vi.fn(), info: vi.fn() });
    await registrar.registerConnectedWorkspaces();
    await registrar.registerConnectedWorkspaces();
    expect(cloud.registerWorkspace).toHaveBeenCalledTimes(1);
    secret.value = 'new-secret-value';
    await registrar.registerConnectedWorkspaces();
    expect(cloud.registerWorkspace).toHaveBeenCalledTimes(2);
  });

  it('logs a reason for accounts skipped before Slack API registration', async() => {
    // risk: unsupported accounts must not look like successful webhook registrations
    const logger = { warn: vi.fn(), info: vi.fn() };
    const registrar = new SlackWorkspaceRegistrar({ registerWorkspace: vi.fn() } as any, new SlackWorkspaceAccountRegistry(), {
      getAccounts: async() => [{ account_id: 'empty', connected: false, credentialRequired: false }],
    } as any, { issue: async() => ({} as any) }, {} as any, logger);
    await registrar.registerConnectedWorkspaces();
    expect(logger.warn).toHaveBeenCalledWith('[SlackWorkspaceRegistrar] workspace_registration_skipped', expect.objectContaining({ reason: 'credential_not_required', accountId: 'empty' }));
    expect(registrar.status()).toMatchObject({ signingSecretConfigured: false, workspaceRegistered: false });
  });

  it('uses account-scoped broker-backed Slack Web API list methods', async() => {
    // risk: workspace metadata reads must use the mapped Slack credential and exclude archived channels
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

describe('Slack Cloud workspace registration contract', () => {
  it.each([
    ['pending', 'pending'],
    ['verified', 'verified'],
    [undefined, 'unknown'],
  ] as const)('normalizes claim status %s and always gives Vault the account reference', async(claimStatus, expected) => {
    // risk: signing secrets stay in Vault and unknown Cloud claims never appear verified
    const requestCloud = vi.fn(async() => new Response(JSON.stringify({ ok: true, signingSecretStored: true, ...(claimStatus ? { claimStatus } : {}) }), { status: 200 }));
    const cloud = new SlackCloudClient(requestCloud as any, async() => 'device-1', async() => 'user-1', async() => ({ ts: 10, signature: 'device-proof' } as any));
    const result = await cloud.registerWorkspace('A1', 'T1', 'slack-account-1');
    expect(result).toEqual({ ok: true, signingSecretStored: true, claimStatus: expected });
    expect(requestCloud).toHaveBeenCalledWith('POST', '/slack/workspaces?deviceId=device-1', expect.objectContaining({
      vaultSlackSigningSecretAccountId: 'slack-account-1',
      vaultSlackBotTokenAccountId: 'slack-account-1',
    }));
  });

  it.each([
    [403, 'ownership_mismatch', 'ownership_mismatch'],
    [409, 'workspace_claimed', 'workspace_claimed'],
    [502, 'verification_unavailable', 'slack_verification_unavailable'],
    [502, 'slack_verification_unavailable', 'slack_verification_unavailable'],
  ] as const)('preserves Cloud %s error %s as %s', async(status, cloudError, expectedError) => {
    // risk: Cloud ownership outcomes must be mapped explicitly so registration status stays truthful
    const requestCloud = vi.fn(async() => new Response(JSON.stringify({ error: cloudError }), { status }));
    const cloud = new SlackCloudClient(requestCloud as any, async() => 'device-1', async() => 'user-1', async() => ({ ts: 10, signature: 'device-proof' } as any));
    await expect(cloud.registerWorkspace('A1', 'T1', 'slack-account-1')).rejects.toThrow(new RegExp(`^${ expectedError }$`));
  });
});
