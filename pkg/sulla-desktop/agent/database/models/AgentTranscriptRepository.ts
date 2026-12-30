// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Praxeic Inc.
// SPDX-License-Identifier: GPL-2.0-or-later

import type { PoolClient } from 'pg';

import { postgresClient, type PostgresClient } from '../PostgresClient';
import { AgentTranscriptPartitionRepository } from './AgentTranscriptPartitionRepository';
import { HeartbeatLineage } from '../../services/HeartbeatLineage';
import { PromptSnapshotDeduplicator } from '../../services/PromptSnapshotDeduplicator';
import { AgentTurnFactsRepository } from './AgentTurnFactsRepository';

export interface AgentTranscriptCursor {
  thread_id: string;
  log_file: string;
  file_identity: string;
  byte_offset: number;
  skipped_wallet: number;
  wallet_call_ids: string[];
  last_error: string | null;
}

export interface AgentTranscriptMessageInput {
  thread_id: string;
  file_identity: string;
  source_offset: number;
  line_sha256: string;
  /** Base64 of malformed source bytes only; parsed events are stored as JSONB once. */
  raw_line: string | null;
  event_at: string | null;
  event_type: string | null;
  role: string | null;
  job_id: string | null;
  task_index: number | null;
  agent_id: string | null;
  model: string | null;
  provider: string | null;
  raw_event: unknown;
  tags?: string[];
  raw_event_error?: string | null;
}

export interface AgentTranscriptJobTask {
  job_id: string;
  task_index: number;
  agent_id: string | null;
}

export interface AgentTranscriptStorageStats {
  liveBytes: number;
  tableBytes: number;
  rowCount: number;
}

export interface AgentTranscriptRepositoryPort {
  getCursor(threadId: string): Promise<AgentTranscriptCursor | null>;
  initializeCursor(threadId: string, logFile: string, fileIdentity: string): Promise<void>;
  listCursors(): Promise<AgentTranscriptCursor[]>;
  listConversationLogFiles(): Promise<Array<{ thread_id: string; log_file: string }>>;
  getJobTask(threadId: string): Promise<AgentTranscriptJobTask | null>;
  getLatestAgentId(threadId: string): Promise<string | null>;
  appendBatch(input: {
    threadId: string;
    logFile: string;
    fileIdentity: string;
    nextOffset: number;
    forceReset: boolean;
    skippedWallet: number;
    walletCallIds: string[];
    jobTask?: AgentTranscriptJobTask | null;
    messages: AgentTranscriptMessageInput[];
  }): Promise<number>;
  insertDirectBatch(input: AgentTranscriptDirectBatch): Promise<number>;
  getWalletCallIds(threadId: string): Promise<string[]>;
  getStorageStats(): Promise<AgentTranscriptStorageStats>;
  pruneOldest(input: { retentionAgeDays: 3 | 7; limit: number; reconcileLiveBytes?: boolean }): Promise<{ deletedRows: number; deletedBytes: number }>;
  updateCursorLogFile(threadId: string, logFile: string): Promise<void>;
  /**
   * The legacy file this cursor tracked is fully imported and gone: forget
   * its file position, keeping the thread's wallet state (wallet_call_ids,
   * skipped_wallet). Only when there is no wallet state is the row deleted.
   */
  releaseFileCursor(threadId: string, fileIdentity: string): Promise<void>;
  recordError(threadId: string, error: unknown): Promise<void>;
  listByThreadId(threadId: string): Promise<Record<string, unknown>[]>;
  listByJobTask(jobId: string, taskIndex: number): Promise<Record<string, unknown>[]>;
}

export interface AgentTranscriptRepositoryReadBarrier {
  flushThread(threadId: string): Promise<boolean>;
  flushAll(): Promise<boolean>;
}

