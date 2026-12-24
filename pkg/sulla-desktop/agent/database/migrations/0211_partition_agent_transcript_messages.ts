// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { setTimeout as delay } from 'node:timers/promises';
import type { PoolClient } from 'pg';

import { MigrationDeferred } from './MigrationDeferred';

type Client = Pick<PoolClient, 'query'>;

interface IndexDefinition {
  name:       string;
  definition: string;
  valid:      boolean;
}

/**
 * Makes agent_transcript_messages a RANGE-partitioned table on a new
 * `retention_at` column (default now()), so retention can DETACH + DROP whole
 * old partitions and hand their files straight back to the VM disk.
 *
 * The swap is metadata-only and takes about a second: the existing table is
 * renamed to agent_transcript_messages_legacy (its indexes get a `_legacy`
 * suffix), and an empty partitioned table takes over the name, the id
 * sequence and every index definition. Nothing is copied here, so the
 * migration needs no free disk and never holds startup on a 6 GB table.
 * AgentTranscriptRetentionRun later copies only the newest rows that fit under
 * the cap, in small resumable batches, and then drops the legacy table.
 *
 * A partitioned table cannot keep the global UNIQUE (thread_id, line_sha256);
 * it becomes a plain index, and the writer dedupes under a per-thread lock.
 *
 * Down rebuilds one plain table with the original unique index (rows are
 * merged back into the legacy table when it still exists).
 *
 * When writers keep the swap lock busy for every attempt, `up` is deferred,
 * not failed: the app boots on the plain table (retention skips partition
 * work while the table is not partitioned), no ledger row is written, and
 * the next start tries again.
 */
export class PartitionAgentTranscriptMessagesMigration {
  static readonly TABLE = 'agent_transcript_messages';
  static readonly LEGACY_TABLE = 'agent_transcript_messages_legacy';
  static readonly SEQUENCE = 'agent_transcript_messages_id_seq';
  static readonly DEDUPE_INDEX = 'idx_agent_transcript_thread_line_sha256';
  static readonly RETENTION_INDEX = 'idx_agent_transcript_retention_at';
  /** Initial partition width; AgentTranscriptPartitionPlanner picks later widths from the cap. */
  static readonly INITIAL_PARTITION_HOURS = 6;
  static readonly INITIAL_PAST_DAYS = 8;
  static readonly INITIAL_AHEAD_HOURS = 48;
  private static readonly LOCK_WAIT_MS = 15 * 60_000;
  private static readonly LOCK_POLL_MS = 250;
  private static readonly SWAP_ATTEMPTS = 40;
  /** The deferred path's small idempotent DDL; a few tries, so a deferral never doubles the boot wait. */
  private static readonly SUPPORT_TABLE_ATTEMPTS = 3;
  private static readonly SWAP_LOCK_TIMEOUT = '1s';

  static up(client: Client): Promise<MigrationDeferred | undefined> {
    return new PartitionAgentTranscriptMessagesMigration(client).migrateUp();
  }

  static async down(client: Client): Promise<void> {
    const migration = new PartitionAgentTranscriptMessagesMigration(client);
    if (!await migration.acquireMigrationLock()) throw new Error('Timed out waiting for the agent_transcript_messages partition migration lock');
    try {
      const failure = await migration.withLockRetry(() => migration.swapOut());
      if (failure) throw failure;
    } finally {
      await migration.releaseMigrationLock();
    }
  }

  private static readonly MIGRATION_LOCK = "hashtextextended('agent_transcript_messages.partition_migration', 0)";

  private constructor(private readonly client: Client) {}

  private async migrateUp(): Promise<MigrationDeferred | undefined> {
    if (!await this.acquireMigrationLock()) {
      // The holder is migrating right now and makes the support tables itself.
      return this.defer('another start held the partition migration lock for the whole wait', false);
    }
    try {
      const failure = await this.withLockRetry(() => this.swapIn());
      if (!failure) return undefined;
      return this.defer(`writers kept the table lock busy for ${ PartitionAgentTranscriptMessagesMigration.SWAP_ATTEMPTS } attempts (${ (failure as { code?: string }).code ?? 'lock' })`);
    } finally {
      await this.releaseMigrationLock();
    }
  }

