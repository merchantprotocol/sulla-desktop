// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import { PGlite } from '@electric-sql/pglite';
import { afterEach, expect, it } from 'vitest';

import { findSelectedAgentWith, resolveLinkedHeaderIds } from '@pkg/agent/database/models/ConversationThreadStore';

const databases: PGlite[] = [];

afterEach(async() => {
  await Promise.all(databases.splice(0).map(database => database.close()));
});

// Story: Backend-thread lookups return the same rows whether the backend id is stored as thread_id or inside thread_state
// Asked: 2026-12-10 · Source: DB-HOT-PATHS-BRIEF.md S3 / ACCEPTANCE-db-hot-paths.md
// Catches: the backend-thread expression index changing linked-header results or the thread_id OR backendThreadId lookup
it('resolves linked headers and selected agents through both backend-thread lookup paths', async() => {
  const db = new PGlite();
  databases.push(db);
  await db.exec(`
    CREATE TABLE conversation_history (
      id text PRIMARY KEY,
      thread_id text,
      type text NOT NULL,
      source text,
      deleted_at timestamptz,
      last_active_at timestamptz,
      thread_state jsonb
    )
  `);
  await db.query(`
    INSERT INTO conversation_history (id, thread_id, type, source, deleted_at, last_active_at, thread_state)
    VALUES
      ('linked-tab', 'local-tab', 'chat', 'desktop', NULL, now(),
        '{"thread":{"id":"local-tab","backendThreadId":"backend-1","agentId":"codex"}}'::jsonb),
      ('direct-backend', 'backend-1', 'chat', 'desktop', NULL, now() - interval '1 minute',
        '{"thread":{"id":"backend-1","agentId":"codex"}}'::jsonb),
      ('placeholder', 'backend-1', 'chat', 'thread-placeholder', NULL, now(),
        '{"thread":{"id":"backend-1","backendThreadId":"backend-1","agentId":"codex"}}'::jsonb),
      ('deleted-tab', 'deleted-local', 'chat', 'desktop', now(), now(),
        '{"thread":{"id":"deleted-local","backendThreadId":"backend-1","agentId":"other"}}'::jsonb)
  `);
  const queryable = { query: (sql: string, params?: any[]) => db.query(sql, params) };

  await expect(resolveLinkedHeaderIds(queryable, 'backend-1')).resolves.toEqual([
    { id: 'linked-tab', localThreadId: 'local-tab' },
  ]);
  await expect(findSelectedAgentWith(queryable, 'backend-1')).resolves.toBe('codex');
});

// Story: Every backend-thread lookup keeps using the expression index instead of scanning conversation history
// Asked: 2026-12-10 · Source: DB-HOT-PATHS-BRIEF.md S3 / Opus cross-company review
// Catches: a lookup predicate drifting away from migration 0188 so opening, linking, persona, or report reads scan the table
it('plans all backend-thread lookup shapes with the migration indexes', async() => {
  const { ConversationBackendThreadIndex } = await import('@pkg/agent/database/migrations/0188_conversation_backend_thread_index');
  const db = new PGlite();
  databases.push(db);
  await db.exec(`
    CREATE TABLE conversation_history (
      id text PRIMARY KEY,
      thread_id text,
      type text NOT NULL,
      source text,
      deleted_at timestamptz,
      last_active_at timestamptz,
      thread_state jsonb
    );
    CREATE INDEX idx_conv_history_thread_id ON conversation_history (thread_id);
    CREATE TABLE conversation_messages (
      id text PRIMARY KEY,
      conversation_id text,
      kind text,
      payload jsonb,
      deleted_at timestamptz,
      position integer,
      seq bigint
    );
    INSERT INTO conversation_history (id, thread_id, type, source, last_active_at, thread_state)
    VALUES ('tab-1', 'local-1', 'chat', 'desktop', now(),
      '{"thread":{"id":"local-1","backendThreadId":"backend-1","agentId":"codex"}}'::jsonb);
  `);
  const client = {
    query: async<T = any>(sql: string, params: any[] = []) => {
      if (sql.includes('pg_try_advisory_lock')) return { rows: [{ locked: true } as T], rowCount: 1 };
      if (sql.includes('pg_advisory_unlock')) return { rows: [{ pg_advisory_unlock: true } as T], rowCount: 1 };
      return db.query<T>(sql.replace('INDEX CONCURRENTLY', 'INDEX'), params);
    },
  };
  await ConversationBackendThreadIndex.up(client as never);
  await db.exec('SET enable_seqscan = off');

  const queries = [
    `SELECT id, thread_state->'thread'->>'id' AS ui_thread_id
     FROM conversation_history
     WHERE deleted_at IS NULL AND type = 'chat' AND thread_state IS NOT NULL
       AND thread_state->'thread'->>'backendThreadId' = $1
     ORDER BY last_active_at DESC NULLS LAST LIMIT 1`,
    `SELECT id, thread_state->'thread'->>'id' AS local_thread_id FROM conversation_history
     WHERE type = 'chat' AND deleted_at IS NULL
       AND source IS DISTINCT FROM 'thread-placeholder'
       AND thread_state->'thread'->>'backendThreadId' = $1
       AND NULLIF(thread_state->'thread'->>'id', '') IS NOT NULL
     ORDER BY last_active_at DESC NULLS LAST`,
    `SELECT DISTINCT NULLIF(BTRIM(thread_state->'thread'->>'agentId'), '') AS agent_id
     FROM conversation_history
     WHERE type = 'chat' AND deleted_at IS NULL AND thread_state IS NOT NULL
       AND (thread_id = $1 OR thread_state->'thread'->>'backendThreadId' = $1)`,
    `WITH requested_header AS (
       SELECT h.id FROM conversation_history h
       WHERE (h.id = $2 OR h.thread_id = $2)
         AND (h.id = $1 OR h.thread_id = $1
           OR h.thread_state->'thread'->>'id' = $1
           OR h.thread_state->'thread'->>'backendThreadId' = $1)
         AND h.type = 'chat'
       ORDER BY (h.id = $2) DESC, (h.source IS DISTINCT FROM 'thread-placeholder') DESC,
                h.last_active_at DESC NULLS LAST LIMIT 1
     )
     SELECT m.payload->>'id' AS message_id, m.payload#>'{result,items}' AS items
     FROM conversation_messages m JOIN requested_header h ON h.id = m.conversation_id
     WHERE m.kind = 'proactive' AND m.deleted_at IS NULL
       AND jsonb_typeof(m.payload#>'{result,items}') = 'array'
     ORDER BY m.position, m.seq`,
  ];

  const plans = await Promise.all(queries.map(async(sql, index) => {
    const params = index === 3 ? ['backend-1', 'tab-1'] : ['backend-1'];
    const rows = (await db.query<Record<string, unknown>>(`EXPLAIN ${ sql }`, params)).rows;
    return rows.flatMap(row => Object.values(row)).join('\n');
  }));
  expect(plans[0]).toContain('idx_conv_history_backend_thread_id');
  expect(plans[1]).toContain('idx_conv_history_backend_thread_id');
  expect(plans[2]).toContain('idx_conv_history_backend_thread_id');
  expect(plans[3]).toMatch(/idx_conv_history_(backend_thread_id|thread_id)|conversation_history_pkey/);
});
