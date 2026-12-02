// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import type { DecisionRecord, DecisionResponse } from '@pkg/shared/decisions';
import type { AgentJobTaskTarget } from '../database/models/AgentJobMessagingModel';
import { PublishApprovalOutcomeDelivery } from '../tools/files/PublishApprovalOutcomeDelivery';
import { PublishApprovalRouter } from '../tools/files/PublishApprovalRouter';
import { DecisionFollowUpSender } from './DecisionFollowUpSender';
import { DecisionAnswererLabel } from './DecisionAnswererLabel';

export interface LateAnswerConversationRepository {
  find(conversationId: string): Promise<{ id: string } | null>;
}

export interface LateAnswerMessageSender {
  send(channel: string, message: { type: string; data: Record<string, unknown> }): Promise<boolean>;
}

export interface LateAnswerJobMessageSender {
  send(jobId: string, taskIndex: number, message: string): Promise<boolean>;
}

interface LateAnswerDecisionRepository {
  queueLateAnswer(record: DecisionRecord, answers: { question: string; selected: string[] }[], body: string): Promise<DecisionRecord | undefined>;
  findById(id: string): Promise<DecisionRecord | undefined>;
  taskForThread?(threadId: string): Promise<AgentJobTaskTarget | null>;
  recordQuestionAnswer?(record: DecisionRecord, answers: { question: string; selected: string[] }[], delivery?: 'queued' | 'processing'): Promise<DecisionRecord | undefined>;
  markQuestionAnswerUnavailable?(id: string): Promise<void>;
  markQuestionAnswerDelivered(id: string): Promise<boolean>;
}

export interface LateAnswerReceipt {
  settled: boolean;
  conversationId: string;
  late: true;
  closed?: boolean;
  reason?: string;
}

/** The existing settlement CAS admits one delivery to the original asker. */
export class LateDecisionAnswerHandler {
  private readonly followUp: PublishApprovalOutcomeDelivery;
  private readonly answererLabels = new DecisionAnswererLabel();
  private readonly directFollowUp: DecisionFollowUpSender;

  constructor(
    private readonly decisions: LateAnswerDecisionRepository,
    private readonly conversations: LateAnswerConversationRepository,
    private readonly sender: LateAnswerMessageSender,
    jobMessages?: LateAnswerJobMessageSender,
  ) {
    this.directFollowUp = new DecisionFollowUpSender(sender);
    this.followUp = new PublishApprovalOutcomeDelivery(
      new PublishApprovalRouter({ taskForThread: async threadId => (await decisions.taskForThread?.(threadId)) ?? null }),
      jobMessages, new DecisionFollowUpSender(sender),
    );
  }

