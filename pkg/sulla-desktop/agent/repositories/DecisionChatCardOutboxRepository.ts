// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import type { DecisionRecord } from '@pkg/shared/decisions';
import type { DecisionChatCard } from '../services/DecisionChatCard';

interface OutboxQueryClient {
  query<T = any>(sql: string, params?: unknown[]): Promise<T[]>;
}

interface OutboxRow {
  decision_id: string;
  channel: string;
  thread_id: string;
  kind: DecisionChatCard['kind'];
  card: Record<string, unknown>;
  created_at_ms?: string | number | null;
}

/**
 * A decision that still needs the human: an open question (including a late
 * answerable one) or an approval that is pending and not past its deadline.
 * Settled, dismissed and expired-approval history is never put back in chat.
 */
const LIVE_DECISION = `d.record#>'{payload,publishBatch}' IS NULL AND d.status NOT IN ('answered','approved','denied') AND COALESCE(d.record->>'attention','') NOT IN ('dismissed','answered') AND
  ((d.record->>'kind'='question' AND (d.record->>'attention'='active' OR d.status IN ('pending','deferred'))) OR
   (d.record->>'kind'='approval' AND d.status IN ('pending','deferred') AND COALESCE((d.record->>'expiresAt')::bigint, 0) > $1))`;

/**
 * Delivery state for decision chat cards (`decision_chat_cards`). New entries
 * are created by HumanDecisionRepository.insert together with their decision
 * row. A live decision saved before the outbox existed (an upgraded install
 * whose old best-effort card send failed) gets its one entry from addMissing.
 * This repository reads undelivered entries and records delivery.
 */
export class DecisionChatCardOutboxRepository {
  constructor(private readonly client: OutboxQueryClient) {}

  async undelivered(threadId?: string, limit = 200): Promise<DecisionChatCard[]> {
    const scope = threadId === undefined ? '' : 'AND c.thread_id = $2';
    const rows = await this.client.query<OutboxRow>(`SELECT c.decision_id, c.channel, c.thread_id, c.kind, c.card,
        COALESCE(
          CASE
            WHEN jsonb_typeof(d.record->'createdAt') = 'number'
            THEN CASE
              WHEN (d.record->>'createdAt')::numeric > 0
              THEN ROUND((d.record->>'createdAt')::numeric)::bigint
              ELSE NULL
            END
            ELSE NULL
          END,
          ROUND(EXTRACT(EPOCH FROM c.created_at) * 1000)::bigint
        ) AS created_at_ms
      FROM decision_chat_cards c
      LEFT JOIN human_decisions d ON d.id = c.decision_id
      WHERE c.delivered_at IS NULL ${ scope } ORDER BY c.created_at ASC LIMIT $1`, threadId === undefined ? [limit] : [limit, threadId]);
    return rows.map(row => {
      const createdAt = Number(row.created_at_ms);
      return {
        decisionId: row.decision_id,
        channel: row.channel,
        threadId: row.thread_id,
        kind: row.kind,
        card: row.card,
        ...(Number.isFinite(createdAt) && createdAt > 0 ? { createdAt } : {}),
      };
    });
  }

  /** True only for the attempt that first marked the card delivered. */
  async markDelivered(decisionId: string): Promise<boolean> {
    const rows = await this.client.query(`UPDATE decision_chat_cards SET delivered_at = NOW(), attempts = attempts + 1
      WHERE decision_id = $1 AND delivered_at IS NULL RETURNING decision_id`, [decisionId]);
    return rows.length > 0;
  }

  /** Live decisions that have no chat card entry yet, oldest first. */
  async liveWithoutCard(now: number, limit = 200): Promise<DecisionRecord[]> {
    const rows = await this.client.query<{ record: DecisionRecord }>(`SELECT d.record FROM human_decisions d
      WHERE ${ LIVE_DECISION } AND NOT EXISTS (SELECT 1 FROM decision_chat_cards c WHERE c.decision_id = d.id)
      ORDER BY (d.record->>'createdAt')::bigint ASC NULLS LAST, d.id LIMIT $2`, [now, limit]);
    return rows.map(row => row.record);
  }

  /**
   * Save the one card for a decision that has none, only while the decision is
   * still live. True only when this call created the entry; a concurrent or
   * repeated call (or a decision settled meanwhile) writes nothing.
   */
  async addMissing(card: DecisionChatCard, now: number): Promise<boolean> {
    const rows = await this.client.query(`INSERT INTO decision_chat_cards (decision_id, channel, thread_id, kind, card)
      SELECT d.id, $3, $4, $5, $6::jsonb FROM human_decisions d WHERE d.id = $2 AND ${ LIVE_DECISION }
      ON CONFLICT (decision_id) DO NOTHING RETURNING decision_id`,
    [now, card.decisionId, card.channel, card.threadId, card.kind, JSON.stringify(card.card)]);
    return rows.length > 0;
  }

  async recordFailedAttempt(decisionId: string): Promise<void> {
    await this.client.query('UPDATE decision_chat_cards SET attempts = attempts + 1 WHERE decision_id = $1 AND delivered_at IS NULL', [decisionId]);
  }
}
