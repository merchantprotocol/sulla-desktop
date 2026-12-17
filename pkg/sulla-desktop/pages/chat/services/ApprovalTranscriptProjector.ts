// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import type { DecisionRecord } from '@pkg/shared/decisions';
import { asMessageId } from '../types/chat';
import type { Message, ToolApprovalMessage, ToolQuestionMessage } from '../models/Message';
import { DecisionAttention } from '@pkg/shared/decisionAttention';

/**
 * Adds transcript cards from the durable decision inbox when no card message is
 * in the transcript: after a reload, when the live card never reached this
 * chat, or for a hidden sub-agent's request. Each card keeps its decision id,
 * so answering it settles the same Decide row.
 */
export class ApprovalTranscriptProjector {
  /** Cards this transcript already rebuilt stay in place once decided, so the result is shown instead of the card vanishing. */
  private readonly projected = new Set<string>();
  private projectedConversationId?: string;
  private readonly projectedDescendantDecisions = new Map<string, DecisionRecord>();

  /**
   * @param decisionTranscript true for a chat the human answers in (the root chat,
   *   a chat opened with a chosen agent, a visible agent tab). Such a chat also
   *   rebuilds its own live requests and its hidden sub-agents' requests.
   */
  project(messages: readonly Message[], decisions: readonly DecisionRecord[], conversationId: string, decisionTranscript = false): Message[] {
    if (this.projectedConversationId !== conversationId) {
      this.projectedConversationId = conversationId;
      this.projectedDescendantDecisions.clear();
    }

    const decisionById = new Map<string, DecisionRecord>();
    for (const record of decisions) {
      if (record.id && !decisionById.has(record.id)) decisionById.set(record.id, record);
    }

    const normalizedMessages = messages.map(message => {
      const decisionId = message.kind === 'tool_approval'
        ? message.approvalId
        : message.kind === 'tool_question' ? message.questionId : undefined;
      if (!decisionId) return message;
      const record = decisionById.get(decisionId);
      if (!record || !this.isValidTimestamp(record.createdAt)) return message;
      if (!this.isValidTimestamp(message.createdAt) || message.createdAt > record.createdAt) {
        return { ...message, createdAt: record.createdAt };
      }
      return message;
    });

    const existingApprovals = new Set(normalizedMessages.flatMap(message => message.kind === 'tool_approval' && message.approvalId ? [message.approvalId] : []));
    const existingQuestions = new Set(normalizedMessages.flatMap(message => message.kind === 'tool_question' && message.questionId ? [message.questionId] : []));
    const fallbacks = decisions.filter(record =>
      record.kind === 'approval' && record.payload?.filesPublishRequestId && (['pending', 'deferred'].includes(record.status) || this.projected.has(record.id)) &&
      (record.conversationId === conversationId || record.relatedConversationIds?.includes(conversationId)) && !existingApprovals.has(record.id) &&
      (!record.cardConversationId || record.cardConversationId === conversationId),
    );
    for (const record of fallbacks) this.projected.add(record.id);

    // Only a chat the human answers in reconstructs requests. Exact ancestry was
    // persisted with the decision; a title, agent name, or live job lookup is
    // never used to infer where a request belongs.
    if (decisionTranscript) {
      for (const record of decisions) {
        if (record.payload?.filesPublishRequestId || !(record.kind === 'approval' || (record.kind === 'question' && record.questions?.length))) continue;
        // A decision whose card DecisionService placed in another visible chat (an agent tab below this one) stays there.
        if (record.cardConversationId && record.cardConversationId !== conversationId) continue;
        const descendant = record.conversationId !== conversationId && record.relatedConversationIds?.includes(conversationId);
        // This chat's own request whose live card never arrived (or did not survive reload); settled history stays out.
        const ownLive = record.conversationId === conversationId &&
          (this.projectedDescendantDecisions.has(record.id) || DecisionAttention.active(record));
        if (descendant || ownLive) this.projectedDescendantDecisions.set(record.id, record);
      }
    }

    const fileCards = fallbacks.map(record => ({
      id: asMessageId(`decision-approval-${ record.id }`),
      kind: 'tool_approval',
      createdAt: record.createdAt,
      title: record.title,
      reason: record.approvalPresentation?.reason ?? record.title,
      command: record.approvalPresentation?.command ?? 'Files draft publication',
      expiresAt: record.expiresAt,
      decision: this.approvalDecision(record),
      approvalId: record.id,
      origin: record.approvalPresentation?.origin,
      requestedBy: record.requestedBy ? { agentId: record.requestedBy.agentId, label: record.requestedBy.label } : undefined,
    } satisfies ToolApprovalMessage));

    const descendantDecisions = decisionTranscript
      ? [...this.projectedDescendantDecisions.values()].sort((a, b) => {
        const aAt = this.isValidTimestamp(a.createdAt) ? a.createdAt : Number.MAX_SAFE_INTEGER;
        const bAt = this.isValidTimestamp(b.createdAt) ? b.createdAt : Number.MAX_SAFE_INTEGER;
        return aAt - bAt || a.id.localeCompare(b.id);
      })
      : [];
    const descendantCards = descendantDecisions.flatMap<ToolApprovalMessage | ToolQuestionMessage>(record => {
      if (record.kind === 'approval') {
        if (existingApprovals.has(record.id)) return [];
        const decision = this.approvalDecision(record);
        return [{
          id: asMessageId(`decision-approval-${ record.id }`),
          kind: 'tool_approval',
          createdAt: record.createdAt,
          title: record.title,
          reason: record.approvalPresentation?.reason ?? record.title,
          command: record.approvalPresentation?.command ?? record.toolName ?? record.title,
          expiresAt: record.expiresAt,
          decision,
          approvalId: record.id,
          origin: record.approvalPresentation?.origin,
          requestedBy: record.requestedBy ? { agentId: record.requestedBy.agentId, label: record.requestedBy.label } : undefined,
        } satisfies ToolApprovalMessage];
      }

      if (existingQuestions.has(record.id) || !record.questions?.length) return [];
      const answered = record.status === 'answered' || record.attention === 'answered' || !!record.answers?.length;
      const acceptsAnswer = DecisionAttention.acceptsHumanAnswer(record);
      const status: ToolQuestionMessage['status'] = answered
        ? 'answered'
        : acceptsAnswer ? 'pending' : 'timed_out';
      return [{
        id: asMessageId(`decision-question-${ record.id }`),
        kind: 'tool_question',
        createdAt: record.createdAt,
        questions: record.questions,
        status,
        questionId: record.id,
        answers: record.answers,
        expiresAt: record.expiresAt,
      } satisfies ToolQuestionMessage];
    });

    return this.inTimeline(normalizedMessages, [...fileCards, ...descendantCards]);
  }