/** Rows the direct writer saves for one thread, in order. */
export interface AgentTranscriptDirectBatch {
  threadId: string;
  messages: AgentTranscriptMessageInput[];
  /** When set, earlier rows of the thread that predate the agent_job_tasks row are linked to it. */
  linkJobTask?: AgentTranscriptJobTask | null;
  /** Wallet tool-call ids known for the thread; merged into the persisted set. */
  walletCallIds: string[];
  skippedWallet: number;
}

interface EncodedRawEvent {
  json: string;
  error: string | null;
}

/** Keeps JSONB valid for transcript records before they enter the database. */
class AgentTranscriptRawEventSanitizer {
  sanitize(value: unknown): EncodedRawEvent {
    let changed = false;
    const safeValue = this.cloneValue(value, () => { changed = true });
    let json: string;
    try {
      json = JSON.stringify(safeValue) ?? 'null';
    } catch {
      return { json: 'null', error: 'unserializable_raw_event' };
    }
    return { json, error: changed ? 'unsafe_unicode_escaped' : null };
  }

  private cloneValue(value: unknown, onChange: () => void): unknown {
    if (typeof value === 'string') return this.sanitizeString(value, onChange);
    if (Array.isArray(value)) return value.map(item => this.cloneValue(item, onChange));
    if (value && typeof value === 'object') {
      const safe: Record<string, unknown> = Object.create(null);
      for (const [key, item] of Object.entries(value)) {
        const safeKey = this.sanitizeString(key, onChange);
        safe[safeKey] = this.cloneValue(item, onChange);
      }
      return safe;
    }
    return value;
  }

  private sanitizeString(value: string, onChange: () => void): string {
    let safe = '';
    for (let index = 0; index < value.length; index += 1) {
      const code = value.charCodeAt(index);
      if (code === 0) {
        safe += '\\u0000';
        onChange();
      } else if (code >= 0xd800 && code <= 0xdbff) {
        const next = value.charCodeAt(index + 1);
        if (next >= 0xdc00 && next <= 0xdfff) {
          safe += value[index] + value[index + 1];
          index += 1;
        } else {
          safe += `\\u${ code.toString(16).padStart(4, '0') }`;
          onChange();
        }
      } else if (code >= 0xdc00 && code <= 0xdfff) {
        safe += `\\u${ code.toString(16).padStart(4, '0') }`;
        onChange();
      } else {
        safe += value[index];
      }
    }
    return safe;
  }
}

export class AgentTranscriptRepository implements AgentTranscriptRepositoryPort {
  private static readonly maxRowsPerInsert = 200;
  private readonly rawEventSanitizer = new AgentTranscriptRawEventSanitizer();
  private readonly heartbeatLineage: HeartbeatLineage;

  constructor(
    private readonly database: Pick<PostgresClient, 'query' | 'transaction'> = postgresClient,
    private readonly readBarrier: AgentTranscriptRepositoryReadBarrier | null = null,
    private readonly partitionProvisioner: Pick<AgentTranscriptPartitionRepository, 'ensureCoveringPartition'> = new AgentTranscriptPartitionRepository(),
    private readonly turnFacts: AgentTurnFactsRepository | null = new AgentTurnFactsRepository(),
  ) {
    this.heartbeatLineage = new HeartbeatLineage(database);
  }

  /**
   * Runs a write transaction; when its insert finds no partition for the row
   * (23514: retention could not create partitions ahead and there is no
   * DEFAULT partition), creates the partition covering the database's now()
   * on a separate short session and runs the whole transaction once more.
   * The first attempt rolled back completely, so the retry is exactly-once.
   */
  private async writeTransaction<T>(work: (client: PoolClient) => Promise<T>): Promise<T> {
    try {
      return await this.database.transaction(work);
    } catch (error) {
      if (!this.isMissingPartition(error)) throw error;
      await this.partitionProvisioner.ensureCoveringPartition();
      return this.database.transaction(work);
    }
  }

  private isMissingPartition(error: unknown): boolean {
    const failure = error as { code?: string; message?: string } | null;
    return failure?.code === '23514' && typeof failure.message === 'string' && failure.message.includes('no partition of relation');
  }

