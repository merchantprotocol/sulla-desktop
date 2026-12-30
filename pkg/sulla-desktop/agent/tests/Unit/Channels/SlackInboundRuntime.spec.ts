// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2026 Praxeic Inc.
// SPDX-License-Identifier: GPL-2.0-or-later
import { beforeEach, describe, expect, it, vi } from 'vitest';

const { bindings, receiveRemoteA2a } = vi.hoisted(() => ({
  bindings: {
    claimReceipt: vi.fn(async() => true), isReceiptComplete: vi.fn(async() => false),
    completeReceipt: vi.fn(async() => {}), releaseReceipt: vi.fn(async() => {}),
    findThread: vi.fn(async() => null), findFallback: vi.fn(async() => null), save: vi.fn(async(binding: unknown) => binding),
  },
  receiveRemoteA2a: vi.fn(async(_envelope: unknown) => 'queued' as const),
}));

vi.mock('@pkg/agent/app/Repositories/PostgresConversationBindingRepository', () => ({
  PostgresConversationBindingRepository: class { constructor() { return bindings; } },
}));
vi.mock('@pkg/agent/services/IntegrationService', () => ({ getIntegrationService: () => ({ getAccounts: async() => [] }) }));
vi.mock('@pkg/agent/integrations/slack/BrokerSlackApiTransport', () => ({ BrokerSlackApiTransport: class {} }));
vi.mock('@pkg/agent/integrations/slack/SlackAccountResolver', () => ({ SlackAccountResolver: class {} }));
vi.mock('@pkg/agent/integrations/slack/SlackWebApiClient', () => ({ SlackWebApiClient: class {} }));
vi.mock('@pkg/agent/integrations/slack/SlackSystemContextIssuer', () => ({ SlackSystemContextIssuer: class {} }));
vi.mock('@pkg/agent/channels/ChannelInboundDelivery', () => ({ ChannelInboundDelivery: class {} }));
vi.mock('@pkg/agent/channels/SlackThreadContextSource', () => ({ SlackThreadContextSource: class { fetchRecent = async() => [] } }));
vi.mock('@pkg/agent/channels/SlackWorkspaceMemberTrust', () => ({ SlackWorkspaceMemberTrust: class { allows = async() => true } }));
vi.mock('@pkg/agent/channels/SlackSenderAllowlist', () => ({ SlackSenderAllowlist: class {} }));
vi.mock('@pkg/agent/channels/SlackRoutingSettingsService', () => ({
  SlackRoutingSettingsService: class {
    getSettings = async() => ({ channels: [{ channelId: 'C1', agentId: 'factory-agent', replyWhen: 'every_message' }], askWhenRepoUnclear: false });
    getOwnerUserId = async() => undefined;
  },
}));
vi.mock('@pkg/main/cloud/slack/SlackInboundServices', () => ({ ExistingSlackJobSender: class {}, LocalSlackChatSender: class {}, ConversationHistorySlackThreadFactory: class {} }));
vi.mock('@pkg/main/cloud/slack/SlackCloudClient', () => ({ SlackCloudClient: class {} }));
vi.mock('@pkg/main/cloud/slack/SlackWorkspaceChannelCatalog', () => ({ SlackWorkspaceChannelCatalog: class {} }));
vi.mock('@pkg/main/ipcMain', () => ({ getIpcMainProxy: () => ({ handle: vi.fn() }) }));
vi.mock('@pkg/agent/services/BackendGraphWebSocketService', () => ({ getBackendGraphWebSocketService: () => ({ receiveRemoteA2a }) }));

const frame = {
  id: 'queue-1', teamId: 'T1', eventId: 'event-1',
  event: { type: 'message', user: 'U1', channel: 'C1', channel_type: 'channel', ts: '1.2', text: 'ship it' },
};

/** A fresh module graph per test, so each one starts with an unconfigured ledger provider. */
async function startSlackBeforeA2a() {
  vi.resetModules();
  const { SlackInboundRuntime } = await import('@pkg/main/cloud/slack/SlackInboundRuntime');
  const { conversationServerA2aThreadLedgerProvider } = await import('@pkg/main/cloud/ConversationServerA2aThreadLedgerProvider');
  const cloud = { ack: vi.fn(async() => {}), pending: vi.fn(async() => []) };
  return { runtime: new SlackInboundRuntime(cloud as any), provider: conversationServerA2aThreadLedgerProvider, cloud };
}

function expectNoLegacyBinding() {
  expect(bindings.findThread).not.toHaveBeenCalled();
  expect(bindings.findFallback).not.toHaveBeenCalled();
  expect(bindings.save).not.toHaveBeenCalled();
}

// Story: A Slack message routed to an agent reaches that agent even when Slack starts before agent messaging
// Asked: Slack software factory epic · Source: PR #4824 brief from the Coding Manager
// Catches: a ledger captured at startup, or agent-routed traffic silently dropped into the legacy Slack inbox
describe('Slack inbound runtime started before the A2A ledger', () => {
  beforeEach(() => { vi.clearAllMocks(); });

  it('delivers to the configured agent once the ledger is configured after startup', async() => {
    const { runtime, provider, cloud } = await startSlackBeforeA2a();
    provider.set({ getOrCreateLocalThreadId: async() => 'ledger-thread-1', getLocalThreadId: async() => undefined } as any);

    await runtime.handle(frame);

    expect(receiveRemoteA2a).toHaveBeenCalledWith(expect.objectContaining({
      recipientLocalAgentId: 'factory-agent', localThreadId: 'ledger-thread-1',
    }));
    expect(cloud.ack).toHaveBeenCalledWith(['queue-1']);
    expectNoLegacyBinding();
  });

  it('leaves the event retryable and unacknowledged while no ledger is configured', async() => {
    const { runtime, cloud } = await startSlackBeforeA2a();

    await expect(runtime.handle(frame)).rejects.toMatchObject({ retryable: true });

    expect(bindings.releaseReceipt).toHaveBeenCalledWith('slack', 'event-1');
    expect(cloud.ack).not.toHaveBeenCalled();
    expect(receiveRemoteA2a).not.toHaveBeenCalled();
    expectNoLegacyBinding();
  });
});
