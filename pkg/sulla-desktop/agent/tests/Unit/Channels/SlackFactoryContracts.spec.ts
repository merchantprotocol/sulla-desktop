// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2026 Praxeic Inc.
// SPDX-License-Identifier: GPL-2.0-or-later
import { describe, expect, it, vi } from 'vitest';
import { InMemoryConversationBindingRepository } from '../../../channels/InMemoryConversationBindingRepository';
import { InboundRouterService } from '../../../channels/InboundRouterService';
import { SlackRoutingDeliveryObserver } from '../../../channels/SlackRoutingDeliveryObserver';
import { ConversationServersA2aDeliveryEventStore } from '../../../../main/cloud/ConversationServersA2aDeliveryObserver';
import { SlackRoutingSettingsService } from '../../../channels/SlackRoutingSettingsService';
import { SlackWorkspaceAccountRegistry } from '../../../channels/SlackWorkspaceAccountRegistry';
import { SlackWorkspaceMemberTrust } from '../../../channels/SlackWorkspaceMemberTrust';
import type { InboundMessage } from '../../../channels/types';
import { SlackA2aEnvelopeAdapter } from '../../../../main/cloud/slack/SlackA2aEnvelopeAdapter';
import { SlackWorkspaceRegistrar } from '../../../../main/cloud/slack/SlackWorkspaceRegistrar';

vi.mock('../../../database/models/SullaSettingsModel', () => ({ SullaSettingsModel: { get: vi.fn(async() => undefined) } }));
vi.mock('@pkg/agent/services/IntegrationService', () => ({ getIntegrationService: () => ({ getAccounts: async() => [] }) }));
vi.mock('@pkg/agent/integrations/slack/SlackAccountResolver', () => ({ SlackAccountResolver: class {} }));
vi.mock('@pkg/agent/integrations/slack/BrokerSlackApiTransport', () => ({ BrokerSlackApiTransport: class {} }));
vi.mock('@pkg/agent/integrations/slack/SlackSystemContextIssuer', () => ({ SlackSystemContextIssuer: class {} }));
vi.mock('@pkg/agent/integrations/slack/SlackWebApiClient', () => ({ SlackWebApiClient: class {} }));

const message: InboundMessage = {
  channel: 'slack', workspaceId: 'T1', conversationId: 'D1', threadKey: 'root', messageTs: 'root',
  senderId: 'U1', text: 'hello', isDirectMessage: true, eventId: 'event-1',
};

describe('Slack factory trust contracts', () => {
  it('keeps workspace_members as the default and trusts full workspace members', async() => {
    // risk: the default trust mode must preserve the backend’s existing membership policy
    const model = { get: vi.fn(async() => undefined) };
    const settings = new SlackRoutingSettingsService(model as any, { warn: vi.fn() });
    expect(await settings.getTrustMode()).toBe('workspace_members');

    const accounts = new SlackWorkspaceAccountRegistry();
    accounts.register('T1', 'account-1');
    const api = { userInfo: vi.fn(async(userId: string) => ({ user: { id: userId, team_id: 'T1' } })) };
    const trust = new SlackWorkspaceMemberTrust(api as any, accounts, { issue: vi.fn(async() => ({} as any)) }, { allows: async() => false }, settings);
    expect(await trust.allows(message)).toBe(true);
  });

  it('lets anyone mode accept a non-member human but rejects bot identities', async() => {
    // risk: anyone mode must be permissive for humans without giving bots directive authority
    const accounts = new SlackWorkspaceAccountRegistry();
    accounts.register('T1', 'account-1');
    const settings = { getOwnerUserId: async() => undefined, getTrustMode: async() => 'anyone' as const };
    const api = { userInfo: vi.fn(async(userId: string) => ({ user: { id: userId, team_id: 'T2', is_bot: userId === 'B1' } })) };
    const trust = new SlackWorkspaceMemberTrust(api as any, accounts, { issue: vi.fn(async() => ({} as any)) }, { allows: async() => false }, settings);
    expect(await trust.allows({ ...message, senderId: 'U2' })).toBe(true);
    expect(await trust.allows({ ...message, senderId: 'B1' })).toBe(false);
    expect(await trust.allows({ ...message, senderId: 'USLACKBOT' })).toBe(false);
  });

  it('picked_users trusts only the owner and explicit directors without a membership lookup', async() => {
    // risk: picked-users mode must not silently expand back to all workspace members
    const accounts = new SlackWorkspaceAccountRegistry();
    accounts.register('T1', 'account-1');
    const settings = { getOwnerUserId: async() => 'OWNER', getTrustMode: async() => 'picked_users' as const };
    const api = { userInfo: vi.fn() };
    const trust = new SlackWorkspaceMemberTrust(api as any, accounts, { issue: vi.fn(async() => ({} as any)) },
      { allows: async(candidate: InboundMessage) => candidate.senderId === 'DIRECTOR' }, settings);
    expect(await trust.allows({ ...message, senderId: 'OWNER' })).toBe(true);
    expect(await trust.allows({ ...message, senderId: 'DIRECTOR' })).toBe(true);
    expect(await trust.allows(message)).toBe(false);
    expect(api.userInfo).not.toHaveBeenCalled();
  });
});