  /**
   * Stores the wake reason and empty flag of every turn these rows finish, in
   * the same transaction (savepoint-guarded: a failure never drops transcript rows).
   */
  private async recordTurnFacts(
    client: PoolClient,
    messages: AgentTranscriptMessageInput[],
    rows: Array<{ id: string }>,
  ): Promise<void> {
    if (!this.turnFacts || rows.length === 0 || !this.turnFacts.hasTerminalCandidate(messages)) return;
    await this.turnFacts.recordInTransaction(client, rows.map(row => row.id), (error) => {
      console.warn(`[AgentTranscriptRepository] Turn facts not recorded for this batch (${ error instanceof Error ? error.name : 'UnknownError' }); the backfill can fill them later`);
    });
  }

  private async linkTurnFactsJob(client: PoolClient, threadId: string, jobTask: AgentTranscriptJobTask): Promise<void> {
    if (!this.turnFacts) return;
    await client.query('SAVEPOINT agent_turn_facts_link');
    try {
      await this.turnFacts.linkJobTask(client, threadId, jobTask);
      await client.query('RELEASE SAVEPOINT agent_turn_facts_link');
    } catch {
      await client.query('ROLLBACK TO SAVEPOINT agent_turn_facts_link');
      await client.query('RELEASE SAVEPOINT agent_turn_facts_link');
    }
  }

  private async lockTranscriptWriter(client: PoolClient): Promise<void> {
    // Shared locks are compatible, so appends do not serialize with each other.
    await client.query(`SELECT pg_advisory_xact_lock_shared(hashtextextended('agent_transcript_storage_state.prune', 0))`);
  }

  private async lockTranscriptPruner(client: PoolClient): Promise<void> {
    // Wait for appenders' compatible shared locks; the long delete never holds the counter row.
    await client.query(`SELECT pg_advisory_xact_lock(hashtextextended('agent_transcript_storage_state.prune', 0))`);
  }

  /** Keep durable deltas in the write transaction; stats folds them into the singleton periodically. */
  private async recordStorageDelta(client: Pick<PoolClient, 'query'>, bytes: number, rows: number): Promise<void> {
    if (bytes === 0 && rows === 0) return;
    await client.query(
      'INSERT INTO agent_transcript_storage_deltas (delta_bytes, delta_rows) VALUES ($1, $2)',
      [bytes, rows],
    );
  }

  async getCursor(threadId: string): Promise<AgentTranscriptCursor | null> {
    const rows = await this.database.query<{
      thread_id: string; log_file: string; file_identity: string;
      byte_offset: string; skipped_wallet: string; last_error: string | null;
      wallet_call_ids: string[];
    }>(`SELECT thread_id, log_file, file_identity, byte_offset::text AS byte_offset,
               skipped_wallet::text AS skipped_wallet, wallet_call_ids, last_error
        FROM agent_transcript_cursors WHERE thread_id = $1`, [threadId]);
    const row = rows[0];
    return row ? {
      ...row,
      byte_offset: Number(row.byte_offset),
      skipped_wallet: Number(row.skipped_wallet),
      wallet_call_ids: row.wallet_call_ids ?? [],
    } : null;
  }

  async initializeCursor(threadId: string, logFile: string, fileIdentity: string): Promise<void> {
    await this.database.query(`
      INSERT INTO agent_transcript_cursors (thread_id, log_file, file_identity, byte_offset)
      VALUES ($1, $2, $3, 0)
      ON CONFLICT (thread_id) DO NOTHING
    `, [threadId, logFile, fileIdentity]);
  }

  async listCursors(): Promise<AgentTranscriptCursor[]> {
    const rows = await this.database.query<{
      thread_id: string; log_file: string; file_identity: string;
      byte_offset: string; skipped_wallet: string; last_error: string | null;
      wallet_call_ids: string[];
    }>(`SELECT thread_id, log_file, file_identity, byte_offset::text AS byte_offset,
               skipped_wallet::text AS skipped_wallet, wallet_call_ids, last_error
        FROM agent_transcript_cursors`);
    return rows.map(row => ({
      ...row,
      byte_offset: Number(row.byte_offset),
      skipped_wallet: Number(row.skipped_wallet),
      wallet_call_ids: row.wallet_call_ids ?? [],
    }));
  }

