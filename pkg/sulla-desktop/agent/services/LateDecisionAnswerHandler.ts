// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Praxeic Inc.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import type { DecisionRecord, DecisionResponse } from '@pkg/shared/decisions';
import { DecisionAskerJobId } from '../../shared/DecisionAskerJobId';
import type { AgentJobTaskTarget } from '../database/models/AgentJobMessagingModel';
import { DecisionAnswererLabel } from './DecisionAnswererLabel';
import { DecisionAnswerDelivery } from './DecisionAnswerDelivery';
import { DecisionAskerEndedExpiry } from './DecisionAskerEndedExpiry';

export interface LateAnswerMessageSender {
  send(channel: string, message: { type: string; id?: string; data: Record<string, unknown> }): Promise<boolean>;
}

export interface LateAnswerJobMessageSender {
  send(jobId: string, taskIndex: number, message: string): Promise<boolean>;
}

interface LateAnswerDecisionRepository {
  queueLateAnswer(record: DecisionRecord, answers: { question: string; selected: string[] }[], body: string): Promise<DecisionRecord | undefined>;
  findById(id: string): Promise<DecisionRecord | undefined>;
  taskForThread?(threadId: string): Promise<AgentJobTaskTarget | null>;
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

  constructor(
    private readonly decisions: LateAnswerDecisionRepository,
    private readonly sender: LateAnswerMessageSender,
    private readonly jobMessages: LateAnswerJobMessageSender = new SullaLateAnswerJobMessageSender(),
    private readonly askerEnded: DecisionAskerEndedExpiry = new DecisionAskerEndedExpiry(),
  ) {}

  async handle(record: DecisionRecord, response: DecisionResponse): Promise<LateAnswerReceipt> {
    if (record.kind !== 'question' || response.action !== 'answered' || response.id !== record.id || response.conversationId !== record.conversationId) {
      throw new Error('Answer is not for this question');
    }
    // The asking task has ended: nothing would read this answer, so record and deliver nothing.
    if (this.askerEnded.applies(record)) return this.askerEndedReceipt(record);
    const answers = this.validateAnswers(record, response.answers);
    if (!answers) throw new Error('Answer could not be recorded.');
    const actor = record.answeredBy ?? { kind: 'human' as const };
    const answerText = answers.map(answer => `${ answer.question }: ${ answer.selected.join(', ') }`).join('; ');
    const envelope = `[Decision answered by ${ this.answererLabels.label(actor) ?? 'agent' }]\n${ record.title }\n${ answerText }`;
    const storedJobId = record.payload?.askerJobId || record.requestedBy?.jobId;
    const topLevelChatAsker = DecisionAskerJobId.isTopLevelChatJobId(storedJobId);
    const asker = topLevelChatAsker ? undefined : await this.decisions.taskForThread?.(record.conversationId);
    const jobId = topLevelChatAsker ? undefined : storedJobId || asker?.jobId;
    const taskIndex = Number(record.payload?.askerTaskIndex ?? record.requestedBy?.taskIndex ?? asker?.taskIndex);
    const hasStoredTaskIndex = (record.payload && 'askerTaskIndex' in record.payload) || record.requestedBy?.taskIndex !== undefined;
    const hasStoredTaskTarget = !topLevelChatAsker && (DecisionAskerJobId.isDelegatedJobId(storedJobId) || hasStoredTaskIndex);
    // The task mailbox is the durable receiver for a delegated asker. Do not
    // make that route conditional on a chat header or hidden placeholder.
    if (asker || hasStoredTaskTarget) {
      return this.handleJobAnswer(record, answers, actor.kind === 'human' ? this.humanMessage(record, answers) : envelope,
        jobId, taskIndex, asker);
    }
    if (actor.kind === 'human') {
      return this.handleHumanChatAnswer(record, answers);
    }
    const body = envelope;
    const queued = await this.decisions.queueLateAnswer(record, answers, body);
    if (!queued) {
      const existing = await this.decisions.findById(record.id);
      if (this.askerEnded.applies(existing)) return this.askerEndedReceipt(record);
      if (existing && ['queued', 'processing', 'delivered', 'unavailable'].includes(existing.answerDelivery ?? '') && this.isSameAnswer(existing, actor, answers)) return { settled: true, conversationId: record.conversationId, late: true, reason: existing.answerDelivery === 'unavailable' ? 'The answer is recorded, but its original asker is no longer available.' : 'Answer queued in the original chat.' };
      return { settled: false, conversationId: record.conversationId, late: true, reason: 'This request changed. Reopen it in this chat or in Decide before answering.' };
    }
    // Wake is best effort: the existing durable inbox also replays after restart.
    await this.wakeAnswer(record);
    return { settled: true, conversationId: record.conversationId, late: true, reason: 'Answer queued in the original chat.' };
  }

