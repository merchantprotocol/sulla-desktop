// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.
// Migration 0200 against real Postgres semantics (PGlite): requeues parked memory-writer threads once,
// and the logged undo removes exactly what it inserted.

import { PGlite } from '@electric-sql/pglite';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

import { up as inboxUp } from '@pkg/agent/database/migrations/0194_create_memory_writer_inbox';
import { RequeueParkedMemoryWriterThreads } from '@pkg/agent/database/migrations/0200_requeue_parked_memory_writer_threads';

let db: PGlite;
let log: ReturnType<typeof vi.spyOn>;

const DOMAINS = RequeueParkedMemoryWriterThreads.DOMAINS;
const run = () => RequeueParkedMemoryWriterThreads.up(db as any);
const inbox = async() => (await db.query<{ domain: string; thread_id: string }>(
  'SELECT domain, thread_id FROM memory_writer_inbox ORDER BY thread_id, domain')).rows;
const threadsIn = async() => [...new Set((await inbox()).map(r => r.thread_id))];
const txnTs = () => /txn_ts (.+)$/.exec(String(log.mock.calls.map(c => c[0]).filter(m => String(m).includes('Requeued parked')).at(-1)))![1];

const header = (id: string, thread: string, extra: { agent?: string; source?: string; deleted?: boolean } = {}) => db.query(
  `INSERT INTO conversation_history (id, thread_id, source, thread_state, deleted_at)
   VALUES ($1, $2, $3, $4::jsonb, ${ extra.deleted ? 'now()' : 'NULL' })`,
  [id, thread, extra.source ?? null, JSON.stringify({ thread: { agentId: extra.agent ?? null } })]);
const message = (conv: string, createdAt: string, role = 'user') => db.query(
  'INSERT INTO conversation_messages (conversation_id, role, created_at) VALUES ($1, $2, $3::timestamptz)', [conv, role, createdAt]);

beforeEach(async() => {
  db = new PGlite();
  log = vi.spyOn(console, 'log').mockImplementation(() => {});
  await db.exec(`
    CREATE TABLE conversation_history (id TEXT PRIMARY KEY, thread_id TEXT, source TEXT, thread_state JSONB, deleted_at TIMESTAMPTZ);
    CREATE TABLE conversation_messages (
      id BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY, conversation_id TEXT NOT NULL, seq BIGINT GENERATED ALWAYS AS IDENTITY,
      role TEXT NOT NULL, created_at TIMESTAMPTZ NOT NULL, deleted_at TIMESTAMPTZ);
    CREATE TABLE multi_domain_observation_bookmarks (domain TEXT NOT NULL, conversation_id TEXT NOT NULL, last_reviewed_seq BIGINT NOT NULL, PRIMARY KEY (domain, conversation_id));
    CREATE TABLE agent_definitions (slug TEXT PRIMARY KEY, config JSONB);
    INSERT INTO agent_definitions VALUES ('quiet', '{"injectObservations": false}'), ('loud', '{}');
  `);
  await db.exec(inboxUp);
  await header('c_live', 'thread_live');
  await message('c_live', '2026-12-16T07:00:00Z');
  await header('c_old', 'thread_old'); // only pre-outage messages
  await message('c_old', '2026-12-15T07:00:00Z');
  await header('c_job', 'thread_job', { source: 'thread-placeholder' });
  await message('c_job', '2026-12-16T07:00:00Z');
  await header('c_writer', 'memory-writer:world');
  await message('c_writer', '2026-12-16T07:00:00Z');
  await header('c_sub', 'subconscious_1');
  await message('c_sub', '2026-12-16T07:00:00Z');
  await header('c_quiet', 'thread_quiet', { agent: 'quiet' });
  await message('c_quiet', '2026-12-16T07:00:00Z');
  await header('c_loud', 'thread_loud', { agent: 'loud' });
  await message('c_loud', '2026-12-16T07:00:00Z');
  await header('c_gone', 'thread_gone', { deleted: true });
  await message('c_gone', '2026-12-16T07:00:00Z');
  await header('c_sysonly', 'thread_sysonly');
  await message('c_sysonly', '2026-12-16T07:00:00Z', 'system');
});
afterEach(async() => { log.mockRestore(); await db.close() });