  async listConversationLogFiles(): Promise<Array<{ thread_id: string; log_file: string }>> {
    return this.database.query(`
      SELECT id AS thread_id, log_file
      FROM conversation_history
      WHERE log_file IS NOT NULL
    `);
  }

  async getJobTask(threadId: string): Promise<AgentTranscriptJobTask | null> {
    const rows = await this.database.query<{
      job_id: string; task_index: number; agent_id: string | null;
    }>(`SELECT job_id, task_index, agent_id
        FROM agent_job_tasks WHERE thread_id = $1
        ORDER BY task_index LIMIT 1`, [threadId]);
    return rows[0] ?? null;
  }

  async getLatestAgentId(threadId: string): Promise<string | null> {
    await this.flushThreadBeforeRead(threadId);
    const rows = await this.database.query<{ agent_id: string }>(`
      SELECT agent_id FROM agent_transcript_messages
      WHERE thread_id = $1 AND agent_id IS NOT NULL
      ORDER BY id DESC LIMIT 1
    `, [threadId]);
    return rows[0]?.agent_id ?? null;
  }

  async appendBatch(input: {
    threadId: string;
    logFile: string;
    fileIdentity: string;
    nextOffset: number;
    forceReset: boolean;
    skippedWallet: number;
    walletCallIds: string[];
    jobTask?: AgentTranscriptJobTask | null;
    messages: AgentTranscriptMessageInput[];
  }): Promise<number> {
    const lineageTags = input.messages.some(message => message.tags === undefined)
      ? await this.heartbeatLineage.tagsForThread(input.threadId)
      : [];
    return this.writeTransaction(async(client: PoolClient) => {
      await this.lockTranscriptWriter(client);
      let inserted = 0;
      let insertedBytes = 0;
      if (input.jobTask) {
        await client.query(`
          UPDATE agent_transcript_messages
          SET job_id = $2, task_index = $3, agent_id = COALESCE(agent_id, $4)
          WHERE thread_id = $1 AND job_id IS NULL
        `, [input.threadId, input.jobTask.job_id, input.jobTask.task_index, input.jobTask.agent_id]);
        await this.linkTurnFactsJob(client, input.threadId, input.jobTask);
      }
      const rows = await this.insertMessages(client, input.messages, lineageTags);
      await this.recordTurnFacts(client, input.messages, rows);
      inserted = rows.length;
      insertedBytes = rows.reduce((sum, row) => sum + Number(row.storage_bytes), 0);

      await client.query(`
        INSERT INTO agent_transcript_cursors (
          thread_id, log_file, file_identity, byte_offset, skipped_wallet, wallet_call_ids, updated_at, last_error
        ) VALUES ($1,$2,$3,$4,$5,$7,now(),NULL)
        ON CONFLICT (thread_id) DO UPDATE SET
          log_file = EXCLUDED.log_file,
          byte_offset = CASE
            WHEN $6::boolean OR agent_transcript_cursors.file_identity IS DISTINCT FROM EXCLUDED.file_identity
              THEN EXCLUDED.byte_offset
            ELSE GREATEST(agent_transcript_cursors.byte_offset, EXCLUDED.byte_offset)
          END,
          file_identity = EXCLUDED.file_identity,
          skipped_wallet = agent_transcript_cursors.skipped_wallet + EXCLUDED.skipped_wallet,
          -- A union, never an overwrite: the direct writer may have saved ids
          -- for this thread since the importer read the cursor.
          wallet_call_ids = ARRAY(
            SELECT DISTINCT call_id
            FROM unnest(agent_transcript_cursors.wallet_call_ids || EXCLUDED.wallet_call_ids) AS call_id
          ),
          updated_at = now(),
          last_error = NULL
      `, [input.threadId, input.logFile, input.fileIdentity, input.nextOffset, input.skippedWallet, input.forceReset, input.walletCallIds]);

      // The durable delta shares this transaction with the rows and cursor.
      // This avoids serializing every agent's insert on one singleton counter.
      await this.recordStorageDelta(client, insertedBytes, inserted);
      return inserted;
    });
  }

