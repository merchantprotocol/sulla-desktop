// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import type { PoolClient } from 'pg';

import { postgresClient, type PostgresClient } from '../PostgresClient';

export interface TranscriptPartition {
  name:          string;
  lowerAt:       Date;
  upperAt:       Date;
  totalBytes:    number;
  detachPending: boolean;
}

export interface TranscriptLegacyDrainState {
  legacyExists:  boolean;
  legacyBytes:   number;
  status:        'pending' | 'copying' | 'done' | 'missing';
  cursorAt:      Date | null;
  cursorId:      string | null;
  copiedBytes:   number;
  copiedRows:    number;
}

export interface TranscriptLegacyCopyBatch {
  scannedRows:  number;
  copiedRows:   number;
  copiedBytes:  number;
}

export interface TranscriptStorageUsageRow {
  totalBytes:        number;
  rowCount:          number;
  lastPruneAt:       string | null;
  lastReturnedBytes: number;
}

/** Everything a single retention run does, on one dedicated session that owns the cluster-wide run lock. */
export interface AgentTranscriptStorageSessionPort {
  listPartitions(): Promise<TranscriptPartition[]>;
  finalizePendingDetaches(): Promise<number>;
  dropOrphanPartitions(): Promise<number>;
  createPartition(lowerAt: Date, upperAt: Date): Promise<boolean>;
  moveLiveJobRowsForward(partition: TranscriptPartition, limit: number): Promise<number>;
  hasLiveJobRows(partition: TranscriptPartition): Promise<boolean>;
  dropPartition(partition: TranscriptPartition): Promise<{ rows: number; bytes: number }>;
  deleteRowsOlderThan(horizonDays: number, limit: number): Promise<number>;
  readLegacyDrain(): Promise<TranscriptLegacyDrainState>;
  copyLegacyBatch(input: { horizonDays: number; limit: number; minRetentionAt: Date }): Promise<TranscriptLegacyCopyBatch>;
  dropLegacy(): Promise<number>;
  recordPruneOutcome(rule: string, returnedBytes: number): Promise<void>;
}

/**
 * One dedicated Postgres session for a retention run. Every statement runs
 * with a short lock_timeout so a writer never waits behind retention for more
 * than about a second, and a statement_timeout so a slow database fails the
 * step (retried next run) instead of hanging the run.
 */
export class AgentTranscriptStorageSession implements AgentTranscriptStorageSessionPort {
  static readonly TABLE = 'agent_transcript_messages';
  static readonly LEGACY_TABLE = 'agent_transcript_messages_legacy';
  static readonly PARTITION_PREFIX = 'agent_transcript_messages_p';
  static readonly LOCK_TIMEOUT = '1s';
  static readonly STATEMENT_TIMEOUT = '30s';
  /** DETACH CONCURRENTLY waits for older readers without blocking writers; give it longer. */
  static readonly DETACH_STATEMENT_TIMEOUT = '120s';
  private static readonly LIVE_TASK_STATUSES = ['queued', 'running', 'parked'];
  private static readonly COLUMNS = 'id, thread_id, file_identity, source_offset, line_sha256, event_at, event_type, role, job_id, task_index, agent_id, model, provider, raw_event, raw_line, raw_event_error, ingested_at, storage_bytes, tags';

  constructor(private readonly client: PoolClient) {}

  async configure(): Promise<void> {
    await this.client.query(`SET lock_timeout = '${ AgentTranscriptStorageSession.LOCK_TIMEOUT }'`);
    await this.client.query(`SET statement_timeout = '${ AgentTranscriptStorageSession.STATEMENT_TIMEOUT }'`);
  }

  async tryLock(): Promise<boolean> {
    const { rows: [row] } = await this.client.query<{ locked: boolean }>(
      `SELECT pg_try_advisory_lock(hashtextextended('agent_transcript_messages.retention_run', 0)) AS locked`,
    );
    return row?.locked === true;
  }

  async unlockAndReset(): Promise<void> {
    await this.client.query(`SELECT pg_advisory_unlock(hashtextextended('agent_transcript_messages.retention_run', 0))`);
    await this.client.query('RESET ALL');
  }

  async isPartitioned(): Promise<boolean> {
    const { rows: [row] } = await this.client.query<{ relkind: string | null }>(
      `SELECT (SELECT relkind::text FROM pg_class WHERE oid = to_regclass($1)) AS relkind`,
      [AgentTranscriptStorageSession.TABLE],
    );
    return row?.relkind === 'p';
  }

