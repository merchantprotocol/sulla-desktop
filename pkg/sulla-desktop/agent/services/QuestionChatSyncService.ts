// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import type { DecisionRecord, DecisionRouteHistoryEntry } from '@pkg/shared/decisions';
import type { PendingDecisionRepository } from '../repositories/PendingDecisionRepository';
import type { QuestionChatSyncStore } from '../repositories/QuestionChatSyncRepository';

const MAX_SUMMARY_CHARS = 1_000;
const FALLBACK_CHAT_ANSWER = 'Answered in chat';
const AUTO_RETIRE_NOTE = 'Answered in chat before a follow-up question';

export interface ResolveQuestionInChatInput {
  decisionId:     string;
  answerSummary?: string;
  answers?:       { question: string; selected: string[] }[];
}

export interface ResolveQuestionInChatResult {
  settled: boolean;
  reason?: string;
  record?: DecisionRecord;
}

export interface QuestionChatSyncCallbacks {
  changed(record: DecisionRecord): void;
  release(record: DecisionRecord): void;
}

/**
 * Syncs open plain-question cards that the human already answered in plain chat.
 * Enforces strict scope (non-task plain questions in the caller's exact thread)
 * and requires a persisted real human chat reply after the card was created.
 */
export class QuestionChatSyncService {
  constructor(
    private readonly pendingDecisions: Pick<PendingDecisionRepository, 'findById'>,
    private readonly store: QuestionChatSyncStore,
    private readonly callbacks: QuestionChatSyncCallbacks,
    private readonly clock: { now(): number } = { now: () => Date.now() },
  ) {}

  isPlainNonTaskQuestion(record: Pick<DecisionRecord, 'kind' | 'questions' | 'payload'> | null | undefined): boolean {
    if (!record || record.kind !== 'question') return false;
    if (record.payload?.task === true) return false;
    if (record.payload?.filesPublishRequestId || record.payload?.publishBatch) return false;
    if (record.questions?.some(question => question?.task === true)) return false;
    return true;
  }

  async resolveInChat(verifiedThreadId: string, input: ResolveQuestionInChatInput): Promise<ResolveQuestionInChatResult> {
    const threadId = typeof verifiedThreadId === 'string' ? verifiedThreadId.trim() : '';
    if (!threadId) return { settled: false, reason: 'A verified tool session is required.' };
    const decisionId = typeof input?.decisionId === 'string' ? input.decisionId.trim() : '';
    if (!decisionId || decisionId.length > 300) return { settled: false, reason: 'A valid decisionId is required.' };

    const record = await this.pendingDecisions.findById(decisionId);
    if (!record) return { settled: false, reason: 'Question not found.' };
    if (record.conversationId !== threadId) {
      return { settled: false, reason: 'Question does not belong to this conversation.' };
    }
    if (record.kind !== 'question') {
      return { settled: false, reason: 'Only plain question cards can be resolved from chat; approvals require explicit user action.' };
    }
    if (record.payload?.filesPublishRequestId || record.payload?.publishBatch) {
      return { settled: false, reason: 'Publish approvals require explicit user action.' };
    }
    if (record.payload?.task === true || record.questions?.some(question => question?.task === true)) {
      return { settled: false, reason: 'Human-action task cards cannot be resolved from chat; the human must confirm completion on the card.' };
    }
    if (record.expiredReason === 'asker_ended') {
      return { settled: false, reason: 'This question expired because the agent that asked it has ended.' };
    }
    if (!['pending', 'deferred'].includes(record.status) || record.attention === 'answered' || record.attention === 'dismissed') {
      return { settled: false, reason: 'Question is already closed.' };
    }

    const hasHumanReply = await this.store.hasHumanReplyAfter(threadId, record.createdAt);
    if (!hasHumanReply) {
      return { settled: false, reason: 'No human chat reply was found in this conversation after this question card was created.' };
    }

    const summary = this.cleanSummary(input.answerSummary);
    const answers = this.normalizeAnswers(record, input.answers, summary);
    const settledAt = this.clock.now();
    const updated = await this.store.settleQuestionInChat({
      id:                record.id,
      conversationId:    threadId,
      answers,
      settledAt,
      payloadPatch:      { answeredInChat: true },
      routeHistoryEntry: this.routeHistoryEntry(record, settledAt),
    });
    if (!updated) {
      return { settled: false, reason: 'Question is already closed or ineligible.' };
    }

    this.callbacks.release(updated);
    this.callbacks.changed(updated);
    return { settled: true, record: updated };
  }