  /**
   * Boots on the plain table instead of failing: the support tables and
   * columns the usage readout reads are made on their own (idempotent), and
   * the ledger row is skipped so the swap runs again next start.
   */
  private async defer(reason: string, ensureSupportTables = true): Promise<MigrationDeferred> {
    console.warn(`[Migration 0211] Partitioning agent_transcript_messages deferred to the next start: ${ reason }. Transcripts keep working on the plain table; size-cap retention starts once the swap succeeds.`);
    if (!ensureSupportTables) return new MigrationDeferred(reason);
    const failure = await this.withLockRetry(() => this.ensureSupportTables(), PartitionAgentTranscriptMessagesMigration.SUPPORT_TABLE_ATTEMPTS);
    if (failure) console.warn(`[Migration 0211] Could not add the transcript storage support tables this start (${ (failure as { code?: string }).code ?? 'lock' }); retried next start.`);
    return new MigrationDeferred(reason);
  }

  private async acquireMigrationLock(): Promise<boolean> {
    const deadline = performance.now() + PartitionAgentTranscriptMessagesMigration.LOCK_WAIT_MS;
    for (;;) {
      const { rows: [result] } = await this.client.query<{ locked: boolean }>(`SELECT pg_catalog.pg_try_advisory_lock(${ PartitionAgentTranscriptMessagesMigration.MIGRATION_LOCK }) AS locked`);
      if (result.locked) return true;
      const remaining = deadline - performance.now();
      if (remaining <= 0) return false;
      await delay(Math.min(PartitionAgentTranscriptMessagesMigration.LOCK_POLL_MS, remaining));
    }
  }

  private async releaseMigrationLock(): Promise<void> {
    await this.client.query(`SELECT pg_catalog.pg_advisory_unlock(${ PartitionAgentTranscriptMessagesMigration.MIGRATION_LOCK })`);
  }

  /**
   * The swap needs a brief exclusive lock; a busy writer makes it retry instead
   * of queueing everyone behind it. Returns the last lock error once every
   * attempt is used up (the caller decides whether that is fatal); any other
   * error is thrown.
   */
  private async withLockRetry(step: () => Promise<void>, attempts = PartitionAgentTranscriptMessagesMigration.SWAP_ATTEMPTS): Promise<unknown> {
    for (let attempt = 1; ; attempt += 1) {
      await this.client.query('BEGIN');
      try {
        await this.client.query(`SET LOCAL lock_timeout = '${ PartitionAgentTranscriptMessagesMigration.SWAP_LOCK_TIMEOUT }'`);
        await step();
        await this.client.query('COMMIT');
        return null;
      } catch (error) {
        await this.client.query('ROLLBACK');
        const code = (error as { code?: string }).code;
        // 55P03 lock_not_available, 40P01 deadlock_detected.
        if (code !== '55P03' && code !== '40P01') throw error;
        if (attempt >= attempts) return error;
        await delay(500);
      }
    }
  }

  private async relkind(table: string): Promise<string | null> {
    const { rows: [row] } = await this.client.query<{ relkind: string }>(
      `SELECT relkind FROM pg_class WHERE oid = to_regclass($1)`,
      [table],
    );
    return row?.relkind ?? null;
  }

  /** Non-primary indexes; `valid` is false for a concurrent-build remnant, which is renamed but never copied. */
  private async indexDefinitions(table: string): Promise<IndexDefinition[]> {
    const { rows } = await this.client.query<{ name: string; definition: string; valid: boolean }>(`
      SELECT index_class.relname AS name, pg_get_indexdef(index_data.indexrelid) AS definition,
             index_data.indisvalid AND index_data.indisready AS valid
      FROM pg_index AS index_data
      JOIN pg_class AS index_class ON index_class.oid = index_data.indexrelid
      WHERE index_data.indrelid = to_regclass($1)
        AND NOT index_data.indisprimary
      ORDER BY index_class.relname
    `, [table]);
    return rows;
  }

  private legacyName(name: string): string {
    return `${ name.slice(0, 55) }_legacy`;
  }

