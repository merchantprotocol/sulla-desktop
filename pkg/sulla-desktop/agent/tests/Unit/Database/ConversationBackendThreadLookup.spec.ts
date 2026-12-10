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
