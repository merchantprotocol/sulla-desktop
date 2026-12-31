// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Praxeic Inc.
// SPDX-License-Identifier: GPL-2.0-or-later
import { ChannelInboundDelivery } from '@pkg/agent/channels/ChannelInboundDelivery';
import { SlackThreadContextSource } from '@pkg/agent/channels/SlackThreadContextSource';
import { SlackWorkspaceAccountRegistry } from '@pkg/agent/channels/SlackWorkspaceAccountRegistry';
import { SlackSystemContextIssuer } from '@pkg/agent/integrations/slack/SlackSystemContextIssuer';
import { SlackAccountResolver } from '@pkg/agent/integrations/slack/SlackAccountResolver';
import { BrokerSlackApiTransport } from '@pkg/agent/integrations/slack/BrokerSlackApiTransport';
import { SlackWebApiClient } from '@pkg/agent/integrations/slack/SlackWebApiClient';
import { getIntegrationService, type IntegrationService, type IntegrationVaultViewChange } from '@pkg/agent/services/IntegrationService';
import { SlackWorkspaceRegistrar } from './SlackWorkspaceRegistrar';
import { SlackRegistrationScheduler } from './SlackRegistrationScheduler';
import { InboundEventProcessor } from '@pkg/agent/channels/InboundEventProcessor';
import { InboundRouterService } from '@pkg/agent/channels/InboundRouterService';
import { PostgresConversationBindingRepository } from '@pkg/agent/app/Repositories/PostgresConversationBindingRepository';
import { SlackChannelAdapter } from '@pkg/agent/channels/SlackChannelAdapter';
import { SlackSenderAllowlist } from '@pkg/agent/channels/SlackSenderAllowlist';
import { SlackWorkspaceMemberTrust } from '@pkg/agent/channels/SlackWorkspaceMemberTrust';
import { SlackRoutingSettingsService } from '@pkg/agent/channels/SlackRoutingSettingsService';
import { SlackRoutingDeliveryObserver } from '@pkg/agent/channels/SlackRoutingDeliveryObserver';
import { ExistingSlackJobSender, LocalSlackChatSender, ConversationHistorySlackThreadFactory } from './SlackInboundServices';
import { SlackA2aEnvelopeAdapter } from './SlackA2aEnvelopeAdapter';
import { SlackCloudClient, type SlackInboundFrame } from './SlackCloudClient';
import { SlackWorkspaceChannelCatalog } from './SlackWorkspaceChannelCatalog';
import { SlackRoutingIpcRegistrar } from './SlackRoutingIpcRegistrar';
import { conversationServerA2aThreadLedgerProvider } from '../ConversationServerA2aThreadLedgerProvider';
import { ConversationServersA2aDeliveryEventStore } from '../ConversationServersA2aDeliveryObserver';
import { getIpcMainProxy } from '@pkg/main/ipcMain';
import type { A2aInboundEnvelope } from '@pkg/shared/conversationServerA2a';
import Logging from '@pkg/utils/logging';

const console = Logging.background;
const RETRY_DRAIN_BASE_MS = 2_000;
const RETRY_DRAIN_MAX_MS = 60_000;
const SLACK_VAULT_REVISION_POLL_MS = 5_000;

class SlackA2aThreadLedgerUnavailableError extends Error {
  readonly retryable = true;

  constructor() {
    super('Slack A2A thread ledger is not configured yet; retry inbound delivery after A2A startup.');
    this.name = 'SlackA2aThreadLedgerUnavailableError';
  }
}

/** Resolves the shared ledger at use time so channel startup can precede A2A startup. */
class SlackA2aThreadLedgerProviderAdapter {
  constructor(
    private readonly provider: Pick<typeof conversationServerA2aThreadLedgerProvider, 'getIfConfigured'>,
  ) {}

  async getOrCreateLocalThreadId(serverId: string, channelId: string, threadRootId: string, localAgentId: string): Promise<string> {
    return this.requireLedger().getOrCreateLocalThreadId(serverId, channelId, threadRootId, localAgentId);
  }

