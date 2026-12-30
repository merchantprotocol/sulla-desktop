// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Praxeic Inc.
// SPDX-License-Identifier: GPL-2.0-or-later

import { PGlite } from '@electric-sql/pglite';
import { createHash } from 'node:crypto';
import { afterEach, expect, it, vi } from 'vitest';

import { up as createAgentTranscriptTables } from '@pkg/agent/database/migrations/0183_agent_transcript_messages';
import { down as unboundAgentTranscriptStorage, up as boundAgentTranscriptStorage } from '@pkg/agent/database/migrations/0187_bound_agent_transcript_storage';
import { AgentTranscriptStorageDeltasMigration } from '@pkg/agent/database/migrations/0208_agent_transcript_storage_deltas';
import { AgentTranscriptRepository, type AgentTranscriptMessageInput } from '@pkg/agent/database/models/AgentTranscriptRepository';
import { AgentTranscriptRetentionService } from '@pkg/agent/services/AgentTranscriptRetentionService';
import { AgentTranscriptStoragePolicy } from '@pkg/agent/services/AgentTranscriptStoragePolicy';

const databases: PGlite[] = [];

async function fixture(applyStorageMigration = true): Promise<{ db: PGlite; repository: AgentTranscriptRepository; transactionSql: string[] }> {
  const db = new PGlite();
  databases.push(db);
  await db.exec("CREATE TABLE conversation_history (id text primary key, thread_id text, log_file text, tags text[] NOT NULL DEFAULT '{}')");
  await db.exec(`
    CREATE TABLE agent_job_tasks (
      job_id text NOT NULL, task_index integer NOT NULL, thread_id text, agent_id text
    );
  `);
  await db.exec(createAgentTranscriptTables);
  await db.exec("ALTER TABLE agent_transcript_messages ADD COLUMN tags text[] NOT NULL DEFAULT '{}'");
  if (applyStorageMigration) {
    await db.exec(boundAgentTranscriptStorage);
    await AgentTranscriptStorageDeltasMigration.up({ query: (sql: string) => db.query(sql) } as never);
  }
  const transactionSql:string[] = [];
  const client = {
    query: async(sql: string, params: unknown[] = []) => (await db.query(sql, params)).rows,
    transaction: async<T>(callback: (transactionClient: { query: (sql: string, params?: unknown[]) => Promise<any> }) => Promise<T>) => {
      await db.exec('BEGIN');
      try {
        const result = await callback({ query: (sql, params = []) => { transactionSql.push(sql); return db.query(sql, params) } });
        await db.exec('COMMIT');
        return result;
      } catch (error) {
        await db.exec('ROLLBACK');
        throw error;
      }
    },
  };
  return { db, repository: new AgentTranscriptRepository(client as never), transactionSql };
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

// Story: Transcript ingestion avoids a singleton counter bottleneck while retaining exact accounting
// Asked: 2026-12-22 and 2026-12-23 · Sources: Chats survive a slow backend ACCEPTANCE.md A13; PR #4433 scenario 3
// Catches: each transcript insert updating the singleton, taking the exclusive prune lock while folding, or consuming a delta twice
it('records append deltas and folds them into storage stats exactly once', async() => {
  const { db, repository, transactionSql } = await fixture();
  await repository.appendBatch({
    threadId: 'thread-1', logFile: '/logs/thread.jsonl', fileIdentity: '1:1',
    nextOffset: 40, forceReset: false, skippedWallet: 0, walletCallIds: [],
    messages: [message(0, { content: 'one' }), message(20, { content: 'two' })],
  });

  const beforeFold = (await db.query<{ live_rows: string | number }>(
    'SELECT live_rows FROM agent_transcript_storage_state WHERE singleton_id=1',
  )).rows[0];
  const pending = (await db.query<{ delta_rows: string | number }>(
    'SELECT delta_rows FROM agent_transcript_storage_deltas',
  )).rows;
  expect(Number(beforeFold.live_rows)).toBe(0);
  expect(pending.map(row => Number(row.delta_rows))).toEqual([2]);

  transactionSql.length = 0;
  const first = await repository.getStorageStats();
  const second = await repository.getStorageStats();
  expect(first.rowCount).toBe(2);
  expect(second).toEqual(first);
  expect(transactionSql.some(sql => sql.includes('pg_advisory_xact_lock_shared'))).toBe(true);
  expect(transactionSql.some(sql => /pg_advisory_xact_lock\(/.test(sql))).toBe(false);
  expect((await db.query<{ count: number }>(
    'SELECT count(*)::int AS count FROM agent_transcript_storage_deltas',
  )).rows[0].count).toBe(0);
});

// Story: Transcript writes and cursor advancement continue beyond the former aggregate byte cap
// Asked: 2026-12-15 · Source: ACCEPTANCE-transcript-rolling-trim.md A1
// Catches: reintroducing an aggregate capacity rejection that stops recording or strands the cursor
it('continues appending and advancing the cursor beyond the former byte cap', async() => {
  const { db, repository } = await fixture();
  const payload = 'x'.repeat(4096);
  for (let index = 0; index < 3; index += 1) {
    await expect(repository.appendBatch({
      threadId: 'thread-1', logFile: '/logs/conv_thread-1.jsonl', fileIdentity: '1:1',
      nextOffset: (index + 1) * 5000, forceReset: false, skippedWallet: 0, walletCallIds: [],
      messages: [message(index * 5000, { type: 'message', content: `${ payload }-${ index }` })],
    })).resolves.toBe(1);
  }

  expect((await repository.getCursor('thread-1'))?.byte_offset).toBe(15_000);
  expect((await db.query<{ count: number }>('SELECT count(*)::int AS count FROM agent_transcript_messages')).rows[0].count).toBe(3);
});

// Story: Retention uses database time and event time, oldest first, with ingested-time fallback
// Asked: 2026-12-15 · Source: ACCEPTANCE-transcript-rolling-trim.md A2
// Catches: application-clock cutoffs, ingestion-time ordering, NULL event-time loss, or unbounded deletes
it('prunes event-old rows oldest-first in bounded batches with NULL fallback', async() => {
  const { db, repository } = await fixture();
  const append = (offset: number, content: string, eventAt: string | null) => repository.appendBatch({
    threadId: 'thread-1', logFile: '/logs/thread.jsonl', fileIdentity: '1:1',
    nextOffset: offset + 20, forceReset: false, skippedWallet: 0, walletCallIds: [],
    messages: [message(offset, { type: 'message', content }, eventAt)],
  });
  await append(0, 'oldest-event', '2000-01-01T00:00:00.000Z');
  await append(20, 'old-null', null);
  await append(40, 'recent-event', new Date(Date.now() + 86_400_000).toISOString());
  await db.exec("UPDATE agent_transcript_messages SET ingested_at=now()-interval '8 days' WHERE raw_event->>'content'='old-null'");

  expect((await repository.pruneOldest({ retentionAgeDays: 7, limit: 1 })).deletedRows).toBe(1);
  expect((await db.query<{ content: string }>("SELECT raw_event->>'content' AS content FROM agent_transcript_messages ORDER BY id")).rows.map(row => row.content)).toEqual(['old-null', 'recent-event']);
  expect((await repository.pruneOldest({ retentionAgeDays: 7, limit: 1 })).deletedRows).toBe(1);
  expect((await repository.getStorageStats()).rowCount).toBe(1);
});

// Story: Freshly ingested backfills with old event timestamps are immediately retention-eligible
// Asked: 2026-12-15 · Source: ACCEPTANCE-transcript-rolling-trim.md A3
// Catches: retention keying only on ingested_at and preserving stale backfill rows for seven extra days
it('trims a freshly ingested old-event backfill', async() => {
  const { repository } = await fixture();
  await repository.appendBatch({
    threadId: 'thread-1', logFile: '/logs/backfill.jsonl', fileIdentity: '1:1',
    nextOffset: 50, forceReset: false, skippedWallet: 0, walletCallIds: [],
    messages: [message(0, { type: 'message', content: 'late backfill' }, '2001-01-01T00:00:00.000Z')],
  });
  expect((await repository.pruneOldest({ retentionAgeDays: 7, limit: 2000 })).deletedRows).toBe(1);
  expect((await repository.getStorageStats()).rowCount).toBe(0);
});

// risk: transcript data loss — a CLI prompt snapshot must outlive the retention horizon by the full reuse window.
it('keeps a CLI prompt snapshot until every reference can age out of retention', async() => {
  const { db, repository } = await fixture();
  const snapshotId = 'cli-prompt-snapshot';
  const snapshot = {
    ...message(0, {
      type: 'prompt_snapshot', snapshotId, snapshotSource: 'cli_event_prompt',
      snapshotField: 'prompt', payload: { prompt: 'reused prompt' },
    }),
    event_type: 'prompt_snapshot',
  };
  const reference = {
    ...message(20, {
      type: 'cli_event', direction: 'prompt', promptRef: snapshotId,
      promptFieldRefs: { prompt: snapshotId }, event: { type: 'prompt' },
    }),
    event_type: 'cli_event',
  };
  await repository.appendBatch({
    threadId: 'thread-1', logFile: '/logs/thread.jsonl', fileIdentity: '1:1',
    nextOffset: 40, forceReset: false, skippedWallet: 0, walletCallIds: [],
    messages: [snapshot, reference],
  });
  await db.exec(`
    UPDATE agent_transcript_messages
    SET event_at = CASE
      WHEN event_type = 'prompt_snapshot' THEN now() - interval '3 days 23 hours'
      ELSE now() - interval '2 days 23 hours'
    END
  `);

  await repository.pruneOldest({ retentionAgeDays: 3, limit: 10 });
  const retained = (await db.query<{ event_type: string | null; raw_event: Record<string, unknown> }>(
    'SELECT event_type, raw_event FROM agent_transcript_messages ORDER BY id',
  )).rows;
  expect(retained.map(row => row.event_type)).toEqual(['prompt_snapshot', 'cli_event']);
  expect(retained[0].raw_event.snapshotId).toBe(snapshotId);

  await db.exec(`
    UPDATE agent_transcript_messages
    SET event_at = CASE
      WHEN event_type = 'prompt_snapshot' THEN now() - interval '4 days 1 hour'
      ELSE now() - interval '3 days 1 hour'
    END
  `);
  expect((await repository.pruneOldest({ retentionAgeDays: 3, limit: 10 })).deletedRows).toBe(2);
});

// Story: A restart between bounded retention batches leaves live row and byte accounting exact
// Asked: 2026-12-15 · Source: ACCEPTANCE-transcript-rolling-trim.md A9
// Catches: restart-mid-sweep counter drift or a later reconciling sweep double-decrementing prior deletes
it('keeps counters exact when retention restarts between bounded batches', async() => {
  const { db, repository } = await fixture();
  await repository.appendBatch({
    threadId: 'thread-1', logFile: '/logs/thread.jsonl', fileIdentity: '1:1',
    nextOffset: 40, forceReset: false, skippedWallet: 0, walletCallIds: [],
    messages: [message(0, { content: 'one' }, '2000-01-01T00:00:00.000Z'), message(20, { content: 'two' }, '2000-01-02T00:00:00.000Z')],
  });
  const before = await repository.getStorageStats();
  const firstBytes = Number((await db.query<{ storage_bytes: string }>('SELECT storage_bytes::text AS storage_bytes FROM agent_transcript_messages ORDER BY id LIMIT 1')).rows[0].storage_bytes);
  const result = await repository.pruneOldest({ retentionAgeDays: 7, limit: 1, reconcileLiveBytes: false });
  const after = await repository.getStorageStats();
  expect(result).toEqual({ deletedRows: 1, deletedBytes: firstBytes });
  expect(after.rowCount).toBe(1);
  expect(after.liveBytes).toBe(before.liveBytes - firstBytes);

  // A new repository instance represents a process restart between batches.
  // Use the same durable database through the fixture repository's public pruning path;
  // the default reconciliation on the resumed sweep must leave exact zero counters.
  await repository.pruneOldest({ retentionAgeDays: 7, limit: 1 });
  expect((await repository.getStorageStats())).toMatchObject({ liveBytes: 0, rowCount: 0 });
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
  await repository.getStorageStats();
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
    retentionAgeDays: 7,
    limit: 1,
    reconcileLiveBytes: false,
  });

  expect(result.deletedRows).toBe(1);
  expect(result.deletedBytes).toBe(Number(before.live_bytes));
  const state = await repository.getStorageStats();
  expect(state.liveBytes).toBe(driftBytes);
  expect(state.rowCount).toBe(driftRows);
  expect((await db.query<{ count: number }>('SELECT count(*)::int AS count FROM agent_transcript_messages')).rows[0].count).toBe(0);
});

