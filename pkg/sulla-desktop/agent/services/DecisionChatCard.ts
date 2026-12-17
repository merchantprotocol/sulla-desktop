// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import type { DecisionRecord } from '@pkg/shared/decisions';

/** The chat thread that shows a decision's one card. */
export interface DecisionCardTarget { channel: string; threadId: string }

/** The durable outbox entry for one decision's chat card; keyed by the decision id. */
export interface DecisionChatCard {
  decisionId: string;
  channel:    string;
  threadId:   string;
  kind:       'tool_question' | 'tool_approval';
  /** Wire extras merged into the assistant_message data, e.g. `{ toolQuestion }`. */
  card:       Record<string, unknown>;
  createdAt?: number;
}

/**
 * Builds the one chat card for a decision record. Question records (including
 * tasks and open-text questions) become `tool_question` cards; approvals become
 * `tool_approval` cards. The card carries the decision id, so chat and Decide
 * settle the same record.
 */
export class DecisionChatCardComposer {
  compose(record: DecisionRecord, target: DecisionCardTarget): DecisionChatCard {
    if (!record.id) throw new Error('A decision card requires its decision id.');
    if (!target.channel || !target.threadId) throw new Error('A decision card requires its chat thread.');
    const createdAt = typeof record.createdAt === 'number' && Number.isFinite(record.createdAt) && record.createdAt > 0
      ? record.createdAt
      : undefined;
    return record.kind === 'question'
      ? { decisionId: record.id, ...target, kind: 'tool_question', card: { toolQuestion: { questionId: record.id, questions: record.questions ?? [] } }, ...(createdAt !== undefined ? { createdAt } : {}) }
      : { decisionId: record.id, ...target, kind: 'tool_approval', card: { toolApproval: this.approval(record) }, ...(createdAt !== undefined ? { createdAt } : {}) };
  }

  private approval(record: DecisionRecord): Record<string, unknown> {
    const presentation = record.approvalPresentation;
    return {
      approvalId: record.id,
      title:      record.title,
      expiresAt:  record.expiresAt,
      reason:     presentation?.reason || record.title,
      command:    presentation?.command || record.toolName || record.title,
      ...(record.toolName ? { toolName: record.toolName } : {}),
      ...(presentation?.origin ? { origin: presentation.origin } : {}),
    };
  }
}
