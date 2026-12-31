// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2026 Praxeic Inc.
// SPDX-License-Identifier: GPL-2.0-or-later

import type { AgentDefinitionService } from '../../agent/services/AgentDefinitionService';
import { CloudOrgMembershipSource } from '../../agent/services/OrgMembershipDirectory';
import {
  ConversationServerA2aCursorRepository,
  ConversationServerA2aDedupeRepository,
  ConversationServerA2aSkipLedgerRepository,
  ConversationServerA2aThreadLedgerRepository,
} from '../../agent/services/ConversationServerA2aCursorRepository';
import type { ConversationServerA2aThreadLedgerProvider } from './ConversationServerA2aThreadLedgerProvider';
import { ConversationAgentRegistrar } from './ConversationAgentRegistrar';
import { AgentDefinitionRoutableAgentSource, BuiltInSullaRoutableAgentSource, CloudOrgMembershipOrgIdSource } from './ConversationAgentRegistrarSources';
import { ConversationServersA2aCloudMessageSource } from './ConversationServersA2aCloudMessageSource';
import { ConversationAgentDmCursorRepository } from '../../agent/services/ConversationAgentDmCursorRepository';
import { ConversationAgentDmsCloudClient } from './ConversationAgentDmsCloudClient';
import { ConversationAgentDmChannelSource, ConversationAgentDmMessageSource, type ConversationAgentDmReader } from './ConversationAgentDmSources';
import { ConversationServersA2aCompositeListener } from './ConversationServersA2aCompositeListener';
import { ConversationAgentDmCatchUpPoller } from './ConversationAgentDmCatchUpPoller';
import { AgentDmDeliveryReceiptReporter } from './AgentDmDeliveryReceiptReporter';
import { ConversationAgentDmDeliveryReceiptSink } from './ConversationAgentDmDeliveryReceiptSink';
import { ConversationAgentDmDeliveryLog, type ConversationServersA2aDeliveryObserver } from './ConversationServersA2aDeliveryObserver';
import { ConversationAgentDmSameDevicePolicy } from './ConversationServersA2aOwnDevicePolicy';
import {
  ConversationServersA2aListener,
  TimeoutConversationServersA2aScheduler,
  type ConversationServersA2aInboundSink,
  type ConversationServersA2aSkipNoticeSink,
} from './ConversationServersA2aListener';
import type { ConversationServersCloudClient } from '../ConversationServersCloudClient';
import { ConversationServersHumanScopeWatchPolicy } from './ConversationServersChannelWatchPolicy';
import { ConversationServersHumanMessageDelivery, ConversationServersHumanMessageLog } from './ConversationServersHumanMessageDelivery';
import { ConversationServersHumanThreadRepository } from './ConversationServersHumanThreadRepository';
import { ConversationServersChannelMentionRoster, ConversationServersHumanChannelRowHandler } from './ConversationServersHumanChannelRowHandler';
import { ConversationAgentDmHumanRowHandler, ConversationAgentDmParticipantDirectory } from './ConversationAgentDmHumanRowHandler';

/** Builds registration only after DB migrations and bundled agent seeding complete. */
export class ConversationServersA2aRegistrarFactory {
  constructor(private readonly dependencies: {
    cloud: ConversationServersCloudClient;
    ensureDatabaseReady(): Promise<void>;
    loadAgentDefinitions(): Promise<Pick<AgentDefinitionService, 'list'>>;
    logger: Pick<Console, 'warn'> & Partial<Pick<Console, 'log'>>;
  }) {}

  async create(): Promise<ConversationAgentRegistrar> {
    await this.dependencies.ensureDatabaseReady();
    const definitions = await this.dependencies.loadAgentDefinitions();
    return new ConversationAgentRegistrar(
      this.dependencies.cloud,
      new BuiltInSullaRoutableAgentSource(new AgentDefinitionRoutableAgentSource(definitions)),
      new CloudOrgMembershipOrgIdSource(new CloudOrgMembershipSource()),
      this.dependencies.logger,
    );
  }
}

/**
 * Builds the a2a-channel and agent-DM listeners once and resolves backend websocket services lazily
 * for every durable delivery. Both share the device id, registrar, dedupe/skip ledgers, the one
 * main-process thread ledger and the AgentInbox sinks; DM state is keyed under the `agent-dm` scope.
 * Only the DM listener delivers a same-device message to another local agent; channels keep the v1 echo skip.
 */
export class ConversationServersA2aListenerFactory {
  private threads: ConversationServerA2aThreadLedgerRepository | null = null;

  constructor(private readonly dependencies: {
    cloud: ConversationServersCloudClient;
    dmCloud?: ConversationAgentDmReader & Pick<ConversationAgentDmsCloudClient, 'markDelivered'>;
    deviceId(): Promise<string>;
    createThreadLedger(): ConversationServerA2aThreadLedgerRepository;
    threadLedgerProvider: Pick<ConversationServerA2aThreadLedgerProvider, 'set'>;
    loadBackend(): Promise<ConversationServersA2aInboundSink & ConversationServersA2aSkipNoticeSink>;
    /** True while the Cloud LiveEvents socket is open; slows the DM catch-up poll to a safety net. */
    liveConnected?(): boolean;
    logger?: Pick<Console, 'log' | 'warn'>;
    deliveryObserver?: ConversationServersA2aDeliveryObserver;
    dmPollIntervalMs?: number;
  }) {}

