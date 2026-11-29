// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import type { DecisionChatCard } from '../services/DecisionChatCard';

interface OutboxQueryClient {
  query<T = any>(sql: string, params?: unknown[]): Promise<T[]>;
}

interface OutboxRow { decision_id: string; channel: string; thread_id: string; kind: DecisionChatCard['kind']; card: Record<string, unknown> }

/**
 * Delivery state for decision chat cards (`decision_chat_cards`). Entries are
 * created only by HumanDecisionRepository.insert together with their decision
 * row; this repository reads undelivered entries and records delivery.
 */
export class DecisionChatCardOutboxRepository {
  constructor(private readonly client: OutboxQueryClient) {}

  async undelivered(threadId?: string, limit = 200): Promise<DecisionChatCard[]> {
    const rows = await this.client.query<OutboxRow>(`SELECT decision_id, channel, thread_id, kind, card FROM decision_chat_cards
      WHERE delivered_at IS NULL AND ($1::text IS NULL OR thread_id = $1) ORDER BY created_at ASC LIMIT $2`, [threadId ?? null, limit]);
    return rows.map(row => ({ decisionId: row.decision_id, channel: row.channel, threadId: row.thread_id, kind: row.kind, card: row.card }));
  }

  /** True only for the attempt that first marked the card delivered. */
  async markDelivered(decisionId: string): Promise<boolean> {
    const rows = await this.client.query(`UPDATE decision_chat_cards SET delivered_at = NOW(), attempts = attempts + 1
      WHERE decision_id = $1 AND delivered_at IS NULL RETURNING decision_id`, [decisionId]);
    return rows.length > 0;
  }

  async recordFailedAttempt(decisionId: string): Promise<void> {
    await this.client.query('UPDATE decision_chat_cards SET attempts = attempts + 1 WHERE decision_id = $1 AND delivered_at IS NULL', [decisionId]);
  }
}