  /**
   * Saves direct-writer rows in one transaction, in order. Idempotent: a row
   * whose (thread_id, line_sha256) is already stored (checked under a
   * per-thread lock) is skipped, so replaying
   * a spool that was partly saved inserts only what is missing. The cursor row
   * is used only as per-thread wallet state here; a legacy import cursor on
   * the same thread keeps its file position.
   */
  async insertDirectBatch(input: AgentTranscriptDirectBatch): Promise<number> {
    const lineageTags = input.messages.some(message => message.tags === undefined)
      ? await this.heartbeatLineage.tagsForThread(input.threadId)
      : [];
    return this.writeTransaction(async(client: PoolClient) => {
      await this.lockTranscriptWriter(client);
      let inserted = 0;
      let insertedBytes = 0;
      if (input.linkJobTask) {
        await client.query(`
          UPDATE agent_transcript_messages
          SET job_id = $2, task_index = $3, agent_id = COALESCE(agent_id, $4)
          WHERE thread_id = $1 AND job_id IS NULL
        `, [input.threadId, input.linkJobTask.job_id, input.linkJobTask.task_index, input.linkJobTask.agent_id]);
        await this.linkTurnFactsJob(client, input.threadId, input.linkJobTask);
      }
      const rows = await this.insertMessages(client, input.messages, lineageTags);
      await this.recordTurnFacts(client, input.messages, rows);
      inserted = rows.length;
      insertedBytes = rows.reduce((sum, row) => sum + Number(row.storage_bytes), 0);
      if (input.walletCallIds.length > 0 || input.skippedWallet > 0) {
        await client.query(`
          INSERT INTO agent_transcript_cursors (thread_id, log_file, file_identity, byte_offset, skipped_wallet, wallet_call_ids, updated_at)
          VALUES ($1, '', 'direct', 0, $2, $3, now())
          ON CONFLICT (thread_id) DO UPDATE SET
            skipped_wallet = agent_transcript_cursors.skipped_wallet + EXCLUDED.skipped_wallet,
            wallet_call_ids = ARRAY(
              SELECT DISTINCT call_id
              FROM unnest(agent_transcript_cursors.wallet_call_ids || EXCLUDED.wallet_call_ids) AS call_id
            ),
            updated_at = now()
        `, [input.threadId, input.skippedWallet, input.walletCallIds]);
      }
      await this.recordStorageDelta(client, insertedBytes, inserted);
      return inserted;
    });
  }

  async getWalletCallIds(threadId: string): Promise<string[]> {
    const rows = await this.database.query<{ wallet_call_ids: string[] | null }>(
      `SELECT wallet_call_ids FROM agent_transcript_cursors WHERE thread_id = $1`,
      [threadId],
    );
    return rows[0]?.wallet_call_ids ?? [];
  }

  private async insertMessages(client: PoolClient, messages: AgentTranscriptMessageInput[], lineageTags: string[]): Promise<Array<{ id: string; storage_bytes: string }>> {
    if (messages.length === 0) return [];
    await this.lockThreadsForDedupe(client, messages);
    const insertedRows: Array<{ id: string; storage_bytes: string }> = [];
    for (let start = 0; start < messages.length; start += AgentTranscriptRepository.maxRowsPerInsert) {
      insertedRows.push(...await this.insertMessageChunk(
        client,
        messages.slice(start, start + AgentTranscriptRepository.maxRowsPerInsert),
        lineageTags,
      ));
    }
    return insertedRows;
  }

