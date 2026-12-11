// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import Logging from '../../utils/logging';
import { CompletionKey } from '../app/Services/CompletionKey';
import type { AgentJobMessagingRepository } from '../app/Repositories/AgentJobMessagingRepository';
import type { PostgresAgentInboxRepository } from '../app/Repositories/PostgresAgentInboxRepository';
import type { AgentJobServiceProvider } from '../app/Providers/AgentJobServiceProvider';
import type { PendingCompletion } from './AgentCompletionInbox';
import type { ParentInputWaitAcknowledger, ParentInputWaitRecord } from './ParentInputWaitRecorder';

export interface ParentInputAcknowledgerLogger {
  log(line: string): void;
}

export interface ParentInputCompletionAcknowledger {
  acknowledge(entry: PendingCompletion): Promise<void>;
}

/** Bridges to the existing durable completion acknowledgment path without eagerly loading the job provider. */
export class AgentJobCompletionAcknowledger implements ParentInputCompletionAcknowledger {
  constructor(private readonly resolveProvider: () => Promise<Pick<AgentJobServiceProvider, 'service' | 'completionAcknowledgements'>>) {}

  async acknowledge(entry: PendingCompletion): Promise<void> {
    const provider = await this.resolveProvider();
    if (CompletionKey.isTaskCompletion(entry)) await provider.service.markTaskCompletionFirstDelivered(entry.jobId, entry.taskIndex, Date.now());
    await provider.completionAcknowledgements.acknowledge(entry);
  }
}

/** Acknowledges a consumed restored wait using only its stable source key. */
export class ParentInputAcknowledger implements ParentInputWaitAcknowledger {
  constructor(
    private readonly agentJobMessages: Pick<AgentJobMessagingRepository, 'markMessagesDelivered'>,
    private readonly agentInbox: Pick<PostgresAgentInboxRepository, 'acknowledgeInputIdsForThread'>,
    private readonly logger: ParentInputAcknowledgerLogger = Logging.perf,
    private readonly completions?: ParentInputCompletionAcknowledger,
  ) {}

  async acknowledge(waits: readonly ParentInputWaitRecord[], metadata?: Record<string, any>): Promise<void> {
    for (const wait of waits) {
      if (wait.kind === 'orchestrator') {
        await this.agentJobMessages.markMessagesDelivered([wait.inputId], wait.threadId);
      } else if (wait.kind === 'agent_inbox') {
        // Keep the durable inbox key (e.g. cloud-a2a:<id>), never the renderer's remote_a2a_* id.
        await this.agentInbox.acknowledgeInputIdsForThread(wait.threadId, [wait.inputId]);
      } else {
        const entries = Array.isArray(metadata?.completionEntries) ? metadata.completionEntries as PendingCompletion[] : [];
        const entry = entries.find(candidate => CompletionKey.of(candidate) === wait.inputId);
        if (entry && this.completions) await this.completions.acknowledge(entry);
        else this.logger.log(`[InputAck] skipped id=${ this.safeId(wait.inputId) } kind=completion reason=completion_metadata_unavailable`);
      }
    }
  }

  private safeId(value: string): string {
    return String(value).replace(/[^a-zA-Z0-9._:-]/g, '_').slice(0, 200) || 'unknown';
  }
}