  async create(registrar: ConversationAgentRegistrar): Promise<ConversationServersA2aCompositeListener> {
    const deviceId = await this.dependencies.deviceId();
    const logger = this.dependencies.logger ?? console;
    const threads = this.getThreadLedger();
    this.dependencies.threadLedgerProvider.set(threads);
    const shared = {
      localRegistrations: registrar,
      deviceId,
      dedupe: new ConversationServerA2aDedupeRepository(),
      threads,
      skips: new ConversationServerA2aSkipLedgerRepository(),
      ...(this.dependencies.deliveryObserver ? { deliveryObserver: this.dependencies.deliveryObserver } : {}),
      inboundSink: {
        receiveRemoteA2a: async(envelope: Parameters<ConversationServersA2aInboundSink['receiveRemoteA2a']>[0]) => (await this.dependencies.loadBackend()).receiveRemoteA2a(envelope),
      },
      skipNoticeSink: {
        surfaceRemoteA2aSkipNotice: async(notice: Parameters<ConversationServersA2aSkipNoticeSink['surfaceRemoteA2aSkipNotice']>[0]) => (await this.dependencies.loadBackend()).surfaceRemoteA2aSkipNotice(notice),
      },
    };
    // Human messages (Conversations text) share one persisted reply-grant/thread-root ledger and log.
    const humanThreads = new ConversationServersHumanThreadRepository();
    const humanLog = new ConversationServersHumanMessageLog(logger);
    const humanDelivery = new ConversationServersHumanMessageDelivery({
      localRegistrations: registrar,
      threads,
      humanThreads,
      inboundSink: shared.inboundSink,
      log: humanLog,
    });
    const channels = new ConversationServersA2aListener({
      ...shared,
      messageSource: new ConversationServersA2aCloudMessageSource(this.dependencies.cloud, this.dependencies.cloud.agentReplyClient),
      channelSource: this.dependencies.cloud,
      cursors: new ConversationServerA2aCursorRepository(),
      scheduler: new TimeoutConversationServersA2aScheduler(),
      watchPolicy: new ConversationServersHumanScopeWatchPolicy(registrar),
      humanRows: new ConversationServersHumanChannelRowHandler({
        roster: new ConversationServersChannelMentionRoster(registrar, this.dependencies.cloud),
        humanThreads,
        delivery: humanDelivery,
        log: humanLog,
      }),
    });
    const dmCloud = this.dependencies.dmCloud ?? new ConversationAgentDmsCloudClient();
    const deliveryReceiptReporter = new AgentDmDeliveryReceiptReporter(dmCloud, {
      info: message => logger.log(message),
      warn: message => logger.warn(message),
    });
    const dmInboundSink = new ConversationAgentDmDeliveryReceiptSink(shared.inboundSink, deliveryReceiptReporter, deviceId);
    const dmHumanDelivery = new ConversationServersHumanMessageDelivery({
      localRegistrations: registrar,
      threads,
      humanThreads,
      inboundSink: dmInboundSink,
      log: humanLog,
    });
    const dmCursors = new ConversationAgentDmCursorRepository();
    const dmParticipants = new ConversationAgentDmParticipantDirectory();
    const dms = new ConversationServersA2aListener({
      ...shared,
      inboundSink: dmInboundSink,
      messageSource: new ConversationAgentDmMessageSource(dmCloud, dmCursors),
      channelSource: new ConversationAgentDmChannelSource(dmCloud, dmCursors, dmParticipants),
      humanRows: new ConversationAgentDmHumanRowHandler({ participants: dmParticipants, humanThreads, delivery: dmHumanDelivery, log: humanLog }),
      cursors: dmCursors,
      ownDevicePolicy: new ConversationAgentDmSameDevicePolicy(registrar),
      scheduler: new TimeoutConversationServersA2aScheduler(),
      deliveryObserver: new ConversationAgentDmDeliveryLog(logger),
    });
    const poller = new ConversationAgentDmCatchUpPoller({
      reader: dmCloud,
      cursors: dmCursors,
      catchUp: dmId => dms.onChannelChanged(dmId),
      scheduler: new TimeoutConversationServersA2aScheduler(),
      liveConnected: () => this.dependencies.liveConnected?.() === true,
      logger,
      fallbackIntervalMs: this.dependencies.dmPollIntervalMs,
    });
    return new ConversationServersA2aCompositeListener(channels, dms, poller);
  }

  private getThreadLedger(): ConversationServerA2aThreadLedgerRepository {
    if (!this.threads) {
      this.threads = this.dependencies.createThreadLedger();
      // A DM thread whose History row failed to save before the last exit is listed now.
      const threads = this.threads;
      void Promise.resolve().then(() => threads.resumePendingThreadAnnouncements())
        .catch(error => (this.dependencies.logger ?? console).warn('[ConversationServersA2a] Could not list pending DM threads in History:', error instanceof Error ? error.message : error));
    }
    return this.threads;
  }
}

/** Adapts the database-backed agent service without requiring it before the runtime's build gate. */
export class ConversationServersA2aAgentChangeSource {
  constructor(
    private readonly loadAgentDefinitions: () => Promise<Pick<AgentDefinitionService, 'onRoutableAgentsChanged'>>,
    private readonly logger: Pick<Console, 'warn'>,
  ) {}

  onRoutableAgentsChanged(listener: () => void): () => void {
    let active = true;
    let unsubscribe: (() => void) | null = null;
    void this.loadAgentDefinitions().then(definitions => {
      if (active) unsubscribe = definitions.onRoutableAgentsChanged(listener);
    }).catch(error => {
      this.logger.warn('[CloudLifecycle] Could not install A2A local-agent change hook:', error instanceof Error ? error.message : 'unknown error');
    });
    return () => {
      active = false;
      unsubscribe?.();
      unsubscribe = null;
    };
  }
}
