// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import type { PoolClient } from 'pg';

interface RequeueReceipt {
  inserted:  string;
  threads:   string;
  by_domain: Record<string, number> | null;
  txn_ts:    string;
}

/**
 * One-time requeue of chat-tab threads the domain memory writers parked during
 * the 2026-12-16 writer outage.
 *
 * From about 06:00Z that day almost every writer run failed (the Claude CLI
 * refused --dangerously-skip-permissions as VM root). After five failed claims
 * a thread is parked: its inbox row is deleted and its bookmark never moves, so
 * nothing brings it back until the human writes in it again.
 *
 * This puts back one pending row per (domain, thread) for every live chat tab
 * (not a thread-placeholder, so no job threads) with a non-system message
 * written since 05:00Z that the domain has not reviewed yet. Only domains that
 * are behind their bookmark get a row. It applies the same skips as the turn
 * notifier: memory-writer and subconscious threads, and agents whose
 * definition sets config.injectObservations to false.
 *
 * Runs inside the migration transaction, so every inserted row carries
 * first_notified_at = last_notified_at = the transaction time, which is logged.
 * Re-running inserts nothing: ON CONFLICT DO NOTHING leaves queued rows as they
 * are. The writers wake on these rows at start-up (MemoryWriterInboxService
 * runStart), which only runs after migrations complete.
 *
 * Undo (before the writers claim the rows), with the logged txn_ts:
 *   DELETE FROM memory_writer_inbox
 *    WHERE first_notified_at = '<txn_ts>' AND last_notified_at = '<txn_ts>'
 *      AND notify_count = 1 AND claimed_batch_id IS NULL;
 */
export class RequeueParkedMemoryWriterThreads {
  static readonly OUTAGE_STARTED_AT = '2026-12-16T05:00:00Z';

  static readonly DOMAINS = ['agent', 'business', 'environment', 'human', 'observation', 'projects', 'skills', 'world'] as const;

  static async up(client: Pick<PoolClient, 'query'>): Promise<void> {
    await new RequeueParkedMemoryWriterThreads(client).requeue();
  }

  /** Nothing to roll back automatically: the undo needs the logged transaction time. */
  static async down(): Promise<void> {}

  private constructor(private readonly client: Pick<PoolClient, 'query'>) {}

  private async requeue(): Promise<void> {
    const { rows: [receipt] } = await this.client.query<RequeueReceipt>(`
      WITH domains(domain) AS (
        SELECT unnest($1::text[])
      ), headers AS (
        SELECT h.id::text AS conversation_id,
               COALESCE(NULLIF(BTRIM(h.thread_state->'thread'->>'backendThreadId'), ''), h.thread_id::text) AS thread_id,
               NULLIF(BTRIM(h.thread_state->'thread'->>'agentId'), '') AS agent_id
          FROM conversation_history h
         WHERE h.deleted_at IS NULL
           -- A placeholder is a job thread's header; read through to_jsonb as the writer does.
           AND (to_jsonb(h)->>'source') IS DISTINCT FROM 'thread-placeholder'
      ), candidates AS (
        SELECT DISTINCT d.domain, hd.thread_id
          FROM headers hd
         CROSS JOIN domains d
         WHERE NULLIF(BTRIM(hd.thread_id), '') IS NOT NULL
           AND NOT starts_with(hd.thread_id, 'memory-writer:')
           AND NOT starts_with(hd.thread_id, 'subconscious_')
           AND NOT EXISTS (
             SELECT 1 FROM agent_definitions ad
              WHERE ad.slug = hd.agent_id AND ad.config->'injectObservations' = 'false'::jsonb)
           AND EXISTS (
             SELECT 1 FROM conversation_messages cm
              WHERE cm.conversation_id = hd.conversation_id
                AND cm.deleted_at IS NULL
                AND cm.role <> 'system'
                AND cm.created_at >= $2::timestamptz
                AND cm.seq > COALESCE((
                  SELECT b.last_reviewed_seq FROM multi_domain_observation_bookmarks b
                   WHERE b.domain = d.domain AND b.conversation_id = hd.conversation_id), 0))
      ), inserted AS (
        INSERT INTO memory_writer_inbox (domain, thread_id)
        SELECT domain, thread_id FROM candidates
        ON CONFLICT (domain, thread_id) DO NOTHING
        RETURNING domain, thread_id
      ), per_domain AS (
        SELECT domain, count(*)::int AS n FROM inserted GROUP BY domain
      )
      SELECT (SELECT count(*) FROM inserted)::text AS inserted,
             (SELECT count(DISTINCT thread_id) FROM inserted)::text AS threads,
             (SELECT jsonb_object_agg(domain, n) FROM per_domain) AS by_domain,
             now()::text AS txn_ts`,
    [[...RequeueParkedMemoryWriterThreads.DOMAINS], RequeueParkedMemoryWriterThreads.OUTAGE_STARTED_AT]);

    console.log(`[DB] Requeued parked memory-writer threads: ${ receipt.inserted } inbox rows, ${ receipt.threads } threads, by domain ${ JSON.stringify(receipt.by_domain ?? {}) }, txn_ts ${ receipt.txn_ts }`);
  }
}