  async getLocalThreadId(serverId: string, channelId: string, threadRootId: string, localAgentId: string): Promise<string | undefined> {
    return this.requireLedger().getLocalThreadId(serverId, channelId, threadRootId, localAgentId);
  }

  assertConfigured(): void {
    this.requireLedger();
  }

  private requireLedger() {
    const ledger = this.provider.getIfConfigured();
    if (!ledger) throw new SlackA2aThreadLedgerUnavailableError();
    return ledger;
  }
}

/** Wires Cloud push and offline-drain events into the durable local channel pipeline. */
export class SlackInboundRuntime {
  private readonly processor: InboundEventProcessor;
  private readonly accountsByTeam = new SlackWorkspaceAccountRegistry();
  private readonly workspaceRegistrar: SlackWorkspaceRegistrar;
  private readonly registrationScheduler: SlackRegistrationScheduler;
  private draining: Promise<void> | null = null;
  private retryDrainTimer: ReturnType<typeof setTimeout> | null = null;
  private retryDrainDelayMs = RETRY_DRAIN_BASE_MS;
  private stopped = false;
  private disposed = false;
  private unsubscribeLedgerConfiguration: (() => void) | null = null;
  private unsubscribeCredentialChange: (() => void) | null = null;
  private unsubscribeVaultViewChange: (() => void) | null = null;
  private readonly activeVaultViews = new Set<string>();
  private readonly vaultAccountRevisions = new Map<string, number | undefined>();
  private vaultRevisionPollTimer: ReturnType<typeof setInterval> | null = null;
  private vaultRevisionCheck: Promise<void> | null = null;
  private vaultRevisionBaselineReady = false;

  constructor(
    private readonly cloud: SlackCloudClient,
    processor?: InboundEventProcessor,
    private readonly sharedDeliveries: ConversationServersA2aDeliveryEventStore = new ConversationServersA2aDeliveryEventStore(),
    private readonly onRegistrationStatusChanged: () => void = () => {},
    private readonly integrations: IntegrationService = getIntegrationService(),
  ) {
    const bindings = new PostgresConversationBindingRepository();
    const integrations = this.integrations;
    const issuer = new SlackSystemContextIssuer();
    const api = new SlackWebApiClient(new BrokerSlackApiTransport(), new SlackAccountResolver(integrations));
    const routingSettings = new SlackRoutingSettingsService();
    const routingEvents = new SlackRoutingDeliveryObserver(this.sharedDeliveries);
    const context = new SlackThreadContextSource(api, this.accountsByTeam, issuer);
    const trust = new SlackWorkspaceMemberTrust(api, this.accountsByTeam, issuer, new SlackSenderAllowlist(), routingSettings);
    const a2aThreadLedger = new SlackA2aThreadLedgerProviderAdapter(conversationServerA2aThreadLedgerProvider);
    const a2aEnvelope = new SlackA2aEnvelopeAdapter(a2aThreadLedger);
    const router = new InboundRouterService(bindings, trust, new ConversationHistorySlackThreadFactory(), context, this.accountsByTeam,
      routingSettings, a2aEnvelope, undefined, a2aThreadLedger);
    this.workspaceRegistrar = new SlackWorkspaceRegistrar(cloud, this.accountsByTeam, integrations, issuer, api, console,
      this.onRegistrationStatusChanged);
    this.registrationScheduler = new SlackRegistrationScheduler(this.workspaceRegistrar, error => {
      console.warn('[SlackInboundRuntime] Workspace registration failed; continuing with inbound processing', {
        errorName: error instanceof Error ? error.name : 'unknown',
      });
    });
    this.unsubscribeCredentialChange = integrations.onCredentialChange(change => {
      if (change.integrationId === 'slack' && ['signing_secret', 'bot_token'].includes(change.property)) {
        this.registrationScheduler.credentialChanged(change.accountId);
      }
    });
    this.unsubscribeVaultViewChange = integrations.onVaultViewChange(change => this.handleVaultViewChange(change));
    for (const view of integrations.getActiveVaultViews('slack')) this.handleVaultViewChange(view);
    void this.registrationScheduler.start();
    const delivery = new ChannelInboundDelivery(new LocalSlackChatSender(), new ExistingSlackJobSender());
    const a2aInbox = {
      receiveRemoteA2a: async(envelope: A2aInboundEnvelope) => (await import('@pkg/agent/services/BackendGraphWebSocketService')).getBackendGraphWebSocketService().receiveRemoteA2a(envelope),
    };
    this.processor = processor ?? new InboundEventProcessor(new SlackChannelAdapter(this.accountsByTeam), bindings, router, delivery,
      ids => cloud.ack(ids), a2aInbox, this.sharedDeliveries);
    if (!processor) {
      const channels = new SlackWorkspaceChannelCatalog(api, integrations, issuer);
      new SlackRoutingIpcRegistrar(channels, routingEvents, this.workspaceRegistrar).register(getIpcMainProxy(console));
    }
    this.unsubscribeLedgerConfiguration = conversationServerA2aThreadLedgerProvider.onConfigured(() => this.onLedgerConfigured());
  }

