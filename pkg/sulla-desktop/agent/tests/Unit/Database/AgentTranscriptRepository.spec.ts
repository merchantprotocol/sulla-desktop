// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import { PGlite } from '@electric-sql/pglite';
import { createHash } from 'node:crypto';
import { afterEach, expect, it, vi } from 'vitest';

import { up as createAgentTranscriptTables } from '@pkg/agent/database/migrations/0183_agent_transcript_messages';
import { down as unboundAgentTranscriptStorage, up as boundAgentTranscriptStorage } from '@pkg/agent/database/migrations/0187_bound_agent_transcript_storage';
import { AgentTranscriptRepository, AgentTranscriptStorageCapacityError, type AgentTranscriptMessageInput } from '@pkg/agent/database/models/AgentTranscriptRepository';
import { AgentTranscriptRetentionService } from '@pkg/agent/services/AgentTranscriptRetentionService';
import { AgentTranscriptStoragePolicy } from '@pkg/agent/services/AgentTranscriptStoragePolicy';

const databases: PGlite[] = [];

async function fixture(applyStorageMigration = true): Promise<{ db: PGlite; repository: AgentTranscriptRepository }> {
  const db = new PGlite();
  databases.push(db);
  await db.exec('CREATE TABLE conversation_history (id text primary key, log_file text)');
  await db.exec(`
    CREATE TABLE agent_job_tasks (
      job_id text NOT NULL, task_index integer NOT NULL, thread_id text, agent_id text
    );
  `);
  await db.exec(createAgentTranscriptTables);
  if (applyStorageMigration) await db.exec(boundAgentTranscriptStorage);
  const client = {
    query: async(sql: string, params: unknown[] = []) => (await db.query(sql, params)).rows,
    transaction: async<T>(callback: (transactionClient: { query: (sql: string, params?: unknown[]) => Promise<any> }) => Promise<T>) => {
      await db.exec('BEGIN');
      try {
        const result = await callback({ query: (sql, params = []) => db.query(sql, params) });
        await db.exec('COMMIT');
        return result;
      } catch (error) {
        await db.exec('ROLLBACK');
        throw error;
      }
    },
  };
  return { db, repository: new AgentTranscriptRepository(client as never) };
}

afterEach(async() => {
  await Promise.all(databases.splice(0).map(database => database.close()));
});

// risk: migration safety — populated legacy tables deduplicate by content and seed accurate storage accounting.
it('migrates a populated transcript table and removes duplicate file generations', async() => {
  const { db } = await fixture(false);
  await db.query(`
    INSERT INTO agent_transcript_messages (
      thread_id, file_identity, source_offset, line_sha256, raw_event, raw_line
    ) VALUES
      ('thread-1', 'old-generation', 0, 'same-line-hash', '{"type":"message","content":"same"}'::jsonb, 'c2FtZQ=='),
      ('thread-1', 'new-generation', 0, 'same-line-hash', '{"type":"message","content":"same"}'::jsonb, 'c2FtZQ==')
  `);

  await db.exec(boundAgentTranscriptStorage);

  const rows = (await db.query<{ file_identity: string; raw_line: string | null; storage_bytes: string | number }>('SELECT file_identity, raw_line, storage_bytes FROM agent_transcript_messages')).rows;
  const state = (await db.query<{ live_bytes: string | number; live_rows: string | number }>('SELECT live_bytes, live_rows FROM agent_transcript_storage_state WHERE singleton_id = 1')).rows[0];
  const oldUniqueConstraints = (await db.query<{ conname: string }>(`
    SELECT conname FROM pg_constraint
    WHERE conrelid = 'agent_transcript_messages'::regclass AND contype = 'u'
  `)).rows;
  expect(rows).toHaveLength(1);
  expect(rows[0].raw_line).toBe('c2FtZQ==');
  expect(Number(rows[0].storage_bytes)).toBeGreaterThan(Buffer.byteLength('{"type":"message","content":"same"}'));
  expect(Number(state.live_rows)).toBe(1);
  expect(Number(state.live_bytes)).toBe(Number(rows[0].storage_bytes));
  expect(oldUniqueConstraints).toHaveLength(0);

  await db.exec(unboundAgentTranscriptStorage);
  const restoredUniqueConstraints = (await db.query<{ conname: string }>(`
    SELECT conname FROM pg_constraint
    WHERE conrelid = 'agent_transcript_messages'::regclass AND contype = 'u'
  `)).rows;
  expect(restoredUniqueConstraints.map(row => row.conname)).toEqual(['agent_transcript_thread_file_offset_uq']);
});

