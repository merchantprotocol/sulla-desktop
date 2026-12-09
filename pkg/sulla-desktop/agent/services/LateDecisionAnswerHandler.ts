// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import type { DecisionRecord, DecisionResponse } from '@pkg/shared/decisions';
import type { AgentJobTaskTarget } from '../database/models/AgentJobMessagingModel';
import type { DecisionAnswerOrigin } from '../repositories/DecisionAnswerOriginPolicy';
import { AgentJobTaskStatusPolicy } from './AgentJobTaskStatusPolicy';
import { DecisionAnswererLabel } from './DecisionAnswererLabel';
import { DecisionAnswerDelivery } from './DecisionAnswerDelivery';

export interface LateAnswerConversationRepository {
  find(record: DecisionRecord, options?: { actorKind?: 'human' | 'agent'; allowHiddenPlaceholder?: boolean }): Promise<DecisionAnswerOrigin | null>;
}

export interface LateAnswerMessageSender {
  send(channel: string, message: { type: string; id?: string; data: Record<string, unknown> }): Promise<boolean>;
}

export interface LateAnswerJobMessageSender {
  send(jobId: string, taskIndex: number, message: string): Promise<boolean>;
}

interface LateAnswerDecisionRepository {
  queueLateAnswer(record: DecisionRecord, answers: { question: string; selected: string[] }[], body: string,
    options?: { retainOnly?: boolean; originHeaderId?: string; originAgentId?: string | null; note?: string }): Promise<DecisionRecord | undefined>;
  findById(id: string): Promise<DecisionRecord | undefined>;
  taskForThread?(threadId: string, expected?: { jobId: string; taskIndex: number }): Promise<AgentJobTaskTarget | null>;
  markQuestionAnswerUnavailable?(id: string, attempt?: string, conversationId?: string): Promise<boolean | void>;
  markQuestionAnswerDelivered?(id: string): Promise<boolean>;
  recordJobAnswer?(record: DecisionRecord, answers: { question: string; selected: string[] }[]): Promise<DecisionRecord | undefined>;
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

/** Persist an answer once, then deliver it as ordinary input to the original chat. */
export class LateDecisionAnswerHandler {
  private readonly answererLabels = new DecisionAnswererLabel();
  private readonly taskStatusPolicy = new AgentJobTaskStatusPolicy();

  constructor(
    private readonly decisions: LateAnswerDecisionRepository,
    private readonly conversations: LateAnswerConversationRepository,
    private readonly sender: LateAnswerMessageSender,
    private readonly jobMessages: LateAnswerJobMessageSender = new SullaLateAnswerJobMessageSender(),
  ) {}

