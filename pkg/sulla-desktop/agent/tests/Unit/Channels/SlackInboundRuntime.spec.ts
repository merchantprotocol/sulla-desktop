// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2026 Praxeic Inc.
// SPDX-License-Identifier: GPL-2.0-or-later
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { SlackRegistrationScheduler } from '@pkg/main/cloud/slack/SlackRegistrationScheduler';

const { bindings, receiveRemoteA2a, integrationState, integrationService } = vi.hoisted(() => {
  const state: {
    accounts: Array<Record<string, unknown>>;
    revisions: Map<string, number>;
    listeners: Set<(change: { integrationId: string; accountId: string; property: string }) => void>;
    viewListeners: Set<(change: { integrationId: string; accountId?: string; viewId: string; action: 'opened' | 'hidden' }) => void>;
    views: Map<string, { integrationId: string; accountId?: string; viewId: string; action: 'opened' | 'hidden' }>;
  } = {
    accounts: [], revisions: new Map(), listeners: new Set(), viewListeners: new Set(), views: new Map(),
  };
  const service = {
    getAccounts: vi.fn(async() => state.accounts),
    getIntegrationAccountRevision: vi.fn(async(_integrationId: string, accountId: string) => state.revisions.get(accountId)),
    onCredentialChange: vi.fn((listener: (change: { integrationId: string; accountId: string; property: string }) => void) => {
      state.listeners.add(listener);
      return () => state.listeners.delete(listener);
    }),
    onVaultViewChange: vi.fn((listener: (change: { integrationId: string; accountId?: string; viewId: string; action: 'opened' | 'hidden' }) => void) => {
      state.viewListeners.add(listener);
      return () => state.viewListeners.delete(listener);
    }),
    getActiveVaultViews: vi.fn((integrationId?: string) => [...state.views.values()].filter(view => !integrationId || view.integrationId === integrationId)),
    notifyVaultViewChange: (change: { integrationId: string; accountId?: string; viewId: string; action: 'opened' | 'hidden' }) => {
      if (change.action === 'opened') state.views.set(change.viewId, change);
      else state.views.delete(change.viewId);
      for (const listener of state.viewListeners) listener(change);
    },
    notifyCredentialChange: (integrationId: string, accountId: string, property: string) => {
      for (const listener of state.listeners) listener({ integrationId, accountId, property });
    },
  };
  return {
    bindings: {
      claimReceipt: vi.fn(async() => true), isReceiptComplete: vi.fn(async() => false),
      completeReceipt: vi.fn(async() => {}), releaseReceipt: vi.fn(async() => {}),
      findThread: vi.fn(async() => null), findFallback: vi.fn(async() => null), save: vi.fn(async(binding: unknown) => binding),
    },
    receiveRemoteA2a: vi.fn(async(_envelope: unknown) => 'queued' as const),
    integrationState: state,
    integrationService: service,
  };
});

vi.mock('@pkg/agent/app/Repositories/PostgresConversationBindingRepository', () => ({
  PostgresConversationBindingRepository: class { constructor() { return bindings; } },
}));
vi.mock('@pkg/agent/services/IntegrationService', () => ({ getIntegrationService: () => integrationService }));
vi.mock('@pkg/agent/integrations/slack/BrokerSlackApiTransport', () => ({ BrokerSlackApiTransport: class {} }));
vi.mock('@pkg/agent/integrations/slack/SlackAccountResolver', () => ({ SlackAccountResolver: class {} }));
vi.mock('@pkg/agent/integrations/slack/SlackWebApiClient', () => ({ SlackWebApiClient: class {
  authTest = vi.fn(async() => ({ team_id: 'T1', user_id: 'UBOT', bot_id: 'B1' }));
  botsInfo = vi.fn(async() => ({ bot: { app_id: 'A1' } }));
} }));
vi.mock('@pkg/agent/integrations/slack/SlackSystemContextIssuer', () => ({ SlackSystemContextIssuer: class { issue = vi.fn(async() => ({})) } }));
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
async function startSlackBeforeA2a(processor?: { handle: (frame: unknown) => Promise<void> }) {
  vi.resetModules();
  const { SlackInboundRuntime } = await import('@pkg/main/cloud/slack/SlackInboundRuntime');
  const { conversationServerA2aThreadLedgerProvider } = await import('@pkg/main/cloud/ConversationServerA2aThreadLedgerProvider');
  const cloud = { ack: vi.fn(async() => {}), pending: vi.fn(async(): Promise<unknown[]> => []),
    registerWorkspace: vi.fn(async() => ({ ok: true, signingSecretStored: true, claimStatus: 'verified' as const })) };
  return { runtime: new SlackInboundRuntime(cloud as any, processor as any), provider: conversationServerA2aThreadLedgerProvider, cloud };
}