  async listPartitions(): Promise<TranscriptPartition[]> {
    const { rows } = await this.client.query<{ name: string; lower_at: Date; upper_at: Date; total_bytes: string; detach_pending: boolean }>(`
      SELECT child.relname AS name,
             substring(pg_get_expr(child.relpartbound, child.oid) FROM $$FROM \\('([^']+)'\\)$$)::timestamptz AS lower_at,
             substring(pg_get_expr(child.relpartbound, child.oid) FROM $$TO \\('([^']+)'\\)$$)::timestamptz AS upper_at,
             pg_total_relation_size(child.oid)::text AS total_bytes,
             inherits.inhdetachpending AS detach_pending
      FROM pg_inherits AS inherits
      JOIN pg_class AS child ON child.oid = inherits.inhrelid
      WHERE inherits.inhparent = to_regclass($1)
      ORDER BY lower_at
    `, [AgentTranscriptStorageSession.TABLE]);
    return rows
      .filter(row => row.lower_at && row.upper_at)
      .map(row => ({
        name:          row.name,
        lowerAt:       new Date(row.lower_at),
        upperAt:       new Date(row.upper_at),
        totalBytes:    Number(row.total_bytes),
        detachPending: row.detach_pending,
      }));
  }

  /** A DETACH CONCURRENTLY cut short (restart, timeout) leaves the partition pending; finish and drop it. */
  async finalizePendingDetaches(): Promise<number> {
    let returned = 0;
    for (const partition of (await this.listPartitions()).filter(item => item.detachPending)) {
      await this.client.query(`ALTER TABLE ${ AgentTranscriptStorageSession.TABLE } DETACH PARTITION ${ this.ident(partition.name) } FINALIZE`);
      returned += await this.dropDetached(partition.name);
    }
    return returned;
  }

  /** Drops partition tables left detached by a run that died between DETACH and DROP. */
  async dropOrphanPartitions(): Promise<number> {
    const { rows } = await this.client.query<{ name: string }>(`
      SELECT relname AS name FROM pg_class AS candidate
      WHERE candidate.relkind = 'r'
        AND candidate.relnamespace = 'public'::regnamespace
        AND candidate.relname LIKE $1
        AND NOT EXISTS (SELECT 1 FROM pg_inherits WHERE inhrelid = candidate.oid)
    `, [`${ AgentTranscriptStorageSession.PARTITION_PREFIX }%`]);
    let returned = 0;
    for (const row of rows) {
      if (!/^agent_transcript_messages_p\d{12}$/.test(row.name)) continue;
      returned += await this.dropDetached(row.name);
    }
    return returned;
  }

  /**
   * Creates and attaches one empty partition. ATTACH takes only SHARE UPDATE
   * EXCLUSIVE on the parent (CREATE TABLE ... PARTITION OF would take ACCESS
   * EXCLUSIVE), and the matching CHECK skips the validation scan.
   */
  async createPartition(lowerAt: Date, upperAt: Date): Promise<boolean> {
    const name = this.partitionName(lowerAt);
    const lower = lowerAt.toISOString();
    const upper = upperAt.toISOString();
    try {
      await this.client.query('BEGIN');
      await this.client.query(`CREATE TABLE IF NOT EXISTS ${ this.ident(name) } (LIKE ${ AgentTranscriptStorageSession.TABLE } INCLUDING DEFAULTS INCLUDING STORAGE)`);
      await this.client.query(`ALTER TABLE ${ this.ident(name) } ADD CONSTRAINT ${ this.ident(`${ name }_bounds`) } CHECK (retention_at >= '${ lower }'::timestamptz AND retention_at < '${ upper }'::timestamptz)`);
      await this.client.query(`ALTER TABLE ${ AgentTranscriptStorageSession.TABLE } ATTACH PARTITION ${ this.ident(name) } FOR VALUES FROM ('${ lower }') TO ('${ upper }')`);
      await this.client.query('COMMIT');
      return true;
    } catch (error) {
      await this.client.query('ROLLBACK');
      throw error;
    }
  }