describe('Slack factory routing contracts', () => {
  it('round-trips blank agent IDs to Sulla default and reads trustMode', async() => {
    // risk: blank agent choices must not drop channel or DM routes saved by the settings UI
    const stored = {
      channels: [{ channelId: 'C1', agentId: '', replyWhen: 'every_message' }],
      teammateDms: { agentId: '' }, ownerDms: { agentId: '' }, trustMode: 'picked_users',
    };
    const model = { get: vi.fn(async(property: string) => property === 'channels.slack.routing' ? stored
      : property === 'channels.slack.trustMode' ? stored.trustMode : undefined) };
    const settings = new SlackRoutingSettingsService(model as any, { warn: vi.fn() });
    expect(await settings.getSettings()).toEqual({
      channels: [{ channelId: 'C1', agentId: 'sulla', replyWhen: 'every_message' }],
      teammateDms: { agentId: 'sulla', notify: 'when_needed' }, ownerDms: { agentId: 'sulla' }, askWhenRepoUnclear: true,
    });
    expect(await settings.getTrustMode()).toBe('picked_users');

    const missing = new SlackRoutingSettingsService({ get: vi.fn(async(property: string) => property === 'channels.slack.routing'
      ? { channels: [{ channelId: 'C2', replyWhen: 'mentions_only' }], teammateDms: { notify: 'never' }, ownerDms: {} }
      : undefined) } as any, { warn: vi.fn() });
    expect(await missing.getSettings()).toMatchObject({
      channels: [{ channelId: 'C2', agentId: 'sulla', replyWhen: 'mentions_only' }],
      teammateDms: { agentId: 'sulla', notify: 'never' }, ownerDms: { agentId: 'sulla' },
    });
  });

  it('keeps a matching channel on A2A even after slack/send_message recorded a thread binding', async() => {
    // risk: Slack follow-ups must retain A2A dedupe, routing metadata, and recent-event tracking
    const bindings = new InMemoryConversationBindingRepository();
    await bindings.save({ kind: 'thread_reply', channel: 'slack', workspaceId: 'T1', conversationId: 'C1', threadKey: 'root',
      agentId: 'factory-agent', target: { kind: 'chat', threadId: 'legacy-outbound-thread' } });
    const deliveries = new ConversationServersA2aDeliveryEventStore();
    const events = new SlackRoutingDeliveryObserver(deliveries);
    const a2a = new SlackA2aEnvelopeAdapter({
      getOrCreateLocalThreadId: async(_serverId, _channelId, _threadRootId, agentId) => `local:${agentId}`,
    });
    const routing = {
      getSettings: async() => ({ channels: [{ channelId: 'C1', agentId: 'factory-agent', replyWhen: 'every_message' as const }], askWhenRepoUnclear: false }),
      getOwnerUserId: async() => undefined,
      getTrustMode: async() => 'workspace_members' as const,
    };
    const router = new InboundRouterService(bindings, { allows: async() => true }, { create: vi.fn() },
      { fetchRecent: async() => [] }, undefined, routing, events, a2a);
    const result = await router.route({ ...message, conversationId: 'C1', threadKey: 'root', isDirectMessage: false, eventId: 'followup-1' });

    expect(result?.binding).toBeUndefined();
    expect(result?.a2aEnvelope?.recipientLocalAgentId).toBe('factory-agent');
    expect(result?.content).toContain('Routing: replyWhen=every_message');
    deliveries.dispatched({ serverId: 'slack:T1', channelId: 'C1', messageId: 'slack:followup-1:factory-agent', seq: 0,
      recipientRegistrationId: 'factory-agent', localAgentId: 'factory-agent', result: 'queued',
      ...(result?.a2aEnvelope?.origin ? { origin: result.a2aEnvelope.origin } : {}) });
    expect(events.list()).toMatchObject([{ status: 'routed', channelName: 'C1' }]);
  });
});

describe('Slack workspace claim status', () => {
  it('keeps workspace_claimed unregistered and reports it as the latest registration error', async() => {
    // risk: a foreign 409 claim must never appear registered on this Desktop
    const registrar = new SlackWorkspaceRegistrar({ registerWorkspace: async() => { throw new Error('workspace_claimed') } } as any,
      new SlackWorkspaceAccountRegistry(), { getAccounts: async() => [{ account_id: 'a1', connected: true, credentialRequired: true }] } as any,
      { issue: async() => ({}) } as any,
      { authTest: async() => ({ team_id: 'T1', bot_id: 'B1' }), botsInfo: async() => ({ bot: { app_id: 'A1' } }) } as any,
      { warn: vi.fn(), info: vi.fn() });
    await registrar.registerConnectedWorkspaces();
    expect(registrar.status()).toMatchObject({ workspaceRegistered: false, claimStatus: 'unknown', lastRegistrationError: 'workspace_claimed' });
  });
});