  private approvalDecision(record: DecisionRecord): ToolApprovalMessage['decision'] {
    const active = DecisionAttention.humanActionable(record);
    return record.status === 'approved' || record.status === 'denied'
      ? record.status
      : record.status === 'expired' || !active ? 'timed_out' : 'pending';
  }

  private isValidTimestamp(value: unknown): value is number {
    return typeof value === 'number' && Number.isFinite(value) && value > 0;
  }

  /**
   * Places each rebuilt card where it happened in the conversation (by createdAt)
   * instead of appending it after the latest message. Existing messages keep
   * their order; a card goes before the first message created after it, and
   * cards with equal times keep their relative order.
   */
  private inTimeline(messages: readonly Message[], cards: readonly Message[]): Message[] {
    if (!cards.length) return [...messages];
    const pending = [...cards].sort((a, b) => {
      const aAt = this.isValidTimestamp(a.createdAt) ? a.createdAt : Number.MAX_SAFE_INTEGER;
      const bAt = this.isValidTimestamp(b.createdAt) ? b.createdAt : Number.MAX_SAFE_INTEGER;
      return aAt - bAt;
    });
    const timeline: Message[] = [];
    let next = 0;

    for (const message of messages) {
      while (
        next < pending.length &&
        this.isValidTimestamp(pending[next].createdAt) &&
        this.isValidTimestamp(message.createdAt) &&
        pending[next].createdAt < message.createdAt
      ) {
        timeline.push(pending[next++]);
      }
      timeline.push(message);
    }
    while (next < pending.length) timeline.push(pending[next++]);

    return timeline;
  }
}