  /** Moves rows of queued/running/parked jobs into the current partition so their old partition can be dropped. */
  async moveLiveJobRowsForward(partition: TranscriptPartition, limit: number): Promise<number> {
    const result = await this.client.query(`
      UPDATE ${ AgentTranscriptStorageSession.TABLE } AS message
      SET retention_at = now()
      WHERE message.retention_at >= $1 AND message.retention_at < $2
        AND message.id IN (
          SELECT candidate.id FROM ${ this.ident(partition.name) } AS candidate
          WHERE candidate.job_id IN (SELECT job_id FROM agent_job_tasks WHERE task_status = ANY($3::text[]))
          LIMIT $4
          FOR UPDATE SKIP LOCKED
        )
    `, [partition.lowerAt.toISOString(), partition.upperAt.toISOString(), AgentTranscriptStorageSession.LIVE_TASK_STATUSES, limit]);
    return result.rowCount ?? 0;
  }

  async hasLiveJobRows(partition: TranscriptPartition): Promise<boolean> {
    const { rows: [row] } = await this.client.query<{ present: boolean }>(`
      SELECT EXISTS (
        SELECT 1 FROM ${ this.ident(partition.name) }
        WHERE job_id IN (SELECT job_id FROM agent_job_tasks WHERE task_status = ANY($1::text[]))
      ) AS present
    `, [AgentTranscriptStorageSession.LIVE_TASK_STATUSES]);
    return row?.present === true;
  }

  /** Removes a whole partition: its files go straight back to the disk. */
  async dropPartition(partition: TranscriptPartition): Promise<{ rows: number; bytes: number }> {
    const { rows: [totals] } = await this.client.query<{ row_count: string; storage_bytes: string }>(
      `SELECT count(*)::text AS row_count, COALESCE(sum(storage_bytes), 0)::text AS storage_bytes FROM ${ this.ident(partition.name) }`,
    );
    await this.client.query(`SET statement_timeout = '${ AgentTranscriptStorageSession.DETACH_STATEMENT_TIMEOUT }'`);
    try {
      await this.client.query(`ALTER TABLE ${ AgentTranscriptStorageSession.TABLE } DETACH PARTITION ${ this.ident(partition.name) } CONCURRENTLY`);
    } finally {
      await this.client.query(`SET statement_timeout = '${ AgentTranscriptStorageSession.STATEMENT_TIMEOUT }'`);
    }
    const bytes = await this.dropDetached(partition.name);
    await this.recordDelta(-Number(totals.storage_bytes), -Number(totals.row_count));
    return { rows: Number(totals.row_count), bytes };
  }

  /** The age rule by event time inside the boundary partition (whole old partitions are dropped instead). */
  async deleteRowsOlderThan(horizonDays: number, limit: number): Promise<number> {
    try {
      await this.client.query('BEGIN');
      await this.lockShared();
      const result = await this.client.query<{ storage_bytes: string }>(`
        DELETE FROM ${ AgentTranscriptStorageSession.TABLE }
        WHERE (id, retention_at) IN (
          SELECT id, retention_at FROM ${ AgentTranscriptStorageSession.TABLE }
          WHERE COALESCE(event_at, ingested_at) < now() - ($1::integer * interval '1 day')
          ORDER BY COALESCE(event_at, ingested_at), id
          LIMIT $2
          FOR UPDATE SKIP LOCKED
        )
        RETURNING storage_bytes::text AS storage_bytes
      `, [horizonDays, limit]);
      const rows = result.rowCount ?? result.rows.length;
      const bytes = result.rows.reduce((sum, row) => sum + Number(row.storage_bytes), 0);
      await this.recordDelta(-bytes, -rows);
      await this.client.query('COMMIT');
      return rows;
    } catch (error) {
      await this.client.query('ROLLBACK');
      throw error;
    }
  }

  async readLegacyDrain(): Promise<TranscriptLegacyDrainState> {
    const { rows: [row] } = await this.client.query<{
      legacy_bytes: string | null; status: string | null; cursor_at: Date | null; cursor_id: string | null;
      copied_bytes: string | null; copied_rows: string | null;
    }>(`
      SELECT CASE WHEN to_regclass($1) IS NULL THEN NULL ELSE pg_total_relation_size(to_regclass($1))::text END AS legacy_bytes,
             drain.status, drain.cursor_at, drain.cursor_id::text AS cursor_id,
             drain.copied_bytes::text AS copied_bytes, drain.copied_rows::text AS copied_rows
      FROM (SELECT 1) AS one
      LEFT JOIN agent_transcript_legacy_drain AS drain ON drain.singleton_id = 1
    `, [AgentTranscriptStorageSession.LEGACY_TABLE]);
    return {
      legacyExists: row?.legacy_bytes !== null && row?.legacy_bytes !== undefined,
      legacyBytes:  Number(row?.legacy_bytes ?? 0),
      status:       (row?.status as TranscriptLegacyDrainState['status'] | null) ?? 'missing',
      cursorAt:     row?.cursor_at ? new Date(row.cursor_at) : null,
      cursorId:     row?.cursor_id ?? null,
      copiedBytes:  Number(row?.copied_bytes ?? 0),
      copiedRows:   Number(row?.copied_rows ?? 0),
    };
  }