  /**
   * Auto-retire older open same-thread plain questions once a real human chat reply
   * arrived after them and the agent has moved on to ask a new question.
   */
  async retireSuperseded(newRecord: DecisionRecord): Promise<DecisionRecord[]> {
    const candidates = await this.store.findOpenPlainQuestionsBefore(
      newRecord.conversationId,
      newRecord.createdAt,
      newRecord.id,
    );
    const retired: DecisionRecord[] = [];
    for (const candidate of candidates) {
      if (!this.isPlainNonTaskQuestion(candidate)) continue;
      if (candidate.conversationId !== newRecord.conversationId) continue;
      if (!await this.store.hasHumanReplyAfter(newRecord.conversationId, candidate.createdAt)) continue;

      const settledAt = this.clock.now();
      const answers = this.normalizeAnswers(candidate, undefined, '');
      const updated = await this.store.settleQuestionInChat({
        id:                candidate.id,
        conversationId:    newRecord.conversationId,
        answers,
        settledAt,
        payloadPatch:      { answeredInChat: true, autoRetiredByQuestionId: newRecord.id },
        note:              AUTO_RETIRE_NOTE,
        routeHistoryEntry: this.routeHistoryEntry(candidate, settledAt),
      });
      if (updated) retired.push(updated);
    }
    return retired;
  }

  private cleanSummary(raw: unknown): string {
    return typeof raw === 'string' ? raw.trim().slice(0, MAX_SUMMARY_CHARS) : '';
  }

  private cleanSelected(values: unknown): string[] {
    if (!Array.isArray(values)) return [];
    return values
      .filter((value): value is string => typeof value === 'string')
      .map(value => value.trim().slice(0, MAX_SUMMARY_CHARS))
      .filter(Boolean);
  }

  private normalizeAnswers(
    record: DecisionRecord,
    rawAnswers: ResolveQuestionInChatInput['answers'],
    summary: string,
  ): NonNullable<DecisionRecord['answers']> {
    const fallbackSelected = [summary || FALLBACK_CHAT_ANSWER];
    const supplied = Array.isArray(rawAnswers)
      ? rawAnswers
        .map(item => ({
          question: typeof item?.question === 'string' ? item.question.trim() : '',
          selected: this.cleanSelected(item?.selected),
        }))
        .filter(item => item.selected.length > 0)
      : [];

    if (record.questions?.length) {
      return record.questions.map((question, index) => {
        const byText = supplied.find(item => item.question === question.question);
        const byIndex = !byText && supplied.length === record.questions!.length ? supplied[index] : undefined;
        const picked = byText ?? byIndex;
        return {
          question: question.question,
          selected: picked?.selected.length ? picked.selected : fallbackSelected,
        };
      });
    }

    if (supplied.length > 0) {
      return supplied.map(item => ({
        question: item.question || record.title || 'Question',
        selected: item.selected,
      }));
    }

    return [{ question: record.title || 'Question', selected: fallbackSelected }];
  }

  private routeHistoryEntry(record: DecisionRecord, at: number): DecisionRouteHistoryEntry | undefined {
    if (!record.route) return undefined;
    return {
      threadId: record.route.chain.at(-1)?.threadId ?? record.conversationId,
      agentId:  'human',
      action:   'answered',
      at,
    };
  }
}