  async handle(record: DecisionRecord, response: DecisionResponse): Promise<LateAnswerReceipt> {
    if (record.kind !== 'question' || response.action !== 'answered' || response.id !== record.id || response.conversationId !== record.conversationId) {
      throw new Error('Answer is not for this question');
    }
    const answers = this.validateAnswers(record, response.answers);
    if (!answers) throw new Error('Answer could not be recorded.');
    const actor = record.answeredBy ?? { kind: 'human' as const };
    const answerText = answers.map(answer => `${ answer.question }: ${ answer.selected.join(', ') }`).join('; ');
    const envelope = `[Decision answered by ${ this.answererLabels.label(actor) ?? 'agent' }]\n${ record.title }\n${ answerText }`;
    const askerJobId = record.payload?.askerJobId;
    const askerTaskIndex = Number(record.payload?.askerTaskIndex);
    const expectedAsker = typeof askerJobId === 'string' && askerJobId.trim() && Number.isSafeInteger(askerTaskIndex) && askerTaskIndex >= 0
      ? { jobId: askerJobId, taskIndex: askerTaskIndex } : undefined;
    const asker = await this.decisions.taskForThread?.(record.conversationId, expectedAsker);
    const jobId = record.payload?.askerJobId ?? asker?.jobId;
    const taskIndex = Number(record.payload?.askerTaskIndex ?? asker?.taskIndex);
    const taskCannotReceive = !asker || asker.jobId !== jobId
      || (Number.isInteger(taskIndex) && asker.taskIndex !== taskIndex)
      || !this.taskStatusPolicy.admitsOrdinaryHumanInput(asker.jobStatus, asker.taskStatus);
    const retainOnly = actor.kind === 'human' && Boolean(jobId) && taskCannotReceive;
    const origin = await this.conversations.find(record, {
      actorKind: actor.kind,
      allowHiddenPlaceholder: this.mayRetainHiddenPlaceholder(record, actor, retainOnly),
    });
    if (!origin) {
      return { settled: false, conversationId: record.conversationId, late: true, reason: 'The original chat is no longer available. The question was not closed.' };
    }
    // A delegated graph is a task mailbox, not a finished chat. Terminal graph tasks retain
    // the answer without sending a wake; ordinary chat follow-up behavior remains unchanged.
    const graphTaskCannotWake = origin.type === 'graph' && (!asker || asker.jobId !== jobId || asker.taskIndex !== taskIndex
      || !['running', 'parked'].includes(asker.jobStatus) || !['running', 'parked'].includes(asker.taskStatus));
    const retainGraphAnswer = actor.kind === 'human' && Boolean(jobId) && graphTaskCannotWake;
    if (actor.kind === 'human') return this.handleHumanChatAnswer(record, answers, retainOnly || retainGraphAnswer, origin, response.note);
    if (jobId && Number.isInteger(taskIndex) && taskIndex >= 0) return this.handleJobAnswer(record, answers, envelope, jobId, taskIndex, asker);
    const body = envelope;
    const queued = await this.decisions.queueLateAnswer(record, answers, body, { originHeaderId: origin.id, originAgentId: origin.agentId });
    if (!queued) {
      const existing = await this.decisions.findById(record.id);
      if (existing && ['queued', 'processing', 'delivered', 'unavailable'].includes(existing.answerDelivery ?? '') && this.isSameAnswer(existing, actor, answers)) return { settled: true, conversationId: record.conversationId, late: true, reason: existing.answerDelivery === 'unavailable' ? 'The answer is recorded, but its original asker is no longer available.' : 'Answer queued in the original chat.' };
      return { settled: false, conversationId: record.conversationId, late: true, reason: 'This request changed. Reopen it in this chat or in Decide before answering.' };
    }
    // Wake is best effort: the existing durable inbox also replays after restart.
    await this.sender.send(record.channel, { type: 'decision_answer_queued', data: { decisionId: record.id } }).catch(() => false);
    return { settled: true, conversationId: record.conversationId, late: true, reason: 'Answer queued in the original chat.' };
  }

  private async handleHumanChatAnswer(record: DecisionRecord, answers: NonNullable<DecisionRecord['answers']>, retainOnly: boolean,
    origin: DecisionAnswerOrigin, note?: string): Promise<LateAnswerReceipt> {
    const message = this.humanMessage(record, answers);
    const saved = await this.decisions.queueLateAnswer(record, answers, message, {
      retainOnly, originHeaderId: origin.id, originAgentId: origin.agentId, ...(note ? { note } : {}),
    });
    const receipt = { settled: true, conversationId: record.conversationId, late: true as const };
    if (!saved) {
      const existing = await this.decisions.findById(record.id);
      if (existing && ['queued', 'processing', 'delivered', 'unavailable'].includes(existing.answerDelivery ?? '') && this.isSameAnswer(existing, { kind: 'human' }, answers)) {
        if (retainOnly && existing.answerDelivery === 'queued') {
          await this.decisions.markQuestionAnswerUnavailable?.(record.id, existing.answerAttempt, record.conversationId);
        }
        return retainOnly
          ? { ...receipt, reason: 'The answer is retained in the original chat; its delegated asker cannot be restarted.' }
          : receipt;
      }
      return { ...receipt, settled: false, reason: 'This request changed. Reopen it in this chat or in Decide before answering.' };
    }
    if (retainOnly) return { ...receipt, reason: 'The answer is retained in the original chat; its delegated asker cannot be restarted.' };
    if (!await this.wakeAnswer(record)) return { ...receipt, reason: 'The answer is recorded and queued for the original chat.' };
    return receipt;
  }