function expectNoLegacyBinding() {
  expect(bindings.findThread).not.toHaveBeenCalled();
  expect(bindings.findFallback).not.toHaveBeenCalled();
  expect(bindings.save).not.toHaveBeenCalled();
}

// Story: A Slack message routed to an agent reaches that agent even when Slack starts before agent messaging
// Asked: Slack software factory epic · Source: PR #4824 brief from the Coding Manager
// Catches: a waiting message stuck until reconnect, acked before delivery, or dropped into the legacy Slack inbox
describe('Slack inbound runtime started before the A2A ledger', () => {
  beforeEach(() => { vi.clearAllMocks(); integrationState.accounts = []; integrationState.revisions.clear(); integrationState.listeners.clear(); integrationState.viewListeners.clear(); integrationState.views.clear(); vi.useFakeTimers(); });
  afterEach(() => { vi.useRealTimers(); });

  it('keeps a pending event unacknowledged, then delivers it as soon as the ledger is configured', async() => {
    const { runtime, provider, cloud } = await startSlackBeforeA2a();
    cloud.pending.mockResolvedValue([frame]);

    await expect(runtime.drain()).rejects.toMatchObject({ errors: [expect.objectContaining({ retryable: true })] });
    expect(bindings.releaseReceipt).toHaveBeenCalledWith('slack', 'event-1');
    expect(cloud.ack).not.toHaveBeenCalled();
    expect(receiveRemoteA2a).not.toHaveBeenCalled();

    // waitFor stays under the 2s retry delay, so only the configuration signal can deliver this.
    provider.set({ getOrCreateLocalThreadId: async() => 'ledger-thread-1', getLocalThreadId: async() => undefined } as any);
    await vi.waitFor(() => expect(cloud.ack).toHaveBeenCalled());

    expect(cloud.ack.mock.calls).toEqual([[['queue-1']]]);
    expect(receiveRemoteA2a).toHaveBeenCalledTimes(1);
    expect(receiveRemoteA2a).toHaveBeenCalledWith(expect.objectContaining({
      recipientLocalAgentId: 'factory-agent', localThreadId: 'ledger-thread-1',
    }));
    expectNoLegacyBinding();
    runtime.dispose();
  });
});

// Story: A Slack message that cannot be delivered yet is retried without hammering Cloud
// Asked: Slack software factory epic · Source: PR #4824 fix_first review, brief from the Coding Manager
// Catches: stacked retry timers, unbounded or never-reset backoff, retries continuing after stop or shutdown
describe('Slack inbound drain retry backoff', () => {
  beforeEach(() => { vi.clearAllMocks(); integrationState.accounts = []; integrationState.revisions.clear(); integrationState.listeners.clear(); integrationState.viewListeners.clear(); integrationState.views.clear(); });
  afterEach(() => { vi.useRealTimers(); });

  async function startWithFailingDelivery() {
    const processor = { handle: vi.fn(async(_frame: unknown): Promise<void> => { throw Object.assign(new Error('not ready'), { retryable: true }); }) };
    const started = await startSlackBeforeA2a(processor);
    started.cloud.pending.mockResolvedValue([frame]);
    vi.useFakeTimers();
    return { ...started, processor };
  }

  async function expectNextRetryAfter(cloud: { pending: ReturnType<typeof vi.fn> }, delayMs: number) {
    const before = cloud.pending.mock.calls.length;
    await vi.advanceTimersByTimeAsync(delayMs - 1);
    expect(cloud.pending).toHaveBeenCalledTimes(before);
    await vi.advanceTimersByTimeAsync(1);
    expect(cloud.pending).toHaveBeenCalledTimes(before + 1);
  }

  it('keeps one timer and doubles the delay from 2s to a 60s cap', async() => {
    const { runtime, cloud } = await startWithFailingDelivery();

    await expect(runtime.handle(frame)).rejects.toThrow('not ready');
    await expect(runtime.drain()).rejects.toThrow();
    await expect(runtime.drain()).rejects.toThrow();
    expect(vi.getTimerCount()).toBe(1);

    for (const delayMs of [2_000, 4_000, 8_000, 16_000, 32_000, 60_000, 60_000]) {
      await expectNextRetryAfter(cloud, delayMs);
      expect(vi.getTimerCount()).toBe(1);
    }
    runtime.dispose();
  });

  it('cancels the retry and restarts at 2s after a successful drain or a stop', async() => {
    const { runtime, cloud, processor } = await startWithFailingDelivery();
    await expect(runtime.drain()).rejects.toThrow();
    await expectNextRetryAfter(cloud, 2_000);

    processor.handle.mockResolvedValueOnce(undefined);
    await runtime.drain();
    expect(vi.getTimerCount()).toBe(0);
    await expect(runtime.drain()).rejects.toThrow();
    await expectNextRetryAfter(cloud, 2_000);

    runtime.stop();
    expect(vi.getTimerCount()).toBe(0);
    await expect(runtime.drain()).rejects.toThrow();
    await expectNextRetryAfter(cloud, 2_000);
    runtime.dispose();
  });

  it('does no more work after dispose', async() => {
    const { runtime, cloud, provider } = await startWithFailingDelivery();
    await expect(runtime.drain()).rejects.toThrow();

    runtime.dispose();
    provider.set({} as any);
    await runtime.drain();
    await vi.advanceTimersByTimeAsync(120_000);

    expect(cloud.pending).toHaveBeenCalledTimes(1);
  });
});