// Story: Threads the memory writers parked during the 2026-12-16 outage are queued again for every domain still behind
// Asked: 2026-12-16 · Source: Product Owner chat, PR #4054 (migration 0200)
// Catches: a live chat thread left parked, or job/writer/opted-out/old/deleted threads flooding the writers
it('requeues every domain for live chat threads with unreviewed post-outage messages, and skips the rest', async() => {
  await run();
  expect(await threadsIn()).toEqual(['thread_live', 'thread_loud']);
  expect((await inbox()).filter(r => r.thread_id === 'thread_live').map(r => r.domain)).toEqual([...DOMAINS].sort());
});

// Story: A domain that already reviewed a thread is not requeued for it
// Asked: 2026-12-16 · Source: Product Owner chat, PR #4054
// Catches: re-reviewing messages the bookmark already covers
it('only queues domains whose bookmark is behind the thread', async() => {
  const { rows: [m] } = await db.query<{ seq: string }>('SELECT max(seq)::text AS seq FROM conversation_messages WHERE conversation_id = $1', ['c_live']);
  await db.query(`INSERT INTO multi_domain_observation_bookmarks VALUES ('world', 'c_live', $1), ('human', 'c_live', 0)`, [m.seq]);
  await run();
  const domains = (await inbox()).filter(r => r.thread_id === 'thread_live').map(r => r.domain);
  expect(domains).not.toContain('world');
  expect(domains).toContain('human');
  expect(domains).toHaveLength(DOMAINS.length - 1);
});

// Story: Migration 0200 is idempotent: running it again inserts nothing and leaves queued rows alone
// Asked: 2026-12-16 · Source: Product Owner chat, PR #4054
// Catches: a rerun duplicating rows, erroring on the primary key, or resetting a queued/claimed row
it('a second run inserts 0 rows and leaves existing rows untouched', async() => {
  await run();
  await db.query(`UPDATE memory_writer_inbox SET notify_count = 7, attempts = 3 WHERE domain = 'world' AND thread_id = 'thread_live'`);
  const before = await db.query('SELECT * FROM memory_writer_inbox ORDER BY domain, thread_id');
  await run();
  expect(log.mock.calls.at(-1)![0]).toContain('0 inbox rows');
  expect((await db.query('SELECT * FROM memory_writer_inbox ORDER BY domain, thread_id')).rows).toEqual(before.rows);
});

// Story: The documented undo removes exactly the rows 0200 inserted and nothing a writer or user queued since
// Asked: 2026-12-16 · Source: Product Owner chat, PR #4054
// Catches: an undo that deletes unrelated or already-claimed inbox rows, or leaves requeued rows behind
it('the logged undo deletes only the rows the migration inserted', async() => {
  await db.query(`INSERT INTO memory_writer_inbox (domain, thread_id, first_notified_at, last_notified_at) VALUES ('world', 'thread_other', '2026-12-16T09:00:00Z', '2026-12-16T09:00:00Z')`);
  await run();
  expect((await threadsIn()).sort()).toEqual(['thread_live', 'thread_loud', 'thread_other']);
  const ts = txnTs();
  await db.query(`UPDATE memory_writer_inbox SET claimed_batch_id='b', claimed_by='w', claimed_at=now(), claimed_generation=1 WHERE domain='agent' AND thread_id='thread_live'`);
  await db.query(
    `DELETE FROM memory_writer_inbox WHERE first_notified_at = $1 AND last_notified_at = $1 AND notify_count = 1 AND claimed_batch_id IS NULL`, [ts]);
  expect((await inbox()).map(r => `${ r.domain }:${ r.thread_id }`).sort()).toEqual(['agent:thread_live', 'world:thread_other']);
});