  /**
   * The partitioned table (0211) cannot hold a global UNIQUE (thread_id,
   * line_sha256), so an insert dedupes with NOT EXISTS. Serializing writers of
   * the same thread (sorted, transaction-scoped) makes that check race-free;
   * different threads never wait on each other.
   */
  private async lockThreadsForDedupe(client: PoolClient, messages: AgentTranscriptMessageInput[]): Promise<void> {
    const threadIds = [...new Set(messages.map(message => message.thread_id))].sort();
    for (const threadId of threadIds) {
      await client.query(`SELECT pg_advisory_xact_lock(hashtextextended('agent_transcript_messages.thread:' || $1, 0))`, [threadId]);
    }
  }

  private async insertMessageChunk(client: PoolClient, messages: AgentTranscriptMessageInput[], lineageTags: string[]): Promise<Array<{ id: string; storage_bytes: string }>> {
    const input = messages.map((message) => {
      const rawEvent = this.rawEventSanitizer.sanitize(message.raw_event);
      const rawEventErrors = [...new Set([message.raw_event_error, rawEvent.error].filter((value): value is string => Boolean(value)))];
      return {
        thread_id: message.thread_id,
        file_identity: message.file_identity,
        source_offset: message.source_offset,
        line_sha256: message.line_sha256,
        event_at: message.event_at,
        event_type: message.event_type,
        role: message.role,
        job_id: message.job_id,
        task_index: message.task_index,
        agent_id: message.agent_id,
        model: message.model,
        provider: message.provider,
        raw_event: JSON.parse(rawEvent.json) as unknown,
        raw_line: message.raw_line,
        raw_event_error: rawEventErrors.length > 0 ? rawEventErrors.join(',') : null,
        tags: [...new Set(message.tags ?? lineageTags)],
      };
    });
    const rows = await client.query<{ id: string; storage_bytes: string }>(`
      WITH input AS (
        SELECT row_data.*, item.ordinality
        FROM jsonb_array_elements($1::jsonb) WITH ORDINALITY AS item(value, ordinality)
        CROSS JOIN LATERAL jsonb_to_record(item.value) AS row_data(
          thread_id text, file_identity text, source_offset bigint, line_sha256 text,
          event_at timestamptz, event_type text, role text, job_id text, task_index integer,
          agent_id text, model text, provider text, raw_event jsonb, raw_line text,
          raw_event_error text, tags text[]
        )
      )
      INSERT INTO agent_transcript_messages (
        thread_id, file_identity, source_offset, line_sha256, event_at, event_type, role,
        job_id, task_index, agent_id, model, provider, raw_event, raw_line, raw_event_error, tags, storage_bytes
      )
      SELECT
        thread_id, file_identity, source_offset, line_sha256, event_at, event_type, role,
        job_id, task_index, agent_id, model, provider, raw_event, raw_line, raw_event_error, tags,
        GREATEST(1,
          COALESCE(pg_column_size(raw_event),0)
          + COALESCE(pg_column_size(raw_line),0)
          + COALESCE(pg_column_size(tags),0)
          + COALESCE(pg_column_size(thread_id),0)
          + COALESCE(pg_column_size(file_identity),0)
          + COALESCE(pg_column_size(line_sha256),0)
          + 2048
        )
      FROM (
        -- First copy of each line in this chunk that is not stored yet.
        SELECT DISTINCT ON (input.thread_id, input.line_sha256) input.*
        FROM input
        WHERE NOT EXISTS (
          SELECT 1 FROM agent_transcript_messages AS existing
          WHERE existing.thread_id = input.thread_id AND existing.line_sha256 = input.line_sha256
        )
        ORDER BY input.thread_id, input.line_sha256, input.ordinality
      ) AS fresh
      ORDER BY ordinality
      RETURNING id, storage_bytes::text AS storage_bytes
    `, [JSON.stringify(input)]);
    return rows.rows;
  }