function message(sourceOffset: number, rawEvent: unknown, eventAt: string | null = null): AgentTranscriptMessageInput {
  const line = JSON.stringify(rawEvent);
  return {
    thread_id: 'thread-1', file_identity: '1:1', source_offset: sourceOffset,
    line_sha256: createHash('sha256').update(line).digest('hex'), raw_line: null,
    event_at: eventAt, event_type: 'message', role: 'user', job_id: 'job-1', task_index: 2,
    agent_id: 'agent-1', model: null, provider: null, raw_event: rawEvent,
  };
}

// risk: data loss — cursor and transcript rows must roll back together if any insert in the batch fails.
it('commits cursor advancement atomically with all transcript inserts', async() => {
  const { db, repository } = await fixture();
  await expect(repository.appendBatch({
    threadId: 'thread-1', logFile: '/logs/conv_thread-1.jsonl', fileIdentity: '1:1',
    nextOffset: 90, forceReset: false, skippedWallet: 0, walletCallIds: [],
    messages: [message(0, { type: 'message' }), message(45, { type: 'message' }, 'not-a-timestamp')],
  })).rejects.toThrow();

  expect((await db.query<{ count: number }>('SELECT count(*)::int AS count FROM agent_transcript_messages')).rows[0].count).toBe(0);
  expect((await db.query<{ count: number }>('SELECT count(*)::int AS count FROM agent_transcript_cursors')).rows[0].count).toBe(0);
});

// risk: audit duplication — the database uniqueness key must make safe replays insert nothing twice.
it('deduplicates replayed offsets while preserving the cursor', async() => {
  const { db, repository } = await fixture();
  const batch = {
    threadId: 'thread-1', logFile: '/logs/conv_thread-1.jsonl', fileIdentity: '1:1',
    nextOffset: 45, forceReset: false, skippedWallet: 0, walletCallIds: ['wallet-call-1'],
    messages: [message(0, { type: 'message', content: 'one' })],
  };

  expect(await repository.appendBatch(batch)).toBe(1);
  expect(await repository.appendBatch(batch)).toBe(0);
  expect((await db.query<{ count: number }>('SELECT count(*)::int AS count FROM agent_transcript_messages')).rows[0].count).toBe(1);
  expect((await repository.getCursor('thread-1'))?.byte_offset).toBe(45);
  expect((await repository.getCursor('thread-1'))?.wallet_call_ids).toEqual(['wallet-call-1']);
});

// risk: parent custody — both lookup paths must return complete worker transcript rows in source order.
it('reads transcripts by thread and by job/task in byte-offset order', async() => {
  const { repository } = await fixture();
  await repository.appendBatch({
    threadId: 'thread-1', logFile: '/logs/conv_thread-1.jsonl', fileIdentity: '1:1',
    nextOffset: 90, forceReset: false, skippedWallet: 0, walletCallIds: [],
    messages: [message(0, { content: 'first' }), message(45, { content: 'second' })],
  });

  const byThread = await repository.listByThreadId('thread-1');
  const byTask = await repository.listByJobTask('job-1', 2);
  expect(byThread.map(row => Number(row.source_offset))).toEqual([0, 45]);
  expect(byTask.map(row => Number(row.source_offset))).toEqual([0, 45]);
});

