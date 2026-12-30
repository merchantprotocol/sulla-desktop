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
import { getIntegrationService } from '@pkg/agent/services/IntegrationService';
import { SlackWorkspaceRegistrar } from './SlackWorkspaceRegistrar';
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

const REGISTRATION_MIN_INTERVAL_MS = 60_000;

/** Wires Cloud push and offline-drain events into the durable local channel pipeline. */
export class SlackInboundRuntime {
  private readonly processor: InboundEventProcessor;
  private readonly accountsByTeam = new SlackWorkspaceAccountRegistry();
  private readonly workspaceRegistrar: SlackWorkspaceRegistrar;
  private draining: Promise<void> | null = null;
  private workspaceRegistration: Promise<void> | null = null;
  private lastRegistrationAt = 0;

  constructor(
    private readonly cloud: SlackCloudClient,
    processor?: InboundEventProcessor,
    private readonly sharedDeliveries: ConversationServersA2aDeliveryEventStore = new ConversationServersA2aDeliveryEventStore(),
  ) {
    const bindings = new PostgresConversationBindingRepository();
    const integrations = getIntegrationService();
    const issuer = new SlackSystemContextIssuer();
    const api = new SlackWebApiClient(new BrokerSlackApiTransport(), new SlackAccountResolver(integrations));
    const routingSettings = new SlackRoutingSettingsService();
    const routingEvents = new SlackRoutingDeliveryObserver(this.sharedDeliveries);
    const context = new SlackThreadContextSource(api, this.accountsByTeam, issuer);
    const trust = new SlackWorkspaceMemberTrust(api, this.accountsByTeam, issuer, new SlackSenderAllowlist(), routingSettings);
    const a2aEnvelope = new SlackA2aEnvelopeAdapter({
      getOrCreateLocalThreadId: (serverId, channelId, threadRootId, localAgentId) =>
        conversationServerA2aThreadLedgerProvider.get().getOrCreateLocalThreadId(serverId, channelId, threadRootId, localAgentId),
    });
    const router = new InboundRouterService(bindings, trust, new ConversationHistorySlackThreadFactory(), context, this.accountsByTeam,
      routingSettings, routingEvents, a2aEnvelope, undefined, conversationServerA2aThreadLedgerProvider.get());
    this.workspaceRegistrar = new SlackWorkspaceRegistrar(cloud, this.accountsByTeam, integrations, issuer, api);
    void this.registerWorkspacesBestEffort();
    const delivery = new ChannelInboundDelivery(new LocalSlackChatSender(), new ExistingSlackJobSender());
    const a2aInbox = {
      receiveRemoteA2a: async envelope => (await import('@pkg/agent/services/BackendGraphWebSocketService')).getBackendGraphWebSocketService().receiveRemoteA2a(envelope),
    };
    this.processor = processor ?? new InboundEventProcessor(new SlackChannelAdapter(this.accountsByTeam), bindings, router, delivery,
      ids => cloud.ack(ids), a2aInbox, this.sharedDeliveries);
    if (!processor) {
      const channels = new SlackWorkspaceChannelCatalog(api, integrations, issuer);
      new SlackRoutingIpcRegistrar(channels, routingEvents, this.workspaceRegistrar).register(getIpcMainProxy());
    }
  }

  async handle(frame: Record<string, unknown>): Promise<void> {
    await this.registerWorkspacesBestEffort();
    await this.processor.handle(frame);
  }

  drain(): Promise<void> {
    if (this.draining) return this.draining;
    this.draining = this.registerWorkspacesBestEffort().then(() => this.processPending()).finally(() => { this.draining = null; });
    return this.draining;
  }

  /** Registration is best-effort: a failure is logged and never blocks inbound processing. */
  private async registerWorkspacesBestEffort(): Promise<void> {
    if (this.workspaceRegistration) return this.workspaceRegistration;
    if (Date.now() - this.lastRegistrationAt < REGISTRATION_MIN_INTERVAL_MS) return;
    this.lastRegistrationAt = Date.now();
    const registration = this.workspaceRegistrar.registerConnectedWorkspaces().catch(error => {
      console.warn('[SlackInboundRuntime] Workspace registration failed; continuing with inbound processing', {
        errorName: (error as Error)?.name ?? 'unknown',
      });
    }).finally(() => { this.workspaceRegistration = null; });
    this.workspaceRegistration = registration;
    return registration;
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