  async handle(record: DecisionRecord, response: DecisionResponse): Promise<LateAnswerReceipt> {
    if (response.action !== 'answered' || response.conversationId !== record.conversationId) throw new Error('Answer is not for this conversation');
    if (record.answerDelivery === 'interrupted') {
      return { settled: false, conversationId: record.conversationId, late: true, reason: 'The answer is already saved. Check the original chat before sending a new message.' };
    }
    const answers = this.validateAnswers(record, response.answers);
    if (!answers) throw new Error('Answer could not be recorded.');
    const actor = record.answeredBy ?? { kind: 'human' as const };
    // A workflow already paused on its own decision resumes through WorkflowDecisionResumer.
    // Keep its existing mailbox claim instead of adding a second independent chat turn.
    const workflowExecutionId = record.payload?.workflowExecutionId;
    const workflowResume = Boolean(record.payload?.workflowHumanInput && typeof workflowExecutionId === 'string' && workflowExecutionId);
    const answerText = answers.map(answer => `${ answer.question }: ${ answer.selected.join(', ') }`).join('; ');
    const envelope = `[Decision answered by ${ this.answererLabels.label(actor) ?? 'agent' }]\n${ record.title }\n${ answerText }`;
    // Active non-workflow human question cards settle through the durable CAS, then go straight to the
    // original chat. In particular, a delegated asker is not redirected to its job mailbox.
    if (actor.kind === 'human' && !record.payload?.workflowHumanInput && ['pending', 'deferred'].includes(record.status)) {
      return this.handleHumanChatAnswer(record, answers);
    }
    const asker = await this.decisions.taskForThread?.(record.conversationId);
    const jobId = record.payload?.askerJobId ?? asker?.jobId;
    const taskIndex = Number(record.payload?.askerTaskIndex ?? asker?.taskIndex);
    const delegated = jobId && Number.isInteger(taskIndex) && taskIndex >= 0 ? { jobId: String(jobId), taskIndex } : undefined;
    if (delegated) return this.handleJobAnswer(record, answers, actor.kind === 'human' && !workflowResume ? undefined : envelope, delegated.jobId, taskIndex, asker);
    const conversation = await this.conversations.find(record.conversationId);
    if (!conversation) {
      return { settled: true, conversationId: record.conversationId, late: true, closed: true, reason: 'The original chat is no longer available. Your request is still here; dismiss it when you no longer need it.' };
    }
    if (actor.kind === 'human' && !workflowResume) return this.handleHumanChatAnswer(record, answers);
    const body = actor.kind === 'human' ? `My answers to your earlier question "${ record.title }": ${ answerText }` : envelope;
    const queued = await this.decisions.queueLateAnswer(record, answers, body);
    if (!queued) {
      const existing = await this.decisions.findById(record.id);
      if (existing && ['queued', 'processing', 'delivered', 'unavailable'].includes(existing.answerDelivery ?? '') && this.isSameAnswer(existing, actor, answers)) return { settled: true, conversationId: record.conversationId, late: true, reason: existing.answerDelivery === 'unavailable' ? 'The answer is recorded, but its original asker is no longer available.' : 'Answer queued in the original chat.' };
      return { settled: false, conversationId: record.conversationId, late: true, reason: 'This request changed. Reopen it in this chat or in Decide before answering.' };
    }
    // Wake is best effort: the existing durable inbox also replays after restart.
    await this.sender.send(record.channel, { type: 'decision_answer_queued', data: { decisionId: record.id } }).catch(() => false);
    return { settled: true, conversationId: record.conversationId, late: true, reason: 'Answer queued in the original chat.' };
  }

  private async handleHumanChatAnswer(record: DecisionRecord, answers: NonNullable<DecisionRecord['answers']>): Promise<LateAnswerReceipt> {
    if (!this.decisions.recordQuestionAnswer) throw new Error('Decision repository cannot record chat answers.');
    const direct = ['pending', 'deferred'].includes(record.status) && !record.payload?.workflowHumanInput;
    const saved = await this.decisions.recordQuestionAnswer(record, answers, direct ? 'processing' : 'queued');
    const receipt = { settled: true, conversationId: record.conversationId, late: true as const };
    if (!saved) {
      const existing = await this.decisions.findById(record.id);
      if (existing?.attention === 'answered' && ['queued', 'processing', 'delivered', 'unavailable'].includes(existing.answerDelivery ?? '') &&
        this.isSameAnswer(existing, { kind: 'human' }, answers)) return receipt;
      return { ...receipt, settled: false, reason: 'This request changed. Reopen it in this chat or in Decide before answering.' };
    }
    const sent = direct
      ? await this.directFollowUp.sendUserMessage(record.channel, record.conversationId, this.humanMessage(saved, answers)).catch(() => false)
      : await this.followUp.deliver({ ...record, requestedBy: undefined }, this.humanMessage(saved, answers)).catch(() => false);
    if (!sent) {
      await this.decisions.markQuestionAnswerUnavailable?.(record.id);
      return { ...receipt, reason: 'The answer is recorded, but the original chat could not be reached.' };
    }
    await this.decisions.markQuestionAnswerDelivered(record.id);
    return receipt;
  }

  /** Deliver a human answer after another entry point already won the settlement CAS. */
  async deliverHumanAnswer(record: DecisionRecord): Promise<boolean> {
    const answers = record.answers ?? [];
    const sent = await this.directFollowUp.sendUserMessage(record.channel, record.conversationId, this.humanMessage(record, answers)).catch(() => false);
    if (record.answerDelivery === 'processing') {
      if (sent) await this.decisions.markQuestionAnswerDelivered(record.id);
      else await this.decisions.markQuestionAnswerUnavailable?.(record.id);
    }
    return sent;
  }