  private async swapIn(): Promise<void> {
    const { TABLE, LEGACY_TABLE, SEQUENCE, DEDUPE_INDEX, RETENTION_INDEX } = PartitionAgentTranscriptMessagesMigration;
    const kind = await this.relkind(TABLE);
    if (kind === 'p') {
      // Already partitioned (a re-run after the ledger insert was lost).
      await this.ensureSupportTables();
      return;
    }
    if (kind !== 'r') throw new Error('agent_transcript_messages is missing; earlier transcript migrations have not run');
    if (await this.relkind(LEGACY_TABLE)) throw new Error('agent_transcript_messages_legacy already exists; refusing to overwrite it');

    const indexes = await this.indexDefinitions(TABLE);
    await this.client.query(`LOCK TABLE ${ TABLE } IN ACCESS EXCLUSIVE MODE`);
    for (const index of indexes) {
      await this.client.query(`ALTER INDEX ${ this.ident(index.name) } RENAME TO ${ this.ident(this.legacyName(index.name)) }`);
    }
    const { rows: [primaryKey] } = await this.client.query<{ name: string }>(
      `SELECT conname AS name FROM pg_constraint WHERE conrelid = to_regclass($1) AND contype = 'p'`,
      [TABLE],
    );
    if (primaryKey) await this.client.query(`ALTER TABLE ${ TABLE } RENAME CONSTRAINT ${ this.ident(primaryKey.name) } TO agent_transcript_messages_legacy_pkey`);
    await this.client.query(`ALTER TABLE ${ TABLE } RENAME TO ${ LEGACY_TABLE }`);
    await this.client.query(`ALTER SEQUENCE ${ SEQUENCE } OWNED BY NONE`);

    await this.client.query(`
      CREATE TABLE ${ TABLE } (
        id              BIGINT NOT NULL DEFAULT nextval('${ SEQUENCE }'::regclass),
        thread_id       TEXT NOT NULL,
        file_identity   TEXT NOT NULL,
        source_offset   BIGINT NOT NULL,
        line_sha256     TEXT NOT NULL,
        event_at        TIMESTAMPTZ,
        event_type      TEXT,
        role            TEXT,
        job_id          TEXT,
        task_index      INTEGER,
        agent_id        TEXT,
        model           TEXT,
        provider        TEXT,
        raw_event       JSONB,
        raw_line        TEXT,
        raw_event_error TEXT,
        ingested_at     TIMESTAMPTZ NOT NULL DEFAULT now(),
        storage_bytes   BIGINT NOT NULL DEFAULT 0,
        tags            TEXT[] NOT NULL DEFAULT '{}',
        retention_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
        CONSTRAINT agent_transcript_messages_pkey PRIMARY KEY (id, retention_at)
      ) PARTITION BY RANGE (retention_at)
    `);
    await this.client.query(`ALTER SEQUENCE ${ SEQUENCE } OWNED BY ${ TABLE }.id`);

    // Same names and definitions as before (0187/0191/0192/0201/0203/0208), so their readers and down migrations still match.
    for (const index of indexes.filter(item => item.valid)) {
      const definition = index.name === DEDUPE_INDEX || /^CREATE UNIQUE INDEX/i.test(index.definition)
        ? index.definition.replace(/^CREATE UNIQUE INDEX/i, 'CREATE INDEX')
        : index.definition;
      await this.client.query(definition);
    }
    await this.client.query(`CREATE INDEX IF NOT EXISTS ${ RETENTION_INDEX } ON ${ TABLE } (retention_at)`);
    await this.client.query(`COMMENT ON COLUMN ${ TABLE }.raw_line IS 'Capped base64 source bytes for malformed JSONL lines only; parsed events are stored once in raw_event.'`);
    await this.client.query(`COMMENT ON COLUMN ${ TABLE }.storage_bytes IS 'Conservative live-storage estimate used by bounded transcript retention.'`);
    await this.client.query(`COMMENT ON COLUMN ${ TABLE }.retention_at IS 'Partition key: when the row entered this table. Retention drops whole partitions by this time.'`);

    await this.createInitialPartitions();
    await this.ensureSupportTables();

    // Legacy rows stop counting toward the live counter; the drain adds back what it copies.
    await this.client.query(`
      INSERT INTO agent_transcript_legacy_drain (singleton_id, status, legacy_live_bytes, legacy_live_rows)
      SELECT 1, 'pending', COALESCE(state.live_bytes, 0) + COALESCE(deltas.delta_bytes, 0), COALESCE(state.live_rows, 0) + COALESCE(deltas.delta_rows, 0)
      FROM (SELECT 1) AS one
      LEFT JOIN agent_transcript_storage_state AS state ON state.singleton_id = 1
      CROSS JOIN (SELECT sum(delta_bytes)::bigint AS delta_bytes, sum(delta_rows)::bigint AS delta_rows FROM agent_transcript_storage_deltas) AS deltas
      ON CONFLICT (singleton_id) DO UPDATE SET status = 'pending', cursor_at = NULL, cursor_id = NULL,
        legacy_live_bytes = EXCLUDED.legacy_live_bytes, legacy_live_rows = EXCLUDED.legacy_live_rows,
        copied_bytes = 0, copied_rows = 0, started_at = now(), finished_at = NULL
    `);
    await this.client.query('DELETE FROM agent_transcript_storage_deltas');
    await this.client.query(`UPDATE agent_transcript_storage_state SET live_bytes = 0, live_rows = 0, updated_at = now() WHERE singleton_id = 1`);
  }

