// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { isDeepStrictEqual } from 'node:util';

import type { DecisionAnswerItem, DecisionRecord, DecisionResponse } from '@pkg/shared/decisions';
import type { AgentJobTaskTarget } from '../database/models/AgentJobMessagingModel';
import { DecisionAnswerNormalizer } from './DecisionAnswerNormalizer';
import { LateDecisionAnswerEnvelope } from './LateDecisionAnswerEnvelope';

export interface LateAnswerMessageSender {
  send(channel: string, message: { type: string; data: Record<string, unknown> }): Promise<boolean>;
}

export interface LateAnswerJobMessageSender {
  send(jobId: string, taskIndex: number, message: string): Promise<boolean>;
}

interface LateAnswerDecisionRepository {
  queueLateAnswer(record: DecisionRecord, answers: DecisionAnswerItem[], body: string): Promise<DecisionRecord | undefined>;
  findById(id: string): Promise<DecisionRecord | undefined>;
  taskForThread?(threadId: string): Promise<AgentJobTaskTarget | null>;
  taskForCustody?(custody: NonNullable<DecisionRecord['askerCustody']>): Promise<AgentJobTaskTarget | null>;
  recordJobAnswer?(record: DecisionRecord, answers: DecisionAnswerItem[], unavailable?: boolean): Promise<DecisionRecord | undefined>;
  markJobAnswerUnavailable?(id: string): Promise<void>;
  markJobAnswerDelivered(id: string): Promise<boolean>;
}

export interface LateAnswerReceipt {
  settled: boolean;
  conversationId: string;
  late: true;
  closed?: boolean;
  reason?: string;
}

/** Queue one decision-keyed human answer in the existing durable mailbox.
 * The original running turn is preserved; its normal inbox drain handles the answer.
 * A committed queue receipt survives a process interruption before the wake signal.
 */
export class LateDecisionAnswerHandler {
  private readonly normalizer = new DecisionAnswerNormalizer();
  private readonly envelopes = new LateDecisionAnswerEnvelope();

  constructor(
    private readonly decisions: LateAnswerDecisionRepository,
    private readonly sender: LateAnswerMessageSender,
    private readonly jobMessages: LateAnswerJobMessageSender = new SullaLateAnswerJobMessageSender(),
    private readonly clock: () => number = Date.now,
  ) {}

  async handle(record: DecisionRecord, response: DecisionResponse): Promise<LateAnswerReceipt> {
    if (response.action !== 'answered' || response.id !== record.id || response.conversationId !== record.conversationId) throw new Error('Answer is not for this conversation');
    const answers = this.normalizer.normalize(record, response.answers);
    // Normal settlement paths supply the verified actor. A legacy settled record
    // without an actor or time is not a new human answer.
    const actor = record.answeredBy ?? { kind: 'human' as const };
    const firstAfterInterruption = record.answerDelivery === 'interrupted' && !record.answers?.length;
    const settlement = firstAfterInterruption || (record.settledAt === undefined && record.status !== 'answered' && record.answerDelivery !== 'interrupted')
      ? { ...record, settledAt: this.clock() }
      : record;
    if (record.questionOrigin !== 'ordinary') {
      const custody = record.askerCustody;
      if (custody || record.questionOrigin === 'delegated' || record.requestedBy?.jobId ||
          record.payload?.askerJobId || record.payload?.askerTaskIndex != null ||
          record.relatedConversationIds?.some(id => id !== record.conversationId) ||
          await this.decisions.taskForThread?.(record.conversationId)) {
        // A legacy thread match (even a unique current task) does not prove which generation asked.
        const asker = custody?.threadId === record.conversationId ? await this.decisions.taskForCustody?.(custody) : null;
        return this.handleJobAnswer(settlement, answers, asker);
      }
    }
    const queued = await this.decisions.queueLateAnswer(settlement, answers, this.envelopes.format(settlement, answers));
    if (!queued) {
      const existing = await this.decisions.findById(record.id);
      if (existing?.conversationId === record.conversationId && existing.channel === record.channel &&
          ['queued', 'processing', 'delivered', 'unavailable'].includes(existing.answerDelivery ?? '') && this.isSameAnswer(existing, actor, answers)) {
        return this.chatReceipt(existing);
      }
      return { settled: false, conversationId: record.conversationId, late: true, reason: 'This request changed. Reopen it in this chat or in Decide before answering.' };
    }
    // Wake only on a new committed queue receipt; restart replay covers a lost signal.
    if (queued.answerDelivery === 'queued') {
      await this.sender.send(queued.channel, { type: 'decision_answer_queued', data: { decisionId: queued.id } }).catch(() => false);
    }
    return this.chatReceipt(queued);
  }

