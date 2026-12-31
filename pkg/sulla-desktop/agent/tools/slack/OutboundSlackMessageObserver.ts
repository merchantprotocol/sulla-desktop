// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Praxeic Inc.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.
import type { ToolExecutionContext } from '../executionContext';
import { ConversationBindingRecorder } from '../../channels/ConversationBindingRecorder';
import type { ConversationBindingRepository } from '../../channels/types';
import { PostgresConversationBindingRepository } from '../../app/Repositories/PostgresConversationBindingRepository';
import { ConversationServerA2aThreadLedgerRepository } from '../../services/ConversationServerA2aCursorRepository';
import { LocalA2aAgentIdentity } from '../../services/LocalA2aAgentIdentity';

export interface OutboundSlackMessage { account: string; teamId: string; channel: string; ts: string; threadTs: string | null; executionContext?: ToolExecutionContext; }
export interface SlackOutboundMessageObserverContract { onSent(message: OutboundSlackMessage): Promise<void> | void; }
export class OutboundSlackMessageObserver implements SlackOutboundMessageObserverContract {
  private readonly recorder: ConversationBindingRecorder;
  constructor(
    repository: ConversationBindingRepository = new PostgresConversationBindingRepository(),
    private readonly a2aThreads: Pick<ConversationServerA2aThreadLedgerRepository, 'getLocalThreadId'> = new ConversationServerA2aThreadLedgerRepository(),
    private readonly identity: LocalA2aAgentIdentity = new LocalA2aAgentIdentity(),
  ) { this.recorder = new ConversationBindingRecorder(repository); }
  async onSent(message: OutboundSlackMessage): Promise<void> {
    const claims = message.executionContext;
    if (claims?.thread_id && claims.agent_id) {
      const threadRootId = message.threadTs || message.ts;
      const localAgentId = this.identity.registrableId(claims.agent_id);
      const a2aThreadId = await this.a2aThreads.getLocalThreadId(`slack:${message.teamId}`, message.channel, threadRootId, localAgentId);
      if (a2aThreadId === claims.thread_id) return;
    }
    const target = claims?.thread_id
      ? { kind: 'chat' as const, threadId: claims.thread_id }
      : claims?.job_id && claims.agent_id
        ? { kind: 'job' as const, jobId: claims.job_id, ...(typeof claims.task_index === 'number' ? { taskIndex: claims.task_index } : {}) }
        : null;
    if (!target) return;
    await this.recorder.recordOutbound({ channel: 'slack', workspaceId: message.teamId, conversationId: message.channel,
      threadKey: message.threadTs || message.ts, target, agentId: claims?.agent_id });
  }
}
export class NoopOutboundSlackMessageObserver implements SlackOutboundMessageObserverContract { onSent(_message: OutboundSlackMessage): void {} }
