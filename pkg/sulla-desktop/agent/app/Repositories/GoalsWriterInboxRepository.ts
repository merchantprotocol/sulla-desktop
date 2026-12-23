// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

export interface GoalsWriterInboxDatabase {
  query<T = any>(text: string, params?: any[]): Promise<T[]>;
}

export interface ClaimedGoalsWriterConversation {
  readonly conversationId: string;
  readonly batchId: string;
  readonly generation: string;
  readonly attempts: number;
}

export interface GoalsWriterInboxCompletion {
  readonly completed: number;
  readonly requeued: number;
}

/** Data access for the dedicated goals_writer_inbox table. */
export class GoalsWriterInboxRepository {
  constructor(private readonly database: GoalsWriterInboxDatabase) {}

  async notify(conversationId: string): Promise<void> {
    await this.database.query(`
      INSERT INTO goals_writer_inbox (conversation_id)
      VALUES ($1)
      ON CONFLICT (conversation_id) DO UPDATE SET
        last_notified_at = now(),
        notify_count = goals_writer_inbox.notify_count + 1,
        notify_generation = goals_writer_inbox.notify_generation + 1,
        not_before = NULL,
        attempts = 0`, [conversationId]);
  }

  async claimNext(ownerId: string, batchId: string, settleMs: number): Promise<ClaimedGoalsWriterConversation | null> {
    const rows = await this.database.query<{
      conversation_id: string;
      claimed_generation: string;
      attempts: number;
    }>(`
      UPDATE goals_writer_inbox AS inbox SET
        claimed_batch_id = $2,
        claimed_by = $1,
        claimed_at = now(),
        claimed_generation = inbox.notify_generation,
        attempts = inbox.attempts + 1
      WHERE inbox.conversation_id = (
        SELECT conversation_id
          FROM goals_writer_inbox
         WHERE claimed_batch_id IS NULL
           AND last_notified_at <= now() - ($3::int * interval '1 millisecond')
           AND (not_before IS NULL OR not_before <= now())
         ORDER BY first_notified_at
         FOR UPDATE SKIP LOCKED
         LIMIT 1
      )
      RETURNING inbox.conversation_id, inbox.claimed_generation::text AS claimed_generation, inbox.attempts`,
    [ownerId, batchId, Math.max(0, Math.floor(settleMs))]);
    const row = rows[0];
    return row ? {
      conversationId: String(row.conversation_id),
      batchId,
      generation: String(row.claimed_generation),
      attempts: Number(row.attempts),
    } : null;
  }

  async complete(batchId: string): Promise<GoalsWriterInboxCompletion> {
    const completed = await this.database.query(`
      DELETE FROM goals_writer_inbox
       WHERE claimed_batch_id = $1 AND notify_generation = claimed_generation
      RETURNING conversation_id`, [batchId]);
    const requeued = await this.database.query(`
      UPDATE goals_writer_inbox SET
        claimed_batch_id = NULL,
        claimed_by = NULL,
        claimed_at = NULL,
        claimed_generation = NULL
       WHERE claimed_batch_id = $1
      RETURNING conversation_id`, [batchId]);
    return { completed: completed.length, requeued: requeued.length };
  }

  async release(batchId: string, delayMs: number): Promise<boolean> {
    const rows = await this.database.query(`
      UPDATE goals_writer_inbox SET
        claimed_batch_id = NULL,
        claimed_by = NULL,
        claimed_at = NULL,
        claimed_generation = NULL,
        not_before = CASE
          WHEN notify_generation = claimed_generation THEN now() + ($2::int * interval '1 millisecond')
          ELSE NULL
        END
       WHERE claimed_batch_id = $1
      RETURNING conversation_id`, [batchId, Math.max(1, Math.floor(delayMs))]);
    return rows.length > 0;
  }

  /** Parks exhausted batches until a later human message re-notifies the conversation. */
  async park(batchId: string): Promise<boolean> {
    const rows = await this.database.query<{ parked: boolean }>(`
      UPDATE goals_writer_inbox SET
        claimed_batch_id = NULL,
        claimed_by = NULL,
        claimed_at = NULL,
        claimed_generation = NULL,
        not_before = CASE
          WHEN notify_generation = claimed_generation THEN now() + interval '100 years'
          ELSE NULL
        END
       WHERE claimed_batch_id = $1
      RETURNING not_before > now() + interval '50 years' AS parked`, [batchId]);
    return rows[0]?.parked === true;
  }

  async reclaimStale(ownerId: string, leaseMs: number): Promise<number> {
    const rows = await this.database.query(`
      UPDATE goals_writer_inbox SET
        claimed_batch_id = NULL,
        claimed_by = NULL,
        claimed_at = NULL,
        claimed_generation = NULL
       WHERE claimed_batch_id IS NOT NULL
         AND (claimed_by IS DISTINCT FROM $1 OR claimed_at <= now() - ($2::int * interval '1 millisecond'))
      RETURNING conversation_id`, [ownerId, Math.max(0, Math.floor(leaseMs))]);
    return rows.length;
  }

  async nextEligibleInMs(settleMs: number): Promise<number | null> {
    const rows = await this.database.query<{ next_eligible_in_ms: number | string | null }>(`
      SELECT (EXTRACT(EPOCH FROM (MIN(due_at) - now())) * 1000)::bigint AS next_eligible_in_ms
        FROM (
          SELECT GREATEST(last_notified_at + ($1::int * interval '1 millisecond'), COALESCE(not_before, last_notified_at)) AS due_at
            FROM goals_writer_inbox
           WHERE claimed_batch_id IS NULL
        ) pending
       WHERE due_at > now()`, [Math.max(0, Math.floor(settleMs))]);
    const value = rows[0]?.next_eligible_in_ms;
    return value == null ? null : Math.max(0, Number(value));
  }
}
