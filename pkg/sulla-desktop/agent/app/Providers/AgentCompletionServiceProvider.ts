// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import { AgentCompletionInboxService } from '../Services/AgentCompletionInboxService';
import { HeartbeatCompletionInbox } from '../Services/HeartbeatCompletionInbox';
import { AgentCompletionRecoveryService } from '../Services/AgentCompletionRecoveryService';
import { CompletionKey } from '../Services/CompletionKey';
import { CompletionFormatter } from '../Services/CompletionFormatter';
import { CompletionIdleDispatcher } from '../Services/CompletionIdleDispatcher';
import { PendingCompletionRegistrySource } from '../Services/PendingCompletionRegistrySource';
import { PostgresAgentInboxRepository } from '../Repositories/PostgresAgentInboxRepository';
import { DesktopPostgresConnection } from '../Database/DesktopPostgresConnection';
import { postgresClient } from '../../database/PostgresClient';

export const COMPLETION_RESULT_LIMIT = 8_000;

export class AgentCompletionServiceProvider {
  readonly inbox: AgentCompletionInboxService;
  readonly recovery: AgentCompletionRecoveryService;
  readonly heartbeatInbox: HeartbeatCompletionInbox;
  private readonly heartbeatMessages: PostgresAgentInboxRepository;

  constructor() {
    const dispatcher = new CompletionIdleDispatcher();
    this.inbox = new AgentCompletionInboxService(
      dispatcher,
      new CompletionFormatter(COMPLETION_RESULT_LIMIT),
    );
    this.heartbeatMessages = new PostgresAgentInboxRepository(new DesktopPostgresConnection(postgresClient));
    this.heartbeatInbox = new HeartbeatCompletionInbox(this.inbox, {
      acknowledge: async entry => {
        const { agentJobProvider } = await import('./AgentJobServiceProvider');
        if (CompletionKey.isTaskCompletion(entry)) {
          await agentJobProvider.service.markTaskCompletionFirstDelivered(entry.jobId, entry.taskIndex, Date.now());
        }
        await agentJobProvider.completionAcknowledgements.acknowledge(entry);
      },
    }, this.heartbeatMessages);
    this.recovery = new AgentCompletionRecoveryService(new PendingCompletionRegistrySource(), this.inbox);
  }

  registerIdleDispatcher(dispatcher: Parameters<AgentCompletionInboxService['registerIdleDispatcher']>[0]): void {
    this.inbox.registerIdleDispatcher(dispatcher);
    this.recovery.start();
  }

  recover(): Promise<void> {
    this.recovery.start();
    return this.recovery.recover();
  }

  dispose(): void {
    this.recovery.dispose();
    this.inbox.dispose();
  }
}

export const agentCompletionProvider = new AgentCompletionServiceProvider();