  async getStorageStats(): Promise<AgentTranscriptStorageStats> {
    const row = await this.database.transaction(async(client: PoolClient) => {
      // Shared with appends, but still excludes a full reconcile. Consume each
      // committed delta exactly once without pausing transcript writers.
      await this.lockTranscriptWriter(client);
      await client.query(`
        WITH deltas AS (
          DELETE FROM agent_transcript_storage_deltas
          RETURNING delta_bytes, delta_rows
        )
        UPDATE agent_transcript_storage_state
        SET live_bytes = GREATEST(0::bigint, live_bytes + (SELECT COALESCE(sum(delta_bytes), 0) FROM deltas)),
            live_rows = GREATEST(0::bigint, live_rows + (SELECT COALESCE(sum(delta_rows), 0) FROM deltas)),
            updated_at = now()
        WHERE singleton_id = 1
      `);
      const stats = await client.query<{
        live_bytes: string; table_bytes: string; row_count: string;
      }>(`
        SELECT state.live_bytes::text AS live_bytes,
               (SELECT COALESCE(sum(pg_total_relation_size(tree.relid)), 0) FROM pg_partition_tree('agent_transcript_messages') AS tree)::text AS table_bytes,
               state.live_rows::text AS row_count
        FROM agent_transcript_storage_state state
        WHERE state.singleton_id = 1
      `);
      return stats.rows[0];
    });
    return row ? {
      liveBytes: Number(row.live_bytes),
      tableBytes: Number(row.table_bytes),
      rowCount: Number(row.row_count),
    } : { liveBytes: 0, tableBytes: 0, rowCount: 0 };
  }

  async pruneOldest(input: { retentionAgeDays: 3 | 7; limit: number; reconcileLiveBytes?: boolean }): Promise<{ deletedRows: number; deletedBytes: number }> {
    const reconcile = input.reconcileLiveBytes ?? true;
    return this.database.transaction(async(client: PoolClient) => {
      // Only a full reconcile needs writers paused; a plain age trim shares the
      // writers' lock and only deletes committed rows older than the window.
      if (reconcile) await this.lockTranscriptPruner(client);
      else await this.lockTranscriptWriter(client);
      const storageState = await client.query<{ live_bytes: string; live_rows: string }>(`
        SELECT live_bytes::text AS live_bytes, live_rows::text AS live_rows
        FROM agent_transcript_storage_state WHERE singleton_id = 1
      `);
      const storedState = storageState.rows[0];
      let liveBytes = storedState?.live_bytes ?? null;
      let liveRows = storedState?.live_rows ?? null;
      if (reconcile && storedState) {
        const actualTotals = await client.query<{ live_bytes: string; live_rows: string }>(`
          SELECT COALESCE(sum(storage_bytes), 0)::text AS live_bytes,
                 count(*)::text AS live_rows
          FROM agent_transcript_messages
        `);
        liveBytes = actualTotals.rows[0]?.live_bytes ?? '0';
        liveRows = actualTotals.rows[0]?.live_rows ?? '0';
      }

      const rows = await client.query<{ storage_bytes: string }>(`
        DELETE FROM agent_transcript_messages
        WHERE id IN (
          SELECT id FROM agent_transcript_messages
          WHERE COALESCE(event_at, ingested_at) < now() - ($1::integer * interval '1 day')
            AND (
              event_type IS DISTINCT FROM 'prompt_snapshot'
              OR raw_event->>'snapshotSource' IS DISTINCT FROM 'cli_event_prompt'
              OR COALESCE(event_at, ingested_at) < now()
                - ($1::integer * interval '1 day')
                - ($3::bigint * interval '1 millisecond')
            )
          ORDER BY COALESCE(event_at, ingested_at), id
          LIMIT $2
          -- Skip rows a writer holds (job link update) so the trim never waits on or deadlocks with inserts.
          FOR UPDATE SKIP LOCKED
        )
        RETURNING storage_bytes::text AS storage_bytes
      `, [input.retentionAgeDays, input.limit, PromptSnapshotDeduplicator.cliSnapshotReuseWindowMs]);
      const deletedRows = rows.rowCount ?? rows.rows.length;
      const deletedBytes = rows.rows.reduce((sum, row) => sum + Number(row.storage_bytes), 0);
      if (!reconcile) {
        // A signed durable delta composes with concurrent appends without
        // serializing each pruning batch on the singleton counter row.
        await this.recordStorageDelta(client, -deletedBytes, -deletedRows);
      } else if (liveBytes !== null && liveRows !== null) {
        // Apply this bounded decrement (or the reconciled total minus deletes)
        // only after the ordered delete has completed; this is the first and
        // only singleton-row lock in the prune transaction.
        await client.query(`
          UPDATE agent_transcript_storage_state
          SET live_bytes = GREATEST(0::bigint, $1::bigint - $2::bigint),
              live_rows = GREATEST(0::bigint, $3::bigint - $4::bigint),
              updated_at = now()
          WHERE singleton_id = 1
        `, [liveBytes, deletedBytes, liveRows, deletedRows]);
        // Exclusive prune lock means every prior delta is represented by the
        // table snapshot; discard them with the reconciled counter atomically.
        await client.query('DELETE FROM agent_transcript_storage_deltas');
      }
      return { deletedRows, deletedBytes };
    });
  }

