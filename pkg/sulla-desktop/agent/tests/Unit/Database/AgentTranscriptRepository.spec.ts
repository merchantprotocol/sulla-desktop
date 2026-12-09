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
  return {
    thread_id: 'thread-1', source_offset: sourceOffset, line_sha256: `hash-${ sourceOffset }`,
    event_at: eventAt, event_type: 'message', role: 'user', job_id: 'job-1', task_index: 2,
    agent_id: 'agent-1', model: null, provider: null, raw_event: rawEvent,
  };
}

// risk: data loss — cursor and transcript rows must roll back together if any insert in the batch fails.
it('commits cursor advancement atomically with all transcript inserts', async() => {
  const { db, repository } = await fixture();
  await expect(repository.appendBatch({
    threadId: 'thread-1', logFile: '/logs/conv_thread-1.jsonl', fileIdentity: '1:1',
    nextOffset: 90, forceReset: false, skippedWallet: 0,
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
    nextOffset: 45, forceReset: false, skippedWallet: 0,
    messages: [message(0, { type: 'message', content: 'one' })],
  };

  expect(await repository.appendBatch(batch)).toBe(1);
  expect(await repository.appendBatch(batch)).toBe(0);
  expect((await db.query('SELECT count(*)::int AS count FROM agent_transcript_messages')).rows[0].count).toBe(1);
  expect((await repository.getCursor('thread-1'))?.byte_offset).toBe(45);
});

// risk: parent custody — both lookup paths must return complete worker transcript rows in source order.
it('reads transcripts by thread and by job/task in byte-offset order', async() => {
  const { repository } = await fixture();
  await repository.appendBatch({
    threadId: 'thread-1', logFile: '/logs/conv_thread-1.jsonl', fileIdentity: '1:1',
    nextOffset: 90, forceReset: false, skippedWallet: 0,
    messages: [message(45, { content: 'second' }), message(0, { content: 'first' })],
  });

  const byThread = await repository.listByThreadId('thread-1');
  const byTask = await repository.listByJobTask('job-1', 2);
  expect(byThread.map(row => Number(row.source_offset))).toEqual([0, 45]);
  expect(byTask.map(row => Number(row.source_offset))).toEqual([0, 45]);
});

// risk: worker attribution — thread id must resolve to the existing canonical job/task mapping.
it('loads job/task enrichment from agent_job_tasks by thread id', async() => {
  const { db, repository } = await fixture();
  await db.query('INSERT INTO agent_job_tasks (job_id, task_index, thread_id, agent_id) VALUES ($1,$2,$3,$4)', ['job-9', 4, 'worker-thread', 'codex']);

  await expect(repository.getJobTask('worker-thread')).resolves.toEqual({ job_id: 'job-9', task_index: 4, agent_id: 'codex' });
});
