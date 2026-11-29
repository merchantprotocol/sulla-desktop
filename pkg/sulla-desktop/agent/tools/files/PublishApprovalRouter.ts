// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import type { AgentJobTaskTarget } from '../../database/models/AgentJobMessagingModel';
import type { DecisionRecord } from '@pkg/shared/decisions';

export interface PublishApprovalTaskReader {
  taskForThread(threadId: string): Promise<AgentJobTaskTarget | null>;
}

export type PublishApprovalRequester = NonNullable<DecisionRecord['requestedBy']> & { jobId: string; taskIndex: number };

/** Who hears the outcome: the asking job task through its mailbox, or the asking chat. */
export type PublishApprovalOutcomeTarget =
  | { kind: 'job_task'; jobId: string; taskIndex: number }
  | { kind: 'chat'; channel: string; threadId: string };

type RoutedDecision = Pick<DecisionRecord, 'conversationId' | 'channel' | 'requestedBy'>;

/**
 * Decides who asked for a Files publish approval and who is told the
 * outcome. DecisionService places the approval's chat card. Every
 * answer comes from persisted job ancestry and the decision record, never
 * from tool input or transcript text.
 */
export class PublishApprovalRouter {
  constructor(private readonly tasks: PublishApprovalTaskReader) {}

  /** The delegated task that is asking, or undefined for a chat the human talks to directly. */
  async requester(threadId: string): Promise<PublishApprovalRequester | undefined> {
    const task = await this.tasks.taskForThread(threadId);
    if (!task) return undefined;
    const agentId = task.agentId?.trim();
    return {
      ...(agentId ? { agentId } : {}),
      ...(task.label ? { label: task.label } : {}),
      jobId:     task.jobId,
      taskIndex: task.taskIndex,
    };
  }

  /** A delegated asker is only ever reached through its job mailbox: a finished job has nobody left to tell. */
  async outcomeTarget(record: RoutedDecision): Promise<PublishApprovalOutcomeTarget> {
    const requester = record.requestedBy;
    if (requester?.jobId && Number.isInteger(requester.taskIndex)) {
      return { kind: 'job_task', jobId: requester.jobId, taskIndex: requester.taskIndex! };
    }
    return { kind: 'chat', channel: record.channel, threadId: record.conversationId };
  }
}