// Story: Agent transcript lines are saved exactly once and retention accounting stays exact when the DB is slow
// Asked: 2026-12-23 · Source: slow-backend follow-ups epic, PR #4492 test brief
// Catches: batched JSONB decoding losing NULLs/tags, duplicate hashes inserting twice, or storage deltas disagreeing with inserted rows
it('inserts a 200-row direct batch idempotently with exact storage deltas', async() => {
  const { db, repository } = await fixture();
  const rows = Array.from({ length: 200 }, (_, index): AgentTranscriptMessageInput => ({
    ...message(index, { type: 'message', content: `row-${ index }` }),
    line_sha256: `hash-${ Math.floor(index / 2) }`,
    event_at: index % 2 ? null : '2026-12-23T00:00:00.000Z',
    role: index % 3 ? 'assistant' : null,
    job_id: null,
    task_index: null,
    agent_id: null,
    model: null,
    provider: null,
    raw_line: index % 5 ? null : Buffer.from(`row-${ index }`).toString('base64'),
    tags: index % 2 ? ['slow', 'backend'] : [],
  }));
  const batch = { threadId: 'thread-1', messages: rows, walletCallIds: [], skippedWallet: 0 };

  const inserted = await repository.insertDirectBatch(batch);
  const firstDelta = (await db.query<{ rows: string }>('SELECT COALESCE(sum(delta_rows), 0)::text AS rows FROM agent_transcript_storage_deltas')).rows[0];
  expect(inserted).toBe(100);
  expect(Number(firstDelta.rows)).toBe(inserted);
  expect((await db.query<{ tags: string[] }>("SELECT tags FROM agent_transcript_messages WHERE line_sha256='hash-0'")).rows[0].tags).toEqual([]);

  expect(await repository.insertDirectBatch(batch)).toBe(0);
  const afterReplay = (await db.query<{ rows: string }>('SELECT COALESCE(sum(delta_rows), 0)::text AS rows FROM agent_transcript_storage_deltas')).rows[0];
  expect(Number(afterReplay.rows)).toBe(inserted);
});