describe('Slack registration credential-change trigger', () => {
  beforeEach(() => { vi.clearAllMocks(); integrationState.accounts = []; integrationState.revisions.clear(); integrationState.listeners.clear(); integrationState.viewListeners.clear(); integrationState.views.clear(); vi.useFakeTimers(); });
  afterEach(() => { vi.useRealTimers(); });

  it('registers the saved account when the UI publishes a credential change', async() => {
    // risk: a container-vault save must trigger Cloud registration while the Slack runtime is already running
    const { runtime, cloud } = await startSlackBeforeA2a();
    await vi.advanceTimersByTimeAsync(0);
    integrationState.accounts = [{ account_id: 'workspace-account', connected: true, credentialRequired: true }];

    integrationService.notifyCredentialChange('slack', 'workspace-account', 'signing_secret');
    await vi.advanceTimersByTimeAsync(1_500);

    expect(cloud.registerWorkspace).toHaveBeenCalledWith('A1', 'T1', 'workspace-account');
    runtime.dispose();
  });

  it('registers a changed Vault revision during an open Slack editor without a credential notification', async() => {
    // risk: a container-Vault save must register within seconds even when the isolated view remains open
    const { runtime, cloud } = await startSlackBeforeA2a();
    await vi.advanceTimersByTimeAsync(0);
    integrationState.accounts = [{ account_id: 'workspace-account', connected: true, credentialRequired: true }];
    integrationState.revisions.set('workspace-account', 1);
    integrationService.notifyVaultViewChange({ integrationId: 'slack', accountId: 'workspace-account', viewId: 'slack-editor', action: 'opened' });
    await vi.advanceTimersByTimeAsync(0);
    expect(cloud.registerWorkspace).toHaveBeenCalledTimes(1);

    integrationState.revisions.set('workspace-account', 2);
    await vi.advanceTimersByTimeAsync(6_500);

    expect(cloud.registerWorkspace).toHaveBeenCalledTimes(2);
    expect(cloud.registerWorkspace).toHaveBeenLastCalledWith('A1', 'T1', 'workspace-account');
    integrationService.notifyVaultViewChange({ integrationId: 'slack', accountId: 'workspace-account', viewId: 'slack-editor', action: 'hidden' });
    runtime.dispose();
  });

  it('rechecks all Slack accounts when the isolated Vault view hides', async() => {
    // risk: a save that races the last metadata poll must still register when the user closes the Vault editor
    const { runtime, cloud } = await startSlackBeforeA2a();
    await vi.advanceTimersByTimeAsync(0);
    integrationState.accounts = [{ account_id: 'workspace-account', connected: true, credentialRequired: true }];
    integrationState.revisions.set('workspace-account', 1);
    integrationService.notifyVaultViewChange({ integrationId: 'slack', accountId: 'workspace-account', viewId: 'slack-editor', action: 'opened' });
    await vi.advanceTimersByTimeAsync(0);
    expect(cloud.registerWorkspace).toHaveBeenCalledTimes(1);

    integrationState.revisions.set('workspace-account', 2);
    integrationService.notifyVaultViewChange({ integrationId: 'slack', accountId: 'workspace-account', viewId: 'slack-editor', action: 'hidden' });
    await vi.advanceTimersByTimeAsync(0);

    expect(cloud.registerWorkspace).toHaveBeenCalledTimes(2);
    runtime.dispose();
  });

  it('replays a credential change received while stopped on the next inbound start', async() => {
    // risk: a Slack credential save during Cloud disconnect must not be lost until an app restart
    const { runtime, cloud } = await startSlackBeforeA2a();
    await vi.advanceTimersByTimeAsync(0);
    runtime.stop();
    integrationState.accounts = [{ account_id: 'workspace-account', connected: true, credentialRequired: true }];
    integrationService.notifyCredentialChange('slack', 'workspace-account', 'signing_secret');
    await vi.advanceTimersByTimeAsync(SlackRegistrationScheduler.CREDENTIAL_DEBOUNCE_MS);
    expect(cloud.registerWorkspace).not.toHaveBeenCalled();

    await runtime.drain();

    expect(cloud.registerWorkspace).toHaveBeenCalledWith('A1', 'T1', 'workspace-account');
    runtime.dispose();
  });
});