  private chatReceipt(record: DecisionRecord): LateAnswerReceipt {
    const receipt = { settled: true, conversationId: record.conversationId, late: true as const };
    if (record.answerDelivery === 'unavailable') {
      return { ...receipt, closed: true, reason: 'Your answer was recorded, but the original chat is no longer available to receive it.' };
    }
    return { ...receipt, reason: record.answerDelivery === 'delivered' ? 'Answer already delivered.' : 'Answer queued in the original chat.' };
  }

  private async handleJobAnswer(record: DecisionRecord, answers: DecisionAnswerItem[],
    asker: AgentJobTaskTarget | null | undefined): Promise<LateAnswerReceipt> {
    if (!this.decisions.recordJobAnswer) throw new Error('Decision repository cannot record delegated answers.');
    const available = asker && ['running', 'parked'].includes(asker.jobStatus) && ['running', 'parked'].includes(asker.taskStatus);
    const saved = available ? await this.decisions.recordJobAnswer(record, answers) : await this.decisions.recordJobAnswer(record, answers, true);
    if (!saved) {
      const existing = await this.decisions.findById(record.id);
      const actor = record.answeredBy ?? { kind: 'human' as const };
      if (existing && ['queued', 'processing', 'delivered', 'unavailable'].includes(existing.answerDelivery ?? '') && this.isSameAnswer(existing, actor, answers)) {
        return { settled: true, conversationId: record.conversationId, late: true, reason: existing.answerDelivery === 'unavailable' ? 'The answer is recorded, but its original asker is no longer available.' : 'Answer is already queued in the delegated task mailbox.' };
      }
      return { settled: false, conversationId: record.conversationId, late: true, reason: 'This request changed. Reopen it in this chat or in Decide before answering.' };
    }
    if (!available || !asker) {
      return { settled: true, conversationId: record.conversationId, late: true, closed: true, reason: 'The answer is recorded, but its original asker is no longer available.' };
    }
    if (!await this.jobMessages.send(asker.jobId, asker.taskIndex, this.envelopes.format(record, answers))) {
      await this.decisions.markJobAnswerUnavailable?.(record.id);
      return { settled: true, conversationId: record.conversationId, late: true, reason: 'The answer is recorded, but the delegated task is no longer available to receive it.' };
    }
    await this.decisions.markJobAnswerDelivered(record.id);
    return { settled: true, conversationId: record.conversationId, late: true, reason: 'Answer queued in the delegated task mailbox.' };
  }

  private isSameAnswer(record: DecisionRecord, actor: NonNullable<DecisionRecord['answeredBy']>, answers: DecisionAnswerItem[]): boolean {
    const savedActor = record.answeredBy;
    if (!savedActor || savedActor.kind !== actor.kind) return false;
    if (actor.kind === 'agent' && (savedActor.kind !== 'agent' || savedActor.threadId !== actor.threadId || savedActor.agentId !== actor.agentId)) return false;
    return isDeepStrictEqual(record.answers ?? [], answers);
  }
}

class SullaLateAnswerJobMessageSender implements LateAnswerJobMessageSender {
  async send(jobId: string, taskIndex: number, message: string): Promise<boolean> {
    const { sendJobMessage } = await import('../tools/agents/send_job_message');
    return (await sendJobMessage({ jobId, taskIndex, message })).successBoolean;
  }
}