  async handle(frame: Record<string, unknown>): Promise<void> {
    if (this.disposed) return;
    this.stopped = false;
    await this.registrationScheduler.registerAll();
    try { await this.processor.handle(frame); }
    catch (error) {
      if (this.hasRetryableLedgerFailure(error)) this.scheduleRetryDrain();
      throw error;
    }
  }

  drain(): Promise<void> {
    if (this.disposed) return Promise.resolve();
    this.stopped = false;
    if (this.draining) return this.draining;
    this.draining = this.registrationScheduler.registerAll().then(() => this.processPending())
      .then(() => { this.clearRetryDrain(); })
      .catch(error => {
        if (this.hasRetryableLedgerFailure(error)) this.scheduleRetryDrain();
        throw error;
      })
      .finally(() => { this.draining = null; });
    return this.draining;
  }

  stop(): void {
    this.stopped = true;
    this.clearRetryDrain();
    this.registrationScheduler.stop();
  }

  dispose(): void {
    if (this.disposed) return;
    this.stop();
    this.disposed = true;
    this.registrationScheduler.dispose();
    this.unsubscribeLedgerConfiguration?.();
    this.unsubscribeLedgerConfiguration = null;
    this.unsubscribeCredentialChange?.();
    this.unsubscribeCredentialChange = null;
    this.unsubscribeVaultViewChange?.();
    this.unsubscribeVaultViewChange = null;
    this.activeVaultViews.clear();
    this.stopVaultRevisionMonitoring();
  }

  private onLedgerConfigured(): void {
    if (this.stopped || this.disposed) return;
    this.clearRetryDrain(false);
    const activeDrain = this.draining;
    if (activeDrain) {
      void activeDrain.then(
        () => this.drainAfterLedgerConfiguration(),
        () => this.drainAfterLedgerConfiguration(),
      );
      return;
    }
    this.drainAfterLedgerConfiguration();
  }

  private handleVaultViewChange(change: IntegrationVaultViewChange): void {
    if (this.disposed || change.integrationId !== 'slack') return;
    if (change.action === 'opened') {
      this.activeVaultViews.add(change.viewId);
      if (!this.vaultRevisionPollTimer) this.startVaultRevisionMonitoring();
      return;
    }

    this.activeVaultViews.delete(change.viewId);
    if (this.stopped) void this.registrationScheduler.credentialsMayHaveChanged();
    else void this.registrationScheduler.registerAll();
    if (this.activeVaultViews.size === 0) this.stopVaultRevisionMonitoring();
  }

  private startVaultRevisionMonitoring(): void {
    this.vaultRevisionPollTimer = setInterval(() => {
      if (this.activeVaultViews.size === 0) {
        this.stopVaultRevisionMonitoring();
        return;
      }
      void this.refreshVaultAccountRevisions(false).catch(error => {
        console.warn('[SlackInboundRuntime] Vault revision poll failed', {
          errorName: error instanceof Error ? error.name : 'unknown',
        });
      });
    }, SLACK_VAULT_REVISION_POLL_MS);
    void this.refreshVaultAccountRevisions(true).catch(error => {
      console.warn('[SlackInboundRuntime] Vault revision check failed', {
        errorName: error instanceof Error ? error.name : 'unknown',
      });
    }).finally(() => {
      if (this.activeVaultViews.size > 0 && !this.disposed) void this.registrationScheduler.credentialsMayHaveChanged();
    });
  }

