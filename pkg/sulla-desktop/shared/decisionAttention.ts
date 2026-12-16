// SPDX-License-Identifier: GPL-2.0-or-later
import type { DecisionRecord } from './decisions';
import { DecisionActionability } from './DecisionActionability';

/** Presentation lifetime is independent of an execution wait's deadline. */
export class DecisionAttention {
  private static actionability(now: number): DecisionActionability {
    return new DecisionActionability({ now: () => now });
  }

  /** Retain expired duplicate forms as history without sending or copying an answer. */
  static present(records: DecisionRecord[]): DecisionRecord[] {
    const actionability = new DecisionActionability();
    const saved = records.filter(record => record.kind === 'question' && record.questions?.length &&
      (record.attention === 'answered' || record.status === 'answered' || Boolean(record.answerDelivery)) &&
      record.questions.every(question => !question.task && !question.command &&
        record.answers?.some(answer => answer.question === question.question && answer.selected.length > 0)))
      .sort((a, b) => b.createdAt - a.createdAt);
    return records.map(record => {
      if (record.kind !== 'question' || record.status !== 'expired' || !actionability.isExpired(record) || record.attention !== 'active' ||
        String(record.payload?.lateAnswerDelivered) === 'true' ||
        record.answers?.length || !record.questions?.length || record.questions.some(question => question.task || question.command)) return record;
      const newer = saved.find(candidate => candidate.createdAt > record.createdAt &&
        candidate.conversationId === record.conversationId && candidate.channel === record.channel &&
        this.questionKey(candidate) === this.questionKey(record));
      return newer ? { ...record, supersededBy: newer.id } : record;
    });
  }

  private static questionKey(record: DecisionRecord): string {
    return JSON.stringify([record.title, record.questions?.map(question => [question.question, question.header ?? '',
      Boolean(question.multiSelect), question.options.map(option => [option.label, option.description ?? ''])])]);
  }

  /** Live request: pending/deferred and before its deadline. Use for actionability, never for history paging. */
  static active(record: DecisionRecord, now = Date.now()): boolean {
    return this.actionability(now).isLive(record, now);
  }

  /** Server-parity `active` split used by the conversation list: retained rows are returned unpaginated. */
  static retained(record: DecisionRecord, now = Date.now()): boolean {
    return this.actionability(now).isRetainedActive(record, now);
  }

  /** The route holder is a notification hint, not an exclusive answer lock. */
  static heldByAgent(record: DecisionRecord, now = Date.now()): boolean {
    return this.actionability(now).isHeldByAgent(record, now);
  }

  static humanActionable(record: DecisionRecord, now = Date.now()): boolean {
    return this.actionability(now).isHumanActionable(record, now);
  }

  /** Chat cards may still submit an active, unanswered question through the durable late-answer route. */
  static acceptsHumanAnswer(record: DecisionRecord, now = Date.now()): boolean {
    return this.actionability(now).acceptsHumanAnswer(record, now);
  }

  /** Dismiss is offered for live human actions and for expired questions that still accept a late answer. */
  static canDismiss(record: DecisionRecord, now = Date.now()): boolean {
    return this.actionability(now).canDismiss(record, now);
  }

  static isAnsweredInChat(record: Pick<DecisionRecord, 'answeredBy' | 'payload'> | null | undefined): boolean {
    return (record?.answeredBy?.kind === 'human' && record.answeredBy.via === 'chat') || record?.payload?.answeredInChat === true;
  }

  static label(record: DecisionRecord, now = Date.now()): string {
    const actionability = this.actionability(now);
    if (record.supersededBy) return 'Duplicate request';
    if (record.status === 'approved') return 'Approved';
    if (record.status === 'denied') return 'Denied';
    if (record.answerDelivery === 'interrupted') return 'Answer delivery interrupted';
    if (record.attention === 'dismissed') return 'Dismissed';
    if (record.answerDelivery === 'processing') return 'Delivering answer';
    if (record.answerDelivery === 'queued') return 'Answer queued';
    if ((record.answerDelivery === 'delivered' || record.attention === 'answered' || record.status === 'answered') && this.isAnsweredInChat(record)) {
      return 'Answered in chat';
    }
    if (record.answerDelivery === 'delivered') return 'Answered';
    if (record.attention === 'answered' || record.status === 'answered') return 'Answered';
    if (actionability.isLive(record, now)) return record.kind === 'approval' ? 'Approval needed' : 'Needs your answer';
    if (actionability.isExpired(record, now)) return 'Expired';
    return record.kind === 'approval' ? 'Approval closed' : 'No answer recorded';
  }
}