  private humanMessage(record: DecisionRecord, answers: NonNullable<DecisionRecord['answers']>): string {
    const who = this.answererLabels.label(record.answeredBy ?? { kind: 'human' });
    const when = new Date(record.settledAt ?? Date.now()).toISOString();
    const questions = (record.questions ?? []).map((question, index) => {
      const options = (question.options ?? []).map((option, i) =>
        `${ i + 1 }. ${ option.label }${ option.description ? ` — ${ option.description }` : '' }`);
      return [question.question, options.length ? `Options:\n${ options.join('\n') }` : 'Options: none',
        `Answer: ${ answers[index].selected.join(', ') }`].join('\n');
    });
    return [`[Human decision] ${ who } answered (decision ${ record.id }) at ${ when }.`, ...questions].join('\n\n');
  }

  private async handleJobAnswer(record: DecisionRecord, answers: { question: string; selected: string[] }[], body: string | undefined,
    jobId: string, taskIndex: number, asker: AgentJobTaskTarget | null | undefined): Promise<LateAnswerReceipt> {
    if (!this.decisions.recordQuestionAnswer) throw new Error('Decision repository cannot record delegated answers.');
    const saved = await this.decisions.recordQuestionAnswer(record, answers);
    if (!saved) {
      const existing = await this.decisions.findById(record.id);
      const actor = record.answeredBy ?? { kind: 'human' as const };
      if (existing && ['queued', 'processing', 'delivered', 'unavailable'].includes(existing.answerDelivery ?? '') && this.isSameAnswer(existing, actor, answers)) {
        return { settled: true, conversationId: record.conversationId, late: true, reason: existing.answerDelivery === 'unavailable' ? 'The answer is recorded, but its original asker is no longer available.' : 'Answer is already queued in the delegated task mailbox.' };
      }
      return { settled: false, conversationId: record.conversationId, late: true, reason: 'This request changed. Reopen it in this chat or in Decide before answering.' };
    }
    if (asker && (asker.jobId !== jobId || asker.taskIndex !== taskIndex || !['running', 'parked'].includes(asker.jobStatus) || !['running', 'parked'].includes(asker.taskStatus))) {
      await this.decisions.markQuestionAnswerUnavailable?.(record.id);
      return { settled: true, conversationId: record.conversationId, late: true, reason: 'The answer is recorded, but the asker has finished or stopped; its task cannot be woken.' };
    }
    if (!await this.followUp.deliver({ ...record, requestedBy: { ...record.requestedBy, jobId, taskIndex } },
      body ?? this.humanMessage(saved, answers)).catch(() => false)) {
      await this.decisions.markQuestionAnswerUnavailable?.(record.id);
      return { settled: true, conversationId: record.conversationId, late: true, reason: 'The answer is recorded, but the delegated task is no longer available to receive it.' };
    }
    await this.decisions.markQuestionAnswerDelivered(record.id);
    return { settled: true, conversationId: record.conversationId, late: true, reason: 'Answer queued in the delegated task mailbox.' };
  }

  private validateAnswers(record: DecisionRecord, answers: DecisionResponse['answers']): { question: string; selected: string[] }[] | null {
    const questions = record.questions ?? [];
    if (!Array.isArray(answers) || answers.length !== questions.length) return null;
    const normalized = answers.map((answer, index) => {
      const selected = answer?.selected;
      const question = questions[index];
      if (!Array.isArray(selected) || !selected.length || (!question.multiSelect && selected.length !== 1) ||
        selected.some(value => typeof value !== 'string' || !value.trim() || value.length > 10000)) return null;
      return { question: question.question, selected: selected.map(value => value.trim()) };
    });
    return normalized.every(Boolean) ? normalized as { question: string; selected: string[] }[] : null;
  }

  private isSameAnswer(record: DecisionRecord, actor: NonNullable<DecisionRecord['answeredBy']>, answers: { question: string; selected: string[] }[]): boolean {
    const savedActor = record.answeredBy;
    if (!savedActor || savedActor.kind !== actor.kind) return false;
    if (actor.kind === 'agent' && (savedActor.kind !== 'agent' || savedActor.threadId !== actor.threadId || savedActor.agentId !== actor.agentId)) return false;
    return JSON.stringify(record.answers ?? []) === JSON.stringify(answers);
  }
}
