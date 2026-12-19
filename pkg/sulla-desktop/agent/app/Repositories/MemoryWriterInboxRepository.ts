// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import type { PostgresClient } from '../../database/PostgresClient';
import type { MemoryDomain } from '../../memory/writerInbox/MemoryDomainCatalog';

export interface ClaimedInboxThread {
  threadId: string;
  notifyCount: number;
  /** Claims that counted against the failure budget (a no-material postpone gives its claim back). */
  attempts: number;
  /** Times the thread was postponed for having no readable material since its last notify. */
  postponeCount: number;
  firstNotifiedAt: Date;
  lastNotifiedAt: Date;
}

export interface InboxAckOutcome {
  /** Rows finished and removed: no new notification arrived while claimed. */
  completed: number;
  /** Rows re-notified while claimed, handed back to the pending queue. */
  requeued: number;
}

export interface InboxDomainCounts {
  domain: MemoryDomain;
  /** Unclaimed rows (eligible now or still settling/deferred). */
  pending: number;
  /** Unclaimed rows a claim would return right now. */
  eligible: number;
  /** Rows held by an outstanding batch. */
  claimed: number;
  /** Age of the oldest unclaimed notification, by first_notified_at (ms, DB clock). */
  oldestPendingAgeMs: number | null;
  /** Milliseconds until the next settling/deferred row becomes eligible (DB clock). */
  nextEligibleInMs: number | null;
}

/**
 * Data access for memory_writer_inbox (migration 0192). Every time comparison
 * uses the database clock so host/DB skew cannot strand or prematurely
 * release rows.
 */
export class MemoryWriterInboxRepository {
  constructor(private readonly database: PostgresClient) {}

  /** Upsert one row per domain for this thread in a single statement; repeats coalesce. */
  async notify(threadId: string, domains: readonly MemoryDomain[]): Promise<void> {
    await this.database.query(`INSERT INTO memory_writer_inbox (domain, thread_id)
      SELECT unnest($1::text[]), $2
      ON CONFLICT (domain, thread_id) DO UPDATE SET
        last_notified_at  = now(),
        notify_count      = memory_writer_inbox.notify_count + 1,
        notify_generation = memory_writer_inbox.notify_generation + 1,
        not_before        = NULL,
        postpone_count    = 0`, [[...domains], threadId]);
  }

  /**
   * Atomically claim every eligible unclaimed row of a domain as one batch.
   * Eligible = quiet for settleMs since the last notification and past any
   * deferral. SKIP LOCKED keeps concurrent claimers from double-claiming.
   */
  async claimBatch(domain: MemoryDomain, batchId: string, ownerId: string, settleMs: number): Promise<ClaimedInboxThread[]> {
    const rows = await this.database.query<any>(`UPDATE memory_writer_inbox AS inbox SET
        claimed_batch_id   = $2,
        claimed_by         = $3,
        claimed_at         = now(),
        claimed_generation = inbox.notify_generation,
        attempts           = inbox.attempts + 1
      WHERE (inbox.domain, inbox.thread_id) IN (
        SELECT domain, thread_id FROM memory_writer_inbox
        WHERE domain = $1 AND claimed_batch_id IS NULL
          AND last_notified_at <= now() - ($4::int * interval '1 millisecond')
          AND (not_before IS NULL OR not_before <= now())
        ORDER BY first_notified_at
        FOR UPDATE SKIP LOCKED
      )
      RETURNING inbox.thread_id, inbox.notify_count, inbox.attempts, inbox.postpone_count, inbox.first_notified_at, inbox.last_notified_at`,
    [domain, batchId, ownerId, Math.max(0, Math.floor(settleMs))]);

    return rows.map(row => ({
      threadId:        String(row.thread_id),
      notifyCount:     Number(row.notify_count),
      attempts:        Number(row.attempts),
      postponeCount:   Number(row.postpone_count ?? 0),
      firstNotifiedAt: new Date(row.first_notified_at),
      lastNotifiedAt:  new Date(row.last_notified_at),
    }));
  }