  private async handleHumanChatAnswer(record: DecisionRecord, answers: NonNullable<DecisionRecord['answers']>): Promise<LateAnswerReceipt> {
    const message = this.humanMessage(record, answers);
    const saved = await this.decisions.queueLateAnswer(record, answers, message);
    const receipt = { settled: true, conversationId: record.conversationId, late: true as const };
    if (!saved) {
      const existing = await this.decisions.findById(record.id);
      if (this.askerEnded.applies(existing)) return this.askerEndedReceipt(record);
      if (existing && ['queued', 'processing', 'delivered', 'unavailable'].includes(existing.answerDelivery ?? '') && this.isSameAnswer(existing, { kind: 'human' }, answers)) {
        return receipt;
      }
      return { ...receipt, settled: false, reason: 'This request changed. Reopen it in this chat or in Decide before answering.' };
    }
    if (!await this.wakeAnswer(record)) return { ...receipt, reason: 'The answer is recorded and queued for the original chat.' };
    return receipt;
  }

  private askerEndedReceipt(record: DecisionRecord): LateAnswerReceipt {
    return { settled: false, conversationId: record.conversationId, late: true, reason: this.askerEnded.message };
  }

  private async wakeAnswer(record: DecisionRecord): Promise<boolean> {
    return this.sender.send(record.channel, {
      type: 'decision_answer_queued', id: DecisionAnswerDelivery.messageId(record.id), data: { decisionId: record.id },
    }).catch(() => false);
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
    jobId: string | undefined, taskIndex: number, asker: AgentJobTaskTarget | null | undefined): Promise<LateAnswerReceipt> {
    if (!this.decisions.recordJobAnswer) throw new Error('Decision repository cannot record delegated answers.');
    const saved = await this.decisions.recordJobAnswer(record, answers);
    if (!saved) {
      const existing = await this.decisions.findById(record.id);
      if (this.askerEnded.applies(existing)) return this.askerEndedReceipt(record);
      const actor = record.answeredBy ?? { kind: 'human' as const };
      if (existing && ['queued', 'processing', 'delivered', 'unavailable'].includes(existing.answerDelivery ?? '') && this.isSameAnswer(existing, actor, answers)) {
        return { settled: true, conversationId: record.conversationId, late: true, reason: existing.answerDelivery === 'unavailable' ? 'The answer is recorded, but its original asker is no longer available.' : 'Answer is already queued in the delegated task mailbox.' };
      }
      return { settled: false, conversationId: record.conversationId, late: true, reason: 'This request changed. Reopen it in this chat or in Decide before answering.' };
    }
    const exactAsker = asker && asker.threadId === record.conversationId && jobId === asker.jobId &&
      Number.isSafeInteger(taskIndex) && taskIndex >= 0 && asker.taskIndex === taskIndex ? asker : undefined;
    if (!exactAsker) {
      await this.decisions.markJobAnswerUnavailable?.(record.id);
      return { settled: true, conversationId: record.conversationId, late: true,
        reason: 'The answer is recorded, but the exact asker task could not be verified; no other task was messaged.' };
    }
    if (!['running', 'parked'].includes(exactAsker.jobStatus) || !['running', 'parked'].includes(exactAsker.taskStatus)) {
      await this.decisions.markJobAnswerUnavailable?.(record.id);
      return { settled: true, conversationId: record.conversationId, late: true,
        reason: 'The answer is recorded, but the asker has finished or stopped; its task cannot be woken.' };
    }
    if (!await this.jobMessages.send(exactAsker.jobId, exactAsker.taskIndex, body)) {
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
    return (await sendJobMessage({ jobId, taskIndex, message, messageKind: 'decision', waitForWake: false })).successBoolean;
  }
}