// risk: data loss — genuinely changed events in a replacement generation must remain readable in ingestion order.
it('retains changed content across file generations', async() => {
  const { db, repository } = await fixture();
  const oldMessage = message(0, { type: 'message', content: 'old generation' });
  const newMessage = { ...message(0, { type: 'message', content: 'new generation' }), file_identity: '2:2' };
  await repository.appendBatch({
    threadId: 'thread-1', logFile: '/logs/old.jsonl', fileIdentity: '1:1',
    nextOffset: 30, forceReset: false, skippedWallet: 0, walletCallIds: [], messages: [oldMessage],
  });
  await repository.appendBatch({
    threadId: 'thread-1', logFile: '/logs/new.jsonl', fileIdentity: '2:2',
    nextOffset: 31, forceReset: true, skippedWallet: 0, walletCallIds: [], messages: [newMessage],
  });

  const rows = await repository.listByThreadId('thread-1');
  expect(rows).toHaveLength(2);
  expect(rows.map(row => row.raw_event)).toEqual([
    { type: 'message', content: 'old generation' }, { type: 'message', content: 'new generation' },
  ]);
  expect((await db.query<{ file_identity: string }>('SELECT file_identity FROM agent_transcript_messages ORDER BY id')).rows.map(row => row.file_identity)).toEqual(['1:1', '2:2']);
});

// risk: storage duplication — parsed records keep their sanitized JSONB event without a second raw-line copy.
it('stores parsed events once while escaping JSONB-incompatible NUL and lone-surrogate values', async() => {
  const { db, repository } = await fixture();
  const nulRawEvent = { type: 'message', content: 'nul\u0000value' };
  const surrogateRawEvent = { type: 'message', content: 'lone\ud800value' };
  const makeMessage = (sourceOffset: number, rawEvent: unknown): AgentTranscriptMessageInput => ({
    ...message(sourceOffset, rawEvent),
    raw_line: null,
  });

  await repository.appendBatch({
    threadId: 'thread-1', logFile: '/logs/thread.jsonl', fileIdentity: '1:1',
    nextOffset: 100, forceReset: false, skippedWallet: 0, walletCallIds: [],
    messages: [makeMessage(0, nulRawEvent), makeMessage(50, surrogateRawEvent)],
  });

  const rows = (await db.query<{ raw_event: { content: string }; raw_line: string | null; raw_event_error: string | null }>('SELECT raw_event, raw_line, raw_event_error FROM agent_transcript_messages ORDER BY id')).rows;
  expect(rows.map(row => row.raw_line)).toEqual([null, null]);
  expect(rows.map(row => row.raw_event_error)).toEqual(['unsafe_unicode_escaped', 'unsafe_unicode_escaped']);
  expect(rows[0].raw_event.content).toBe('nul\\u0000value');
  expect(rows[1].raw_event.content).toBe('lone\\ud800value');
});

// risk: audit duplication — replaying identical content from a new file identity must not add a second transcript row.
it('deduplicates the same conversation line across rewritten file identities and offsets', async() => {
  const { db, repository } = await fixture();
  const original = message(0, { type: 'message', content: 'same transcript line' });
  const rewritten = { ...original, file_identity: 'replacement:2', source_offset: 4096 };
  const append = (fileIdentity: string, sourceOffset: number, item: AgentTranscriptMessageInput) => repository.appendBatch({
    threadId: 'thread-1', logFile: `/logs/${ fileIdentity }.jsonl`, fileIdentity,
    nextOffset: sourceOffset + 50, forceReset: true, skippedWallet: 0, walletCallIds: [], messages: [item],
  });

  expect(await append('1:1', 0, original)).toBe(1);
  expect(await append('replacement:2', 4096, rewritten)).toBe(0);
  expect((await db.query<{ count: number }>('SELECT count(*)::int AS count FROM agent_transcript_messages')).rows[0].count).toBe(1);
  expect((await repository.getStorageStats()).rowCount).toBe(1);
});