  private async wakeAnswer(record: DecisionRecord): Promise<boolean> {
    return this.sender.send(record.channel, {
      type: 'decision_answer_queued', id: DecisionAnswerDelivery.messageId(record.id), data: { decisionId: record.id },
    }).catch(() => false);
  }

  private mayRetainHiddenPlaceholder(record: DecisionRecord, actor: NonNullable<DecisionRecord['answeredBy']>, retainOnly: boolean): boolean {
    if (!retainOnly || actor.kind !== 'human') return false;
    const askerJobId = record.payload?.askerJobId;
    const taskIndex = record.payload?.askerTaskIndex;
    if (typeof askerJobId !== 'string' || !askerJobId.trim()) return false;
    if (typeof taskIndex !== 'string' && typeof taskIndex !== 'number') return false;
    const askerTaskIndex = Number(taskIndex);
    if (!Number.isSafeInteger(askerTaskIndex) || askerTaskIndex < 0) return false;
    const requestedBy = record.requestedBy;
    if (requestedBy?.jobId && requestedBy.jobId !== askerJobId) return false;
    if (requestedBy?.taskIndex !== undefined && requestedBy.taskIndex !== askerTaskIndex) return false;
    return true;
  }

  private humanMessage(record: DecisionRecord, answers: NonNullable<DecisionRecord['answers']>): string {
    const who = this.answererLabels.label(record.answeredBy ?? { kind: 'human' }) ?? 'your human';
    const questions = (record.questions ?? []).map((question, index) => {
      const options = (question.options ?? []).map((option, i) =>
        `${ i + 1 }. ${ option.label }${ option.description ? ` — ${ option.description }` : '' }`);
      const optionText = question.freeText ? 'Options: Free text' : options.length ? `Options:\n${ options.join('\n') }` : 'Options: none';
      return [question.question, optionText, `Answer: ${ answers[index].selected.join(', ') }`].join('\n');
    });
    return [`[Decision answered by ${ who }]`, record.title, ...questions].join('\n\n');
  }

  private async handleJobAnswer(record: DecisionRecord, answers: { question: string; selected: string[] }[], body: string,
    jobId: string, taskIndex: number, asker: AgentJobTaskTarget | null | undefined): Promise<LateAnswerReceipt> {
    if (!this.decisions.recordJobAnswer) throw new Error('Decision repository cannot record delegated answers.');
    const saved = await this.decisions.recordJobAnswer(record, answers);
    if (!saved) {
      const existing = await this.decisions.findById(record.id);
      const actor = record.answeredBy ?? { kind: 'human' as const };
      if (existing && ['queued', 'processing', 'delivered', 'unavailable'].includes(existing.answerDelivery ?? '') && this.isSameAnswer(existing, actor, answers)) {
        return { settled: true, conversationId: record.conversationId, late: true, reason: existing.answerDelivery === 'unavailable' ? 'The answer is recorded, but its original asker is no longer available.' : 'Answer is already queued in the delegated task mailbox.' };
      }
      return { settled: false, conversationId: record.conversationId, late: true, reason: 'This request changed. Reopen it in this chat or in Decide before answering.' };
    }
    if (asker && (asker.jobId !== jobId || asker.taskIndex !== taskIndex || !['running', 'parked'].includes(asker.jobStatus) || !['running', 'parked'].includes(asker.taskStatus))) {
      await this.decisions.markJobAnswerUnavailable?.(record.id);
      return { settled: true, conversationId: record.conversationId, late: true, reason: 'The answer is recorded, but the asker has finished or stopped; its task cannot be woken.' };
    }
    if (!await this.jobMessages.send(jobId, taskIndex, body)) {
      await this.decisions.markJobAnswerUnavailable?.(record.id);
      return { settled: true, conversationId: record.conversationId, late: true, reason: 'The answer is recorded, but the delegated task is no longer available to receive it.' };
    }
    await this.decisions.markJobAnswerDelivered(record.id);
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

class SullaLateAnswerJobMessageSender implements LateAnswerJobMessageSender {
  async send(jobId: string, taskIndex: number, message: string): Promise<boolean> {
    const { sendJobMessage } = await import('../tools/agents/send_job_message');
    return (await sendJobMessage({ jobId, taskIndex, message })).successBoolean;
  }
}
