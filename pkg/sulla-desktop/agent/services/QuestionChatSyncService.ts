// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import type { DecisionRecord, DecisionRouteHistoryEntry } from '@pkg/shared/decisions';
import type { PendingDecisionRepository } from '../repositories/PendingDecisionRepository';
import type { QuestionChatSyncStore } from '../repositories/QuestionChatSyncRepository';

const MAX_SUMMARY_CHARS = 1_000;
const FALLBACK_CHAT_ANSWER = 'Answered in chat';
const AUTO_RETIRE_ANSWER = 'Closed after a chat reply';
const AUTO_RETIRE_NOTE = 'Closed after a chat reply before a follow-up question';

export interface ResolveQuestionInChatInput {
  decisionId:     string;
  answerSummary?: string;
  answers?:       { question: string; selected: string[] }[];
}

export interface DismissOutdatedQuestionInput {
  decisionId: string;
  reason?:    string;
}

export interface ResolveQuestionInChatResult {
  settled: boolean;
  reason?: string;
  record?: DecisionRecord;
}

export interface QuestionChatSyncCallbacks {
  changed(record: DecisionRecord): void;
}

/**
 * Syncs open plain `ask_user_question` cards that the human already answered in
 * plain chat. Enforces a strict positive allow-list (plain non-task inbox
 * `ask_user_question` cards in the caller's exact thread) and requires a
 * persisted real human chat reply after the card was created.
 */
export class QuestionChatSyncService {
  private static readonly LEGACY_ASK_USER_QUESTION_PAYLOAD_KEYS: ReadonlySet<string> = new Set([
    'answerRoute',
  ]);

  constructor(
    private readonly pendingDecisions: Pick<PendingDecisionRepository, 'findById'>,
    private readonly store: QuestionChatSyncStore,
    private readonly callbacks: QuestionChatSyncCallbacks,
    private readonly clock: { now(): number } = { now: () => Date.now() },
  ) {}

  private isDelegatedOrRoutedQuestion(record: Pick<DecisionRecord, 'payload' | 'route' | 'requestedBy'>): boolean {
    const askerJobId = record.payload?.askerJobId;
    if (typeof askerJobId === 'string' ? askerJobId.trim().length > 0 : Boolean(askerJobId)) return true;
    const requestedJobId = record.requestedBy?.jobId;
    if (typeof requestedJobId === 'string' ? requestedJobId.trim().length > 0 : Boolean(requestedJobId)) return true;
    if (record.route?.chain?.some(entry => entry.kind === 'agent')) return true;
    return false;
  }

  isPlainNonTaskQuestion(record: Pick<DecisionRecord, 'kind' | 'questions' | 'payload' | 'route' | 'requestedBy'> | null | undefined): boolean {
    if (!record || record.kind !== 'question') return false;
    const payload = record.payload;
    if (!payload || payload.answerRoute !== 'inbox') return false;
    if (payload.task === true) return false;
    if (payload.filesPublishRequestId || payload.publishBatch) return false;
    if (record.questions?.some(question => question?.task === true)) return false;
    if (this.isDelegatedOrRoutedQuestion(record)) return false;
    if (payload.askedVia === 'ask_user_question') return true;
    return Object.keys(payload).every(key => QuestionChatSyncService.LEGACY_ASK_USER_QUESTION_PAYLOAD_KEYS.has(key));
  }