  private stopVaultRevisionMonitoring(): void {
    if (this.vaultRevisionPollTimer) clearInterval(this.vaultRevisionPollTimer);
    this.vaultRevisionPollTimer = null;
    this.vaultAccountRevisions.clear();
    this.vaultRevisionBaselineReady = false;
  }

  private refreshVaultAccountRevisions(baseline: boolean): Promise<void> {
    if (this.vaultRevisionCheck) return this.vaultRevisionCheck;
    const integrations = this.integrations;
    const check = (async() => {
      const accounts = await integrations.getAccounts('slack');
      const revisions = await Promise.all(accounts.map(async account => ({
        accountId: account.account_id,
        revision: await integrations.getIntegrationAccountRevision('slack', account.account_id).catch(() => undefined),
      })));
      const currentIds = new Set(revisions.map(({ accountId }) => accountId));
      const changedAccountIds: string[] = [];
      for (const { accountId, revision } of revisions) {
        const known = this.vaultAccountRevisions.has(accountId);
        const previous = this.vaultAccountRevisions.get(accountId);
        if (!baseline && this.vaultRevisionBaselineReady && revision !== undefined && (!known || previous !== revision)) changedAccountIds.push(accountId);
        if (revision !== undefined || !known) this.vaultAccountRevisions.set(accountId, revision);
      }
      for (const accountId of this.vaultAccountRevisions.keys()) {
        if (!currentIds.has(accountId)) this.vaultAccountRevisions.delete(accountId);
      }
      if (baseline) this.vaultRevisionBaselineReady = true;
      if (changedAccountIds.length) {
        for (const accountId of changedAccountIds) this.registrationScheduler.credentialChanged(accountId);
      }
    })().finally(() => {
      if (this.vaultRevisionCheck === check) this.vaultRevisionCheck = null;
    });
    this.vaultRevisionCheck = check;
    return check;
  }

  private drainAfterLedgerConfiguration(): void {
    if (this.stopped || this.disposed) return;
    this.drain().catch(error => this.logDrainFailure(error));
  }

  private scheduleRetryDrain(): void {
    if (this.stopped || this.disposed || this.retryDrainTimer) return;
    const delayMs = this.retryDrainDelayMs;
    this.retryDrainDelayMs = Math.min(this.retryDrainDelayMs * 2, RETRY_DRAIN_MAX_MS);
    this.retryDrainTimer = setTimeout(() => {
      this.retryDrainTimer = null;
      if (this.stopped || this.disposed) return;
      this.drain().catch(error => this.logDrainFailure(error));
    }, delayMs);
  }

  private clearRetryDrain(resetDelay = true): void {
    if (this.retryDrainTimer) {
      clearTimeout(this.retryDrainTimer);
      this.retryDrainTimer = null;
    }
    if (resetDelay) this.retryDrainDelayMs = RETRY_DRAIN_BASE_MS;
  }

  private hasRetryableLedgerFailure(error: unknown): boolean {
    if (error instanceof AggregateError) return error.errors.some(item => this.hasRetryableLedgerFailure(item));
    return typeof error === 'object' && error !== null && (error as { retryable?: unknown }).retryable === true;
  }

  private logDrainFailure(error: unknown): void {
    console.warn('[SlackInboundRuntime] Slack inbound drain failed', {
      errorName: error instanceof Error ? error.name : 'unknown',
    });
  }

  private async processPending(): Promise<void> {
    const frames = await this.cloud.pending();
    const failures: unknown[] = [];
    for (const frame of frames) {
      try { await this.processor.handle(frame as unknown as Record<string, unknown>); }
      catch (error) { failures.push(error); }
    }
    if (failures.length) throw new AggregateError(failures, 'One or more Slack inbound events failed');
  }
}