// risk: storage exhaustion — new writes stop transactionally at the configured live-byte cap.
it('rejects a batch that would exceed the live-storage cap without advancing its cursor', async() => {
  const { db, repository } = await fixture();
  const first = {
    threadId: 'thread-1', logFile: '/logs/conv_thread-1.jsonl', fileIdentity: '1:1',
    nextOffset: 20, forceReset: false, skippedWallet: 0, walletCallIds: [],
    messages: [message(0, { type: 'message', content: 'first' })],
  };
  await repository.appendBatch(first);
  const current = await repository.getStorageStats();
  await expect(repository.appendBatch({
    ...first, nextOffset: 40,
    messages: [{ ...message(20, { type: 'message', content: 'second' }) }],
    maxStorageBytes: current.liveBytes + 1,
  })).rejects.toBeInstanceOf(AgentTranscriptStorageCapacityError);

  expect((await repository.getCursor('thread-1'))?.byte_offset).toBe(20);
  expect((await db.query<{ count: number }>('SELECT count(*)::int AS count FROM agent_transcript_messages')).rows[0].count).toBe(1);
});

// Story: Jonathon keeps the transcript storage cap while pruning only the oldest eligible rows and retaining exact live counters
// Asked: 2026-12-10 · Source: DB-HOT-PATHS-BRIEF.md S1 / ACCEPTANCE-db-hot-paths.md
// Catches: lock-removal changing prune order, deleting extra rows, losing rows, or drifting live_bytes/live_rows
it('prunes old and over-cap transcript rows oldest-first in bounded batches', async() => {
  const { db, repository } = await fixture();
  const first = {
    threadId: 'thread-1', logFile: '/logs/conv_thread-1.jsonl', fileIdentity: '1:1',
    nextOffset: 20, forceReset: false, skippedWallet: 0, walletCallIds: [],
    messages: [message(0, { type: 'message', content: 'oldest' })],
  };
  await repository.appendBatch(first);
  await repository.appendBatch({ ...first, nextOffset: 40, messages: [message(20, { type: 'message', content: 'newer' })] });
  const oldestId = (await db.query<{ id: string }>("SELECT id::text AS id FROM agent_transcript_messages WHERE raw_event->>'content'='oldest'")).rows[0].id;
  await db.query("UPDATE agent_transcript_messages SET ingested_at=now()-interval '20 days' WHERE id=$1", [oldestId]);

  const aged = await repository.pruneOldest({
    olderThan: new Date(Date.now() - 14 * 24 * 60 * 60 * 1000).toISOString(),
    maxLiveBytes: Number.MAX_SAFE_INTEGER, limit: 1,
  });
  expect(aged.deletedRows).toBe(1);
  const afterAge = (await db.query<{ content: string; storage_bytes: string | number }>("SELECT raw_event->>'content' AS content, storage_bytes FROM agent_transcript_messages ORDER BY id")).rows;
  expect(afterAge.map(row => row.content)).toEqual(['newer']);
  const afterAgeStats = await repository.getStorageStats();
  expect(afterAgeStats.rowCount).toBe(1);
  expect(afterAgeStats.liveBytes).toBe(Number(afterAge[0].storage_bytes));

  const before = await repository.getStorageStats();
  await db.query("UPDATE agent_transcript_messages SET ingested_at=now()-interval '8 days'");
  const overCap = await repository.pruneOldest({
    olderThan: '1970-01-01T00:00:00.000Z',
    maxLiveBytes: before.liveBytes - 1, limit: 1,
  });
  expect(overCap.deletedRows).toBe(1);
  expect((await repository.getStorageStats()).liveBytes).toBe(0);
});