  async updateCursorLogFile(threadId: string, logFile: string): Promise<void> {
    await this.database.query(`
      UPDATE agent_transcript_cursors SET log_file = $2, updated_at = now()
      WHERE thread_id = $1
    `, [threadId, logFile]);
  }

  async releaseFileCursor(threadId: string, fileIdentity: string): Promise<void> {
    await this.database.transaction(async(client: PoolClient) => {
      await this.lockTranscriptWriter(client);
      await client.query(`
        DELETE FROM agent_transcript_cursors
        WHERE thread_id = $1 AND file_identity = $2
          AND cardinality(wallet_call_ids) = 0 AND skipped_wallet = 0
      `, [threadId, fileIdentity]);
      // Same file-free shape the direct writer uses for its wallet-only rows.
      await client.query(`
        UPDATE agent_transcript_cursors
        SET log_file = '', file_identity = 'direct', byte_offset = 0, last_error = NULL, updated_at = now()
        WHERE thread_id = $1 AND file_identity = $2
      `, [threadId, fileIdentity]);
    });
  }

  async recordError(threadId: string, error: unknown): Promise<void> {
    const errorName = error instanceof Error ? error.name : 'UnknownError';
    await this.database.query(`
      UPDATE agent_transcript_cursors SET last_error = $2, updated_at = now()
      WHERE thread_id = $1
    `, [threadId, errorName]);
  }

  async listByThreadId(threadId: string): Promise<Record<string, unknown>[]> {
    await this.flushThreadBeforeRead(threadId);
    return this.database.query(`
      SELECT id, thread_id, file_identity, source_offset, line_sha256, event_at, event_type, role,
             job_id, task_index, agent_id, model, provider, raw_event, raw_line, raw_event_error, ingested_at
      FROM agent_transcript_messages WHERE thread_id = $1 ORDER BY id
    `, [threadId]);
  }

  async listByJobTask(jobId: string, taskIndex: number): Promise<Record<string, unknown>[]> {
    await this.flushAllBeforeRead();
    return this.database.query(`
      SELECT id, thread_id, file_identity, source_offset, line_sha256, event_at, event_type, role,
             job_id, task_index, agent_id, model, provider, raw_event, raw_line, raw_event_error, ingested_at
      FROM agent_transcript_messages
      WHERE job_id = $1 AND task_index = $2 ORDER BY id
    `, [jobId, taskIndex]);
  }

  /** Transcript barriers are best-effort; committed rows remain readable if a flush stalls. */
  private async flushThreadBeforeRead(threadId: string): Promise<void> {
    try {
      await this.readBarrier?.flushThread(threadId);
    } catch {
      // The durable spool remains responsible for replaying anything not committed yet.
    }
  }

  private async flushAllBeforeRead(): Promise<void> {
    try {
      await this.readBarrier?.flushAll();
    } catch {
      // A slow lane must not make a committed transcript read fail.
    }
  }

}