  /**
   * Finish a batch. Two statements on purpose: the DELETE removes rows whose
   * generation is unchanged; the follow-up UPDATE runs with a fresh snapshot,
   * so any row a concurrent notify bumped (even one that raced the DELETE)
   * is still owned by this batch and is handed back to the queue.
   */
  async ack(batchId: string): Promise<InboxAckOutcome> {
    const completed = await this.database.query<any>(`DELETE FROM memory_writer_inbox
      WHERE claimed_batch_id = $1 AND notify_generation = claimed_generation
      RETURNING thread_id`, [batchId]);
    const requeued = await this.releaseBatchRows(batchId, null, 0, true);

    return { completed: completed.length, requeued };
  }

  /**
   * Hand claimed threads back unprocessed, eligible again after delayMs. Only
   * rows still owned by this batch and below maxAttempts are released; the
   * rest stay claimed and are finished by ack. Returns released thread ids.
   */
  async defer(batchId: string, threadIds: readonly string[], delayMs: number, maxAttempts: number): Promise<string[]> {
    if (!threadIds.length) return [];
    const rows = await this.database.query<any>(`UPDATE memory_writer_inbox SET
        claimed_batch_id = NULL, claimed_by = NULL, claimed_at = NULL, claimed_generation = NULL,
        not_before = now() + ($3::int * interval '1 millisecond')
      WHERE claimed_batch_id = $1 AND thread_id = ANY($2::text[]) AND attempts < $4
      RETURNING thread_id`, [batchId, [...threadIds], Math.max(0, Math.floor(delayMs)), maxAttempts]);

    return rows.map(row => String(row.thread_id));
  }

  /** Give a whole batch back (writer failed mid-batch). Attempts are kept for diagnostics. */
  async release(batchId: string): Promise<number> {
    return this.releaseBatchRows(batchId, null, 0, false);
  }

  /**
   * Hand specific claimed threads back (one thread failed; the rest of the
   * batch is acked). Attempts are kept so a thread that keeps failing can be
   * parked by the caller. Returns the number of rows released.
   */
  async releaseThreads(batchId: string, threadIds: readonly string[]): Promise<number> {
    if (!threadIds.length) return 0;

    return this.releaseBatchRows(batchId, threadIds, 0, false);
  }

  /**
   * Hand claimed threads back, eligible again only after delayMs, whatever
   * their attempts (a thread with no readable material yet is never acked).
   * A postpone is not a failure: the claim's attempt is given back and
   * postpone_count grows instead (the caller's backoff reads it), so a later
   * transient failure still gets the full retry budget. Only rows whose
   * generation did not move while claimed are delayed; a row re-notified
   * mid-batch stays claimed so ack() requeues it with no delay. A new turn on
   * the thread clears the delay and the count (notify).
   */
  async postpone(batchId: string, threadIds: readonly string[], delayMs: number): Promise<number> {
    if (!threadIds.length) return 0;
    const rows = await this.database.query<any>(`UPDATE memory_writer_inbox SET
        claimed_batch_id = NULL, claimed_by = NULL, claimed_at = NULL, claimed_generation = NULL,
        attempts       = GREATEST(0, attempts - 1),
        postpone_count = postpone_count + 1,
        not_before     = now() + ($3::int * interval '1 millisecond')
      WHERE claimed_batch_id = $1 AND thread_id = ANY($2::text[]) AND notify_generation = claimed_generation
      RETURNING thread_id`, [batchId, [...threadIds], Math.max(1, Math.floor(delayMs))]);

    return rows.length;
  }

  /**
   * Hand claimed threads back unreviewed because the writer itself is failing
   * (its model runs fail, whatever the thread), eligible again after delayMs.
   * Not the thread's failure and not a no-material postpone: the claim's
   * attempt is given back and postpone_count is untouched, so an outage never
   * parks a thread (acks it unreviewed) or speeds up its no-material
   * abandonment. Same generation guard as postpone().
   */
  async returnUncounted(batchId: string, threadIds: readonly string[], delayMs: number): Promise<number> {
    if (!threadIds.length) return 0;
    const rows = await this.database.query<any>(`UPDATE memory_writer_inbox SET
        claimed_batch_id = NULL, claimed_by = NULL, claimed_at = NULL, claimed_generation = NULL,
        attempts       = GREATEST(0, attempts - 1),
        not_before     = now() + ($3::int * interval '1 millisecond')
      WHERE claimed_batch_id = $1 AND thread_id = ANY($2::text[]) AND notify_generation = claimed_generation
      RETURNING thread_id`, [batchId, [...threadIds], Math.max(1, Math.floor(delayMs))]);

    return rows.length;
  }