// Story: Jonathon keeps transcript live_bytes/live_rows correct after append, prune, and reconciliation
// Asked: 2026-12-10 · Source: DB-HOT-PATHS-BRIEF.md S1 / ACCEPTANCE-db-hot-paths.md
// Catches: atomic counter updates or reconciliation reporting values that differ from the live rows
it('preserves recent transcript rows over cap and reconciles the live-byte counter', async() => {
  const { db, repository } = await fixture();
  await repository.appendBatch({
    threadId: 'thread-1', logFile: '/logs/conv_thread-1.jsonl', fileIdentity: '1:1',
    nextOffset: 20, forceReset: false, skippedWallet: 0, walletCallIds: [],
    messages: [message(0, { type: 'message', content: 'recent protected row' })],
  });
  await db.query("UPDATE agent_transcript_messages SET ingested_at=now()-interval '1 day'");
  const before = await repository.getStorageStats();
  await db.query(`
    UPDATE agent_transcript_storage_state
    SET live_bytes = live_bytes + 100000, live_rows = live_rows + 100
    WHERE singleton_id = 1
  `);
  const logger = { warn: vi.fn(), info: vi.fn() };
  const service = new AgentTranscriptRetentionService(
    repository,
    new AgentTranscriptStoragePolicy(14, before.liveBytes - 1, 100, 120, 32 * 1024, 10, 60_000),
    logger,
    { now: () => new Date() },
  );

  const result = await service.runOnce();

  expect(result.deletedRows).toBe(0);
  expect((await db.query<{ count: number }>('SELECT count(*)::int AS count FROM agent_transcript_messages')).rows[0].count).toBe(1);
  expect((await repository.getStorageStats()).liveBytes).toBe(before.liveBytes);
  expect((await repository.getStorageStats()).rowCount).toBe(1);
  const correctedState = (await db.query<{ live_bytes: string | number; live_rows: string | number }>('SELECT live_bytes, live_rows FROM agent_transcript_storage_state WHERE singleton_id = 1')).rows[0];
  expect(Number(correctedState.live_bytes)).toBe(before.liveBytes);
  expect(Number(correctedState.live_rows)).toBe(1);
  expect(logger.warn).toHaveBeenCalledOnce();
});

// risk: parent custody — a late job/task row must annotate already-persisted prompt turns in the same transaction.
it('backfills job/task attribution onto earlier rows when a mapping arrives late', async() => {
  const { db, repository } = await fixture();
  await repository.appendBatch({
    threadId: 'worker-thread', logFile: '/logs/thread.jsonl', fileIdentity: '1:1',
    nextOffset: 10, forceReset: false, skippedWallet: 0, walletCallIds: [],
    messages: [{ ...message(0, { role: 'user', content: 'first prompt' }), thread_id: 'worker-thread', job_id: null, task_index: null, agent_id: null }],
  });
  await repository.appendBatch({
    threadId: 'worker-thread', logFile: '/logs/thread.jsonl', fileIdentity: '1:1',
    nextOffset: 20, forceReset: false, skippedWallet: 0, walletCallIds: [],
    jobTask: { job_id: 'job-late', task_index: 4, agent_id: 'codex' },
    messages: [{ ...message(10, { role: 'assistant', content: 'first answer' }), thread_id: 'worker-thread', job_id: 'job-late', task_index: 4, agent_id: 'codex' }],
  });

  const rows = (await db.query<{ job_id: string | null; task_index: number | null; agent_id: string | null }>('SELECT job_id, task_index, agent_id FROM agent_transcript_messages ORDER BY id')).rows;
  expect(rows).toEqual([
    { job_id: 'job-late', task_index: 4, agent_id: 'codex' },
    { job_id: 'job-late', task_index: 4, agent_id: 'codex' },
  ]);
});