  private isClosedForChatSync(record: Pick<DecisionRecord, 'status' | 'attention' | 'expiredReason' | 'supersededBy' | 'payload'>): boolean {
    if (!['pending', 'deferred'].includes(record.status)) return true;
    if (record.attention === 'answered' || record.attention === 'dismissed') return true;
    if (record.expiredReason === 'asker_ended') return true;
    if (record.supersededBy) return true;
    if (String(record.payload?.lateAnswerDelivered) === 'true') return true;
    return false;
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
    if (this.isDelegatedOrRoutedQuestion(record)) {
      return { settled: false, reason: 'Delegated agent questions routed through an agent hierarchy cannot be resolved from chat.' };
    }
    if (!this.isPlainNonTaskQuestion(record)) {
      return { settled: false, reason: 'Only plain ask_user_question cards can be resolved from chat.' };
    }
    if (record.expiredReason === 'asker_ended') {
      return { settled: false, reason: 'This question expired because the agent that asked it has ended.' };
    }
    if (this.isClosedForChatSync(record)) {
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

    this.callbacks.changed(updated);
    return { settled: true, record: updated };
  }

  /**
   * Marks an open inbox question or task card as expired (`obsolete_in_chat`)
   * once the human replied after it and the agent determines it is outdated,
   * superseded, or no longer needed. Never applies to approvals, publish
   * requests, or delegated agent questions.
   */
  async dismissOutdatedInChat(verifiedThreadId: string, input: DismissOutdatedQuestionInput): Promise<ResolveQuestionInChatResult> {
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
      return { settled: false, reason: 'Only question cards can be dismissed as outdated; approvals require explicit user action.' };
    }
    if (record.payload?.filesPublishRequestId || record.payload?.publishBatch) {
      return { settled: false, reason: 'Publish approvals require explicit user action.' };
    }
    if (record.payload?.answerRoute !== 'inbox') {
      return { settled: false, reason: 'Only persistent inbox question cards can be dismissed as outdated.' };
    }
    if (this.isDelegatedOrRoutedQuestion(record)) {
      return { settled: false, reason: 'Delegated agent questions routed through an agent hierarchy cannot be dismissed from chat.' };
    }
    if (this.isClosedForChatSync(record) || record.expiredReason) {
      return { settled: false, reason: 'Question is already closed.' };
    }

    const hasHumanReply = await this.store.hasHumanReplyAfter(threadId, record.createdAt);
    if (!hasHumanReply) {
      return { settled: false, reason: 'No human chat reply was found in this conversation after this question card was created.' };
    }

    const cleanReason = this.cleanSummary(input.reason);
    const updated = await this.store.dismissOutdatedInChat?.({
      id:             record.id,
      conversationId: threadId,
      settledAt:      this.clock.now(),
      ...(cleanReason ? { reason: cleanReason } : {}),
    });
    if (!updated) {
      return { settled: false, reason: 'Question is already closed or ineligible.' };
    }

    this.callbacks.changed(updated);
    return { settled: true, record: updated };
  }

  /**
   * Auto-retire a single unambiguous older open same-thread plain question once a
   * real human chat reply arrived after it and the agent moved on to ask a new
   * question. When two or more eligible plain questions are open simultaneously,
   * leave them open for explicit resolveAnsweredInChat so unanswered siblings
   * are never silently closed.
   */
  async retireSuperseded(newRecord: DecisionRecord): Promise<DecisionRecord[]> {
    const candidates = await this.store.findOpenPlainQuestionsBefore(
      newRecord.conversationId,
      newRecord.createdAt,
      newRecord.id,
    );
    const eligible = candidates.filter(candidate =>
      this.isPlainNonTaskQuestion(candidate) &&
      !this.isClosedForChatSync(candidate) &&
      candidate.conversationId === newRecord.conversationId,
    );
    if (eligible.length !== 1) return [];

    const retired: DecisionRecord[] = [];
    for (const candidate of eligible) {
      try {
        if (!await this.store.hasHumanReplyAfter(newRecord.conversationId, candidate.createdAt)) continue;

        const settledAt = this.clock.now();
        const answers = this.normalizeAnswers(candidate, undefined, AUTO_RETIRE_ANSWER);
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
      } catch (error) {
        console.warn(
          `[QuestionChatSyncService] Could not auto-retire superseded question ${ candidate.id }:`,
          error instanceof Error ? error.message : String(error),
        );
      }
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