  /**
   * Copies the next newest legacy rows (by event time) into the partitioned
   * table and advances the cursor in the same transaction, so a crash or DB
   * restart resumes exactly where the last committed batch ended.
   */
  async copyLegacyBatch(input: { horizonDays: number; limit: number; minRetentionAt: Date }): Promise<TranscriptLegacyCopyBatch> {
    const columns = AgentTranscriptStorageSession.COLUMNS;
    const legacyColumns = columns.split(', ').map(column => `legacy.${ column }`).join(', ');
    try {
      await this.client.query('BEGIN');
      await this.lockShared();
      const { rows: [result] } = await this.client.query<{ scanned: string; copied: string; copied_bytes: string; last_at: Date | null; last_id: string | null }>(`
        WITH drain AS (
          SELECT cursor_at, cursor_id FROM agent_transcript_legacy_drain WHERE singleton_id = 1 FOR UPDATE
        ), batch AS (
          SELECT ${ legacyColumns }, COALESCE(legacy.event_at, legacy.ingested_at) AS sort_at
          FROM ${ AgentTranscriptStorageSession.LEGACY_TABLE } AS legacy, drain
          WHERE COALESCE(legacy.event_at, legacy.ingested_at) >= now() - ($1::integer * interval '1 day')
            AND (drain.cursor_at IS NULL OR (COALESCE(legacy.event_at, legacy.ingested_at), legacy.id) < (drain.cursor_at, drain.cursor_id))
          ORDER BY COALESCE(legacy.event_at, legacy.ingested_at) DESC, legacy.id DESC
          LIMIT $2
        ), copied AS (
          INSERT INTO ${ AgentTranscriptStorageSession.TABLE } (${ columns }, retention_at)
          SELECT ${ columns }, LEAST(now(), GREATEST(batch.ingested_at, $3::timestamptz))
          FROM batch
          WHERE NOT EXISTS (
            SELECT 1 FROM ${ AgentTranscriptStorageSession.TABLE } AS existing
            WHERE existing.thread_id = batch.thread_id AND existing.line_sha256 = batch.line_sha256
          )
          RETURNING storage_bytes
        ), last_row AS (
          SELECT sort_at, id FROM batch ORDER BY sort_at, id LIMIT 1
        )
        SELECT (SELECT count(*) FROM batch)::text AS scanned,
               (SELECT count(*) FROM copied)::text AS copied,
               (SELECT COALESCE(sum(storage_bytes), 0) FROM copied)::text AS copied_bytes,
               (SELECT sort_at FROM last_row) AS last_at,
               (SELECT id::text FROM last_row) AS last_id
      `, [input.horizonDays, input.limit, input.minRetentionAt.toISOString()]);
      const scannedRows = Number(result.scanned);
      const copiedRows = Number(result.copied);
      const copiedBytes = Number(result.copied_bytes);
      await this.client.query(`
        UPDATE agent_transcript_legacy_drain
        SET status = 'copying',
            cursor_at = COALESCE($1::timestamptz, cursor_at),
            cursor_id = COALESCE($2::bigint, cursor_id),
            copied_rows = copied_rows + $3,
            copied_bytes = copied_bytes + $4
        WHERE singleton_id = 1
      `, [result.last_at ? new Date(result.last_at).toISOString() : null, result.last_id, copiedRows, copiedBytes]);
      await this.recordDelta(copiedBytes, copiedRows);
      await this.client.query('COMMIT');
      return { scannedRows, copiedRows, copiedBytes };
    } catch (error) {
      await this.client.query('ROLLBACK');
      throw error;
    }
  }

  /** Drops the pre-partitioning table once the rows worth keeping are copied. Returns the bytes handed back. */
  async dropLegacy(): Promise<number> {
    const state = await this.readLegacyDrain();
    if (state.legacyExists) await this.client.query(`DROP TABLE IF EXISTS ${ AgentTranscriptStorageSession.LEGACY_TABLE }`);
    await this.client.query(`UPDATE agent_transcript_legacy_drain SET status = 'done', finished_at = now() WHERE singleton_id = 1`);
    return state.legacyBytes;
  }

