// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import { PGlite } from '@electric-sql/pglite';
import { afterEach, expect, it } from 'vitest';

import { up as createAgentTranscriptTables } from '@pkg/agent/database/migrations/0183_agent_transcript_messages';
import { AgentTranscriptRepository, type AgentTranscriptMessageInput } from '@pkg/agent/database/models/AgentTranscriptRepository';

const databases: PGlite[] = [];

async function fixture(): Promise<{ db: PGlite; repository: AgentTranscriptRepository }> {
  const db = new PGlite();
  databases.push(db);
  await db.exec('CREATE TABLE conversation_history (id text primary key, log_file text)');
  await db.exec(`
    CREATE TABLE agent_job_tasks (
      job_id text NOT NULL, task_index integer NOT NULL, thread_id text, agent_id text
    );
  `);
  await db.exec(createAgentTranscriptTables);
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

function message(sourceOffset: number, rawEvent: unknown, eventAt: string | null = null): AgentTranscriptMessageInput {
  const line = JSON.stringify(rawEvent);
  return {
    thread_id: 'thread-1', file_identity: '1:1', source_offset: sourceOffset,
    line_sha256: `hash-${ sourceOffset }`, raw_line: Buffer.from(line, 'utf8').toString('base64'),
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

  expect((await db.query('SELECT count(*)::int AS count FROM agent_transcript_messages')).rows[0].count).toBe(0);
  expect((await db.query('SELECT count(*)::int AS count FROM agent_transcript_cursors')).rows[0].count).toBe(0);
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
  expect((await db.query('SELECT count(*)::int AS count FROM agent_transcript_messages')).rows[0].count).toBe(1);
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

// risk: data loss — force-reset generations at the same byte offset must both be retained and read in ingestion order.
it('uses file identity in the deduplication key and id order across generations', async() => {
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
  expect((await db.query('SELECT file_identity FROM agent_transcript_messages ORDER BY id')).rows.map(row => row.file_identity)).toEqual(['1:1', '2:2']);
});

// risk: data loss — one NUL or lone-surrogate value must not poison a transactional transcript batch.
it('stores exact raw lines while escaping JSONB-incompatible NUL and lone-surrogate values', async() => {
  const { db, repository } = await fixture();
  const nulRawEvent = { type: 'message', content: 'nul\u0000value' };
  const surrogateRawEvent = { type: 'message', content: 'lone\ud800value' };
  const nulLine = JSON.stringify(nulRawEvent);
  const surrogateLine = JSON.stringify(surrogateRawEvent);
  const makeMessage = (sourceOffset: number, rawEvent: unknown, line: string): AgentTranscriptMessageInput => ({
    ...message(sourceOffset, rawEvent),
    raw_line: Buffer.from(line, 'utf8').toString('base64'),
  });

  await repository.appendBatch({
    threadId: 'thread-1', logFile: '/logs/thread.jsonl', fileIdentity: '1:1',
    nextOffset: 100, forceReset: false, skippedWallet: 0, walletCallIds: [],
    messages: [makeMessage(0, nulRawEvent, nulLine), makeMessage(50, surrogateRawEvent, surrogateLine)],
  });

  const rows = (await db.query('SELECT raw_event, raw_line, raw_event_error FROM agent_transcript_messages ORDER BY id')).rows;
  expect(rows.map(row => Buffer.from(row.raw_line, 'base64').toString('utf8'))).toEqual([nulLine, surrogateLine]);
  expect(rows.map(row => row.raw_event_error)).toEqual(['unsafe_unicode_escaped', 'unsafe_unicode_escaped']);
  expect(rows[0].raw_event.content).toBe('nul\\u0000value');
  expect(rows[1].raw_event.content).toBe('lone\\ud800value');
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

  const rows = (await db.query('SELECT job_id, task_index, agent_id FROM agent_transcript_messages ORDER BY id')).rows;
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