  /**
   * Milliseconds until the domain's next unclaimed row that is not eligible
   * yet (still settling or postponed) becomes eligible, by the DB clock; null
   * when there is none. Rows eligible right now are left to the running drain.
   */
  async nextEligibleInMs(domain: MemoryDomain, settleMs: number): Promise<number | null> {
    const rows = await this.database.query<any>(`SELECT
        (EXTRACT(EPOCH FROM (min(due) - now())) * 1000)::bigint AS next_eligible_in_ms
      FROM (
        SELECT GREATEST(last_notified_at + ($2::int * interval '1 millisecond'), COALESCE(not_before, last_notified_at)) AS due
          FROM memory_writer_inbox
         WHERE domain = $1 AND claimed_batch_id IS NULL
      ) pending
      WHERE due > now()`, [domain, Math.max(0, Math.floor(settleMs))]);
    const value = rows[0]?.next_eligible_in_ms;

    return value == null ? null : Math.max(0, Number(value));
  }

  /** Release claims left by another process (crash/restart) and claims older than the lease. */
  async reclaimStale(currentOwnerId: string, leaseMs: number): Promise<{ domain: MemoryDomain; threadId: string }[]> {
    const rows = await this.database.query<any>(`UPDATE memory_writer_inbox SET
        claimed_batch_id = NULL, claimed_by = NULL, claimed_at = NULL, claimed_generation = NULL
      WHERE claimed_batch_id IS NOT NULL
        AND (claimed_by <> $1 OR claimed_at <= now() - ($2::int * interval '1 millisecond'))
      RETURNING domain, thread_id`, [currentOwnerId, Math.max(0, Math.floor(leaseMs))]);

    return rows.map(row => ({ domain: row.domain as MemoryDomain, threadId: String(row.thread_id) }));
  }

  async counts(settleMs: number): Promise<InboxDomainCounts[]> {
    const rows = await this.database.query<any>(`SELECT domain,
        count(*) FILTER (WHERE claimed_batch_id IS NULL)::int AS pending,
        count(*) FILTER (WHERE claimed_batch_id IS NULL
          AND last_notified_at <= now() - ($1::int * interval '1 millisecond')
          AND (not_before IS NULL OR not_before <= now()))::int AS eligible,
        count(*) FILTER (WHERE claimed_batch_id IS NOT NULL)::int AS claimed,
        (EXTRACT(EPOCH FROM (now() - min(first_notified_at) FILTER (WHERE claimed_batch_id IS NULL))) * 1000)::bigint AS oldest_pending_age_ms,
        (EXTRACT(EPOCH FROM (min(GREATEST(
          last_notified_at + ($1::int * interval '1 millisecond'), COALESCE(not_before, last_notified_at)
        )) FILTER (WHERE claimed_batch_id IS NULL) - now())) * 1000)::bigint AS next_eligible_in_ms
      FROM memory_writer_inbox GROUP BY domain`, [Math.max(0, Math.floor(settleMs))]);

    return rows.map(row => ({
      domain:             row.domain as MemoryDomain,
      pending:            Number(row.pending),
      eligible:           Number(row.eligible),
      claimed:            Number(row.claimed),
      oldestPendingAgeMs: row.oldest_pending_age_ms == null ? null : Number(row.oldest_pending_age_ms),
      nextEligibleInMs:   row.next_eligible_in_ms == null ? null : Math.max(0, Number(row.next_eligible_in_ms)),
    }));
  }

  private async releaseBatchRows(batchId: string, threadIds: readonly string[] | null, delayMs: number, resetAttempts: boolean): Promise<number> {
    const rows = await this.database.query<any>(`UPDATE memory_writer_inbox SET
        claimed_batch_id = NULL, claimed_by = NULL, claimed_at = NULL, claimed_generation = NULL,
        attempts = CASE WHEN $4::boolean THEN 0 ELSE attempts END,
        postpone_count = CASE WHEN $4::boolean THEN 0 ELSE postpone_count END,
        not_before = CASE WHEN $3::int > 0 THEN now() + ($3::int * interval '1 millisecond') ELSE not_before END
      WHERE claimed_batch_id = $1 AND ($2::text[] IS NULL OR thread_id = ANY($2::text[]))
      RETURNING thread_id`, [batchId, threadIds ? [...threadIds] : null, Math.max(0, Math.floor(delayMs)), resetAttempts]);

    return rows.length;
  }
}
