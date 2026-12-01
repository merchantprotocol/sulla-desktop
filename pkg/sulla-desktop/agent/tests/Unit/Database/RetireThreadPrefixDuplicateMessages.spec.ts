// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.
// Migration 0178 against real Postgres semantics (PGlite): only exact duplicates saved under a second
// thread prefix of the same conversation are retired, and `down` restores exactly those rows.

import { PGlite } from '@electric-sql/pglite';
import { afterEach, beforeEach, expect, it } from 'vitest';

import { down, up } from '@pkg/agent/database/migrations/0178_retire_thread_prefix_duplicate_messages';

let db: PGlite;

const live = async(conversation: string) => (await db.query<{ id: string }>(
  'SELECT id FROM conversation_messages WHERE conversation_id = $1 AND deleted_at IS NULL ORDER BY id', [conversation])).rows.map(row => row.id);
const count = async(conversation: string) => (await db.query<{ message_count: number }>(
  'SELECT message_count FROM conversation_history WHERE id = $1', [conversation])).rows[0].message_count;
const insert = (id: string, conversation: string, payload: unknown, deleted = false) => db.query(
  `INSERT INTO conversation_messages (id, conversation_id, payload, deleted_at) VALUES ($1, $2, $3::jsonb, ${ deleted ? 'now()' : 'NULL' })`,
  [id, conversation, JSON.stringify(payload)]);

beforeEach(async() => {
  db = new PGlite();
  await db.exec(`
    CREATE TABLE conversation_history (id TEXT PRIMARY KEY, thread_id TEXT, message_count INTEGER NOT NULL DEFAULT 0);
    CREATE TABLE conversation_messages (
      id TEXT PRIMARY KEY, conversation_id TEXT NOT NULL REFERENCES conversation_history(id),
      seq BIGINT GENERATED ALWAYS AS IDENTITY, payload JSONB,
      updated_at TIMESTAMPTZ NOT NULL DEFAULT now(), deleted_at TIMESTAMPTZ
    );
    INSERT INTO conversation_history (id, thread_id) VALUES ('tab_a', 't_new'), ('tab_b', 't_b');
  `);
  // tab_a: the original save under t_old, then the relaunch re-saved m1/m2 under t_new.
  await insert('t_old:m0', 'tab_a', { id: 'm0', text: 'zero' });
  await insert('t_old:m1', 'tab_a', { id: 'm1', text: 'one' });
  await insert('t_old:m2', 'tab_a', { id: 'm2', text: 'two', status: 'running' });
  await insert('t_new:m1', 'tab_a', { id: 'm1', text: 'one' });
  await insert('t_new:m2', 'tab_a', { id: 'm2', text: 'two', status: 'ok' });
  await insert('t_new:m3', 'tab_a', { id: 'm3', text: 'three' });
  // tab_b: same message and payload as tab_a, but another conversation — not a duplicate.
  await insert('t_b:m1', 'tab_b', { id: 'm1', text: 'one' });
  // An already-deleted copy is never touched or recorded.
  await insert('t_gone:m3', 'tab_a', { id: 'm3', text: 'three' }, true);
});
afterEach(async() => { await db.close() });

// risk: data integrity — retire only exact cross-prefix duplicates, keep the copy the tab still writes, recount.
it('retires the older exact duplicate, keeps differing payloads and other conversations, and recounts', async() => {
  await db.exec(up);
  expect(await live('tab_a')).toEqual(['t_new:m1', 't_new:m2', 't_new:m3', 't_old:m0', 't_old:m2']);
  expect(await live('tab_b')).toEqual(['t_b:m1']);
  expect(await count('tab_a')).toBe(5);
  const retired = (await db.query<{ message_id: string; kept_id: string }>('SELECT message_id, kept_id FROM conversation_message_prefix_dupes_retired')).rows;
  expect(retired).toEqual([{ message_id: 't_old:m1', kept_id: 't_new:m1' }]);
});

// risk: data loss — the cleanup must be fully reversible.
it('down restores exactly the retired rows and the count', async() => {
  await db.exec(up);
  await db.exec(down);
  expect(await live('tab_a')).toEqual(['t_new:m1', 't_new:m2', 't_new:m3', 't_old:m0', 't_old:m1', 't_old:m2']);
  expect(await count('tab_a')).toBe(6);
  expect(await live('tab_b')).toEqual(['t_b:m1']);
  expect((await db.query(`SELECT to_regclass('conversation_message_prefix_dupes_retired') AS t`)).rows[0]).toEqual({ t: null });
});