// risk: worker attribution — thread id must resolve to the existing canonical job/task mapping.
it('loads job/task enrichment from agent_job_tasks by thread id', async() => {
  const { db, repository } = await fixture();
  await db.query('INSERT INTO agent_job_tasks (job_id, task_index, thread_id, agent_id) VALUES ($1,$2,$3,$4)', ['job-9', 4, 'worker-thread', 'codex']);

  await expect(repository.getJobTask('worker-thread')).resolves.toEqual({ job_id: 'job-9', task_index: 4, agent_id: 'codex' });
});

// Story: Transcript storage caps still reject an oversized batch when the singleton counter row is missing
// Asked: 2026-12-10 · Source: DB-HOT-PATHS-BRIEF.md S1 / Opus cross-company review
// Catches: a deleted storage-state row silently disabling the cap and committing transcript rows or cursor progress
it('rejects an oversized batch when the storage-state row is missing', async() => {
  const { db, repository } = await fixture();
  await db.exec('DELETE FROM agent_transcript_storage_state WHERE singleton_id = 1');

  await expect(repository.appendBatch({
    threadId: 'thread-1', logFile: '/logs/thread.jsonl', fileIdentity: '1:1',
    nextOffset: 100, forceReset: false, skippedWallet: 0, walletCallIds: [],
    maxStorageBytes: 1,
    messages: [message(0, { type: 'message', content: 'larger than one byte' })],
  })).rejects.toBeInstanceOf(AgentTranscriptStorageCapacityError);

  expect((await db.query<{ count: number }>('SELECT count(*)::int AS count FROM agent_transcript_messages')).rows[0].count).toBe(0);
  expect((await db.query<{ count: number }>('SELECT count(*)::int AS count FROM agent_transcript_cursors')).rows[0].count).toBe(0);
});

// Story: Non-reconciling transcript pruning uses the stored cap counter and decrements that same counter exactly
// Asked: 2026-12-10 · Source: DB-HOT-PATHS-BRIEF.md S1 / Opus cross-company review
// Catches: pruneOldest ignoring stored drift, reconciling despite opt-out, or replacing instead of decrementing stored bytes/rows
it('uses and decrements drifted stored counters when reconciliation is disabled', async() => {
  const { db, repository } = await fixture();
  await repository.appendBatch({
    threadId: 'thread-1', logFile: '/logs/thread.jsonl', fileIdentity: '1:1',
    nextOffset: 20, forceReset: false, skippedWallet: 0, walletCallIds: [],
    messages: [message(0, { type: 'message', content: 'eligible old row' })],
  });
  await db.exec("UPDATE agent_transcript_messages SET ingested_at = now() - interval '8 days'");
  const before = (await db.query<{ live_bytes: string; live_rows: string }>(
    'SELECT live_bytes::text AS live_bytes, live_rows::text AS live_rows FROM agent_transcript_storage_state WHERE singleton_id = 1',
  )).rows[0];
  const driftBytes = 50_000;
  const driftRows = 20;
  await db.query(`
    UPDATE agent_transcript_storage_state
    SET live_bytes = live_bytes + $1, live_rows = live_rows + $2
    WHERE singleton_id = 1
  `, [driftBytes, driftRows]);

  const result = await repository.pruneOldest({
    olderThan: '1970-01-01T00:00:00.000Z',
    maxLiveBytes: Number(before.live_bytes) + driftBytes - 1,
    limit: 1,
    reconcileLiveBytes: false,
  });

  expect(result.deletedRows).toBe(1);
  expect(result.deletedBytes).toBe(Number(before.live_bytes));
  const state = (await db.query<{ live_bytes: string; live_rows: string }>(
    'SELECT live_bytes::text AS live_bytes, live_rows::text AS live_rows FROM agent_transcript_storage_state WHERE singleton_id = 1',
  )).rows[0];
  expect(Number(state.live_bytes)).toBe(driftBytes);
  expect(Number(state.live_rows)).toBe(driftRows);
  expect((await db.query<{ count: number }>('SELECT count(*)::int AS count FROM agent_transcript_messages')).rows[0].count).toBe(0);
});