  private async createInitialPartitions(): Promise<void> {
    const { TABLE, INITIAL_PARTITION_HOURS, INITIAL_PAST_DAYS, INITIAL_AHEAD_HOURS } = PartitionAgentTranscriptMessagesMigration;
    const { rows: [bounds] } = await this.client.query<{ first_at: Date; last_at: Date }>(`
      SELECT date_trunc('day', now() AT TIME ZONE 'UTC') AT TIME ZONE 'UTC' - ($1::integer * interval '1 day') AS first_at,
             date_trunc('hour', now() AT TIME ZONE 'UTC') AT TIME ZONE 'UTC' + ($2::integer * interval '1 hour') AS last_at
    `, [INITIAL_PAST_DAYS, INITIAL_AHEAD_HOURS]);
    const stepMs = INITIAL_PARTITION_HOURS * 3_600_000;
    for (let lower = new Date(bounds.first_at).getTime(); lower < new Date(bounds.last_at).getTime(); lower += stepMs) {
      const from = new Date(lower);
      const to = new Date(lower + stepMs);
      await this.client.query(
        `CREATE TABLE ${ this.ident(PartitionAgentTranscriptMessagesMigration.partitionName(from)) } PARTITION OF ${ TABLE } FOR VALUES FROM ('${ from.toISOString() }') TO ('${ to.toISOString() }')`,
      );
    }
  }

  private async ensureSupportTables(): Promise<void> {
    await this.client.query(`
      CREATE TABLE IF NOT EXISTS agent_transcript_legacy_drain (
        singleton_id      SMALLINT PRIMARY KEY CHECK (singleton_id = 1),
        status            TEXT NOT NULL CHECK (status IN ('pending', 'copying', 'done')),
        cursor_at         TIMESTAMPTZ,
        cursor_id         BIGINT,
        budget_bytes      BIGINT,
        copied_bytes      BIGINT NOT NULL DEFAULT 0,
        copied_rows       BIGINT NOT NULL DEFAULT 0,
        legacy_live_bytes BIGINT NOT NULL DEFAULT 0,
        legacy_live_rows  BIGINT NOT NULL DEFAULT 0,
        started_at        TIMESTAMPTZ NOT NULL DEFAULT now(),
        finished_at       TIMESTAMPTZ
      )
    `);
    await this.client.query(`
      ALTER TABLE agent_transcript_storage_state
        ADD COLUMN IF NOT EXISTS last_prune_at TIMESTAMPTZ,
        ADD COLUMN IF NOT EXISTS last_returned_bytes BIGINT NOT NULL DEFAULT 0,
        ADD COLUMN IF NOT EXISTS last_prune_rule TEXT
    `);
  }