  async recordPruneOutcome(rule: string, returnedBytes: number): Promise<void> {
    await this.client.query(`
      UPDATE agent_transcript_storage_state
      SET last_prune_at = now(), last_returned_bytes = $2, last_prune_rule = $1
      WHERE singleton_id = 1
    `, [rule, Math.max(0, Math.round(returnedBytes))]);
  }

  private async dropDetached(name: string): Promise<number> {
    const { rows: [row] } = await this.client.query<{ bytes: string | null }>(
      `SELECT CASE WHEN to_regclass($1) IS NULL THEN '0' ELSE pg_total_relation_size(to_regclass($1))::text END AS bytes`,
      [name],
    );
    await this.client.query(`DROP TABLE IF EXISTS ${ this.ident(name) }`);
    return Number(row?.bytes ?? 0);
  }

  private async lockShared(): Promise<void> {
    // Same shared key the writers take (AgentTranscriptRepository); compatible with every append.
    await this.client.query(`SELECT pg_advisory_xact_lock_shared(hashtextextended('agent_transcript_storage_state.prune', 0))`);
  }

  private async recordDelta(bytes: number, rows: number): Promise<void> {
    if (bytes === 0 && rows === 0) return;
    await this.client.query('INSERT INTO agent_transcript_storage_deltas (delta_bytes, delta_rows) VALUES ($1, $2)', [bytes, rows]);
  }

  private partitionName(lowerAt: Date): string {
    const iso = lowerAt.toISOString();
    return `${ AgentTranscriptStorageSession.PARTITION_PREFIX }${ iso.slice(0, 4) }${ iso.slice(5, 7) }${ iso.slice(8, 10) }${ iso.slice(11, 13) }${ iso.slice(14, 16) }`;
  }

  private ident(name: string): string {
    return `"${ name.replace(/"/g, '""') }"`;
  }
}

/** Opens retention sessions and serves the read-only usage readout. */
export class AgentTranscriptPartitionRepository {
  constructor(private readonly database: Pick<PostgresClient, 'getClient' | 'query'> = postgresClient) {}

  /**
   * Runs `work` on a dedicated session holding the cluster-wide retention
   * lock. Returns null without running when another process holds it.
   */
  async withRunSession<T>(work: (session: AgentTranscriptStorageSession) => Promise<T>): Promise<T | null> {
    const client = await this.database.getClient();
    const session = new AgentTranscriptStorageSession(client);
    let broken = false;
    try {
      await session.configure();
      if (!await session.tryLock()) {
        await client.query('RESET ALL');
        return null;
      }
      try {
        if (!await session.isPartitioned()) return null;
        return await work(session);
      } finally {
        await session.unlockAndReset();
      }
    } catch (error) {
      broken = true;
      throw error;
    } finally {
      // A failed session may still hold the advisory lock; destroy it rather than return it to the pool.
      client.release(broken);
    }
  }

  async readUsage(): Promise<TranscriptStorageUsageRow> {
    const [row] = await this.database.query<{
      total_bytes: string; row_count: string; last_prune_at: Date | null; last_returned_bytes: string | null;
    }>(`
      SELECT (
               (SELECT COALESCE(sum(pg_total_relation_size(tree.relid)), 0) FROM pg_partition_tree('agent_transcript_messages') AS tree)
               + CASE WHEN to_regclass('agent_transcript_messages_legacy') IS NULL THEN 0
                      ELSE pg_total_relation_size(to_regclass('agent_transcript_messages_legacy')) END
             )::text AS total_bytes,
             GREATEST(0, COALESCE(state.live_rows, 0)
               + (SELECT COALESCE(sum(delta_rows), 0) FROM agent_transcript_storage_deltas)
               + CASE WHEN to_regclass('agent_transcript_messages_legacy') IS NULL THEN 0
                      ELSE GREATEST(0, (SELECT reltuples FROM pg_class WHERE oid = to_regclass('agent_transcript_messages_legacy')))::bigint END
             )::text AS row_count,
             state.last_prune_at,
             state.last_returned_bytes::text AS last_returned_bytes
      FROM (SELECT 1) AS one
      LEFT JOIN agent_transcript_storage_state AS state ON state.singleton_id = 1
    `);
    return {
      totalBytes:        Number(row?.total_bytes ?? 0),
      rowCount:          Number(row?.row_count ?? 0),
      lastPruneAt:       row?.last_prune_at ? new Date(row.last_prune_at).toISOString() : null,
      lastReturnedBytes: Number(row?.last_returned_bytes ?? 0),
    };
  }
}
