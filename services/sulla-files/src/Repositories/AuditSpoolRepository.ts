// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import type pg from 'pg';

export interface AuditSpoolRow {
  id:string | number;
  event:any;
  created_at:Date | string;
  attempt_count:number;
  next_attempt_at:Date | string;
  status:'pending' | 'quarantined';
  last_error?:string | null;
}
export interface AuditSpoolFailure { id:string | number; message:string; retryable:boolean }
export interface AuditSpoolRetryPolicy { maxAttempts:number; initialDelaySeconds:number; maxDelaySeconds:number }
export interface AuditLogFileRow { id:string; current_version_id:string | null }

/**
 * The audit retry spool and the Logs-collection rows FileAuditWriter appends to. Reads before
 * the delivery transaction go through the pool given to the constructor; the re-checks inside
 * the transaction take the transaction's client.
 */
export class AuditSpoolRepository {
  constructor(private readonly db:Pick<pg.Pool, 'query'>) {}

  /** Spools one validated service audit event for delivery. */
  async enqueue(event:unknown):Promise<void> {
    await this.db.query('INSERT INTO files_audit_spool(event) VALUES($1)', [event]);
  }

  /** The oldest due event per audit-log path; a backoff row holds later events for its chain. */
  async nextPending():Promise<AuditSpoolRow | undefined> {
    return (await this.pendingBatch(1))[0];
  }

  /** A bounded, ordered snapshot of due rows, preserving per-file order across retries. */
  async pendingBatch(limit = 100):Promise<AuditSpoolRow[]> {
    return (await this.db.query(`SELECT spool.* FROM files_audit_spool spool
      WHERE spool.status='pending' AND spool.next_attempt_at <= NOW()
        AND NOT EXISTS (
          SELECT 1 FROM files_audit_spool earlier
          WHERE earlier.status='pending' AND earlier.id < spool.id
            AND earlier.event->>'subjectKind' IS NOT DISTINCT FROM spool.event->>'subjectKind'
            AND earlier.event->>'subjectId' IS NOT DISTINCT FROM spool.event->>'subjectId'
            AND earlier.next_attempt_at > NOW()
        )
      ORDER BY spool.id LIMIT $1`, [limit])).rows;
  }

  /** Locks only rows still pending; the caller checks that every selected ID is present. */
  async lockPendingBatch(client:pg.PoolClient, ids:Array<string | number>):Promise<AuditSpoolRow[]> {
    if (!ids.length) return [];
    return (await client.query(`SELECT * FROM files_audit_spool
      WHERE id=ANY($1::bigint[]) AND status='pending' AND next_attempt_at <= NOW()
      ORDER BY id FOR UPDATE`, [ids])).rows;
  }

  async findLogsCollectionId():Promise<string | undefined> {
    return (await this.db.query("SELECT id FROM collections WHERE system_area='logs'")).rows[0]?.id;
  }

  async findLogFile(collectionId:string, path:string):Promise<AuditLogFileRow | undefined> {
    return (await this.db.query('SELECT id,current_version_id FROM files WHERE collection_id=$1 AND path=$2', [collectionId, path])).rows[0];
  }

  /** Atomically records a group of isolated failures and schedules or quarantines each row. */
  async recordFailures(failures:AuditSpoolFailure[], policy:AuditSpoolRetryPolicy):Promise<void> {
    await this.updateFailures(this.db, failures, policy);
  }

  async recordFailuresInTransaction(client:pg.PoolClient, failures:AuditSpoolFailure[], policy:AuditSpoolRetryPolicy):Promise<void> {
    await this.updateFailures(client, failures, policy);
  }

  private async updateFailures(client:Pick<pg.PoolClient, 'query'>, failures:AuditSpoolFailure[], policy:AuditSpoolRetryPolicy):Promise<void> {
    if (!failures.length) return;
    const payload = JSON.stringify(failures.map(failure => ({ id:String(failure.id), message:failure.message, retryable:failure.retryable })));
    await client.query(`UPDATE files_audit_spool AS spool
      SET attempt_count=spool.attempt_count+1,
          last_error=failure.message,
          status=CASE WHEN failure.retryable AND spool.attempt_count+1 < $2 THEN 'pending' ELSE 'quarantined' END,
          next_attempt_at=CASE WHEN failure.retryable AND spool.attempt_count+1 < $2
            THEN NOW() + (LEAST($4::numeric, $3::numeric * power(2::numeric, spool.attempt_count)) * INTERVAL '1 second')
            ELSE NOW() END,
          quarantined_at=CASE WHEN failure.retryable AND spool.attempt_count+1 < $2 THEN NULL ELSE NOW() END,
          quarantine_reason=CASE WHEN failure.retryable AND spool.attempt_count+1 < $2 THEN NULL ELSE failure.message END
      FROM jsonb_to_recordset($1::jsonb) AS failure(id bigint, message text, retryable boolean)
      WHERE spool.id=failure.id AND spool.status='pending'`, [payload, policy.maxAttempts, policy.initialDelaySeconds, policy.maxDelaySeconds]);
  }

  /** One delivery lock preserves ordering, including across multiple service instances. */
  async tryDeliveryLock(client:pg.PoolClient):Promise<boolean> {
    const lock = await client.query("SELECT pg_try_advisory_xact_lock(hashtextextended('files-audit-delivery',0)) locked");
    return Boolean(lock.rows[0]?.locked);
  }

  /** Locks the spool row; false when another delivery already removed it. */
  async lockPending(client:pg.PoolClient, id:string | number):Promise<boolean> {
    return Boolean((await client.query("SELECT id FROM files_audit_spool WHERE id=$1 AND status='pending' AND next_attempt_at <= NOW() FOR UPDATE", [id])).rowCount);
  }

  async lockLogFile(client:pg.PoolClient, collectionId:string, path:string):Promise<AuditLogFileRow | undefined> {
    return (await client.query('SELECT id,current_version_id FROM files WHERE collection_id=$1 AND path=$2 FOR UPDATE', [collectionId, path])).rows[0];
  }

  async deletePending(client:pg.PoolClient, id:string | number):Promise<void> {
    await client.query('DELETE FROM files_audit_spool WHERE id=$1', [id]);
  }

  async deletePendingBatch(client:pg.PoolClient, ids:Array<string | number>):Promise<void> {
    if (ids.length) await client.query('DELETE FROM files_audit_spool WHERE id=ANY($1::bigint[])', [ids]);
  }
}