  private async swapOut(): Promise<void> {
    const { TABLE, LEGACY_TABLE, SEQUENCE, DEDUPE_INDEX, RETENTION_INDEX } = PartitionAgentTranscriptMessagesMigration;
    if (await this.relkind(TABLE) !== 'p') return;
    const columns = 'id, thread_id, file_identity, source_offset, line_sha256, event_at, event_type, role, job_id, task_index, agent_id, model, provider, raw_event, raw_line, raw_event_error, ingested_at, storage_bytes, tags';
    const indexes = (await this.indexDefinitions(TABLE)).filter(index => index.name !== RETENTION_INDEX && index.valid);
    await this.client.query(`LOCK TABLE ${ TABLE } IN ACCESS EXCLUSIVE MODE`);

    if (await this.relkind(LEGACY_TABLE) === 'r') {
      await this.client.query(`
        INSERT INTO ${ LEGACY_TABLE } (${ columns })
        SELECT DISTINCT ON (thread_id, line_sha256) ${ columns } FROM ${ TABLE } ORDER BY thread_id, line_sha256, id
        ON CONFLICT DO NOTHING
      `);
      await this.client.query(`ALTER SEQUENCE ${ SEQUENCE } OWNED BY NONE`);
      await this.client.query(`DROP TABLE ${ TABLE }`);
      await this.client.query(`ALTER TABLE ${ LEGACY_TABLE } RENAME TO ${ TABLE }`);
      await this.client.query(`ALTER TABLE ${ TABLE } RENAME CONSTRAINT agent_transcript_messages_legacy_pkey TO agent_transcript_messages_pkey`);
      for (const index of indexes) {
        await this.client.query(`ALTER INDEX IF EXISTS ${ this.ident(this.legacyName(index.name)) } RENAME TO ${ this.ident(index.name) }`);
      }
    } else {
      await this.client.query(`ALTER TABLE ${ TABLE } RENAME TO agent_transcript_messages_partitioned`);
      await this.client.query(`ALTER TABLE agent_transcript_messages_partitioned RENAME CONSTRAINT agent_transcript_messages_pkey TO agent_transcript_messages_partitioned_pkey`);
      for (const index of indexes) {
        await this.client.query(`ALTER INDEX ${ this.ident(index.name) } RENAME TO ${ this.ident(`${ index.name.slice(0, 50) }_partitioned`) }`);
      }
      await this.client.query(`ALTER SEQUENCE ${ SEQUENCE } OWNED BY NONE`);
      await this.client.query(`
        CREATE TABLE ${ TABLE } (
          id              BIGINT PRIMARY KEY DEFAULT nextval('${ SEQUENCE }'::regclass),
          thread_id       TEXT NOT NULL,
          file_identity   TEXT NOT NULL,
          source_offset   BIGINT NOT NULL,
          line_sha256     TEXT NOT NULL,
          event_at        TIMESTAMPTZ,
          event_type      TEXT,
          role            TEXT,
          job_id          TEXT,
          task_index      INTEGER,
          agent_id        TEXT,
          model           TEXT,
          provider        TEXT,
          raw_event       JSONB,
          raw_line        TEXT,
          raw_event_error TEXT,
          ingested_at     TIMESTAMPTZ NOT NULL DEFAULT now(),
          storage_bytes   BIGINT NOT NULL DEFAULT 0,
          tags            TEXT[] NOT NULL DEFAULT '{}'
        )
      `);
      await this.client.query(`
        INSERT INTO ${ TABLE } (${ columns })
        SELECT DISTINCT ON (thread_id, line_sha256) ${ columns } FROM agent_transcript_messages_partitioned ORDER BY thread_id, line_sha256, id
      `);
      await this.client.query(`DROP TABLE agent_transcript_messages_partitioned`);
      await this.client.query(`ALTER SEQUENCE ${ SEQUENCE } OWNED BY ${ TABLE }.id`);
      for (const index of indexes) {
        const definition = index.name === DEDUPE_INDEX
          ? index.definition.replace(/^CREATE INDEX/i, 'CREATE UNIQUE INDEX')
          : index.definition;
        await this.client.query(definition.replace(/ ON ONLY /i, ' ON '));
      }
    }

    await this.client.query(`
      UPDATE agent_transcript_storage_state
      SET live_bytes = totals.total_bytes, live_rows = totals.total_rows, updated_at = now()
      FROM (SELECT COALESCE(sum(storage_bytes), 0)::bigint AS total_bytes, count(*)::bigint AS total_rows FROM ${ TABLE }) AS totals
      WHERE singleton_id = 1
    `);
    await this.client.query('DELETE FROM agent_transcript_storage_deltas');
    await this.client.query('DROP TABLE IF EXISTS agent_transcript_legacy_drain');
    await this.client.query(`
      ALTER TABLE agent_transcript_storage_state
        DROP COLUMN IF EXISTS last_prune_at,
        DROP COLUMN IF EXISTS last_returned_bytes,
        DROP COLUMN IF EXISTS last_prune_rule
    `);
  }

  /** Partition name for a UTC lower bound: agent_transcript_messages_p2026122406. */
  static partitionName(lowerBound: Date): string {
    const iso = lowerBound.toISOString();
    return `agent_transcript_messages_p${ iso.slice(0, 4) }${ iso.slice(5, 7) }${ iso.slice(8, 10) }${ iso.slice(11, 13) }${ iso.slice(14, 16) }`;
  }

  private ident(name: string): string {
    return `"${ name.replace(/"/g, '""') }"`;
  }
}

export const up = PartitionAgentTranscriptMessagesMigration.up;
export const down = PartitionAgentTranscriptMessagesMigration.down;
