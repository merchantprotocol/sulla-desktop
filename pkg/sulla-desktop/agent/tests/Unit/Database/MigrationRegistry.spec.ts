// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import { PGlite } from '@electric-sql/pglite';
import { afterEach, describe, expect, it } from 'vitest';

import { migrationsRegistry } from '../../../database/migrations';
import { up as awarenessMigration } from '../../../database/migrations/0172_agent_awareness_setting';
import { ConversationBackendThreadIndex } from '../../../database/migrations/0188_conversation_backend_thread_index';
import { AgentAwarenessDefaults } from '../../../services/AgentAwarenessDefaults';

const databases: PGlite[] = [];

afterEach(async() => {
  await Promise.all(databases.splice(0).map(database => database.close()));
});

describe('migration registry', () => {
  it('keeps the agent-awareness migration on its unique 0172 ledger name', () => {
    const migrationNames = migrationsRegistry.map(migration => migration.name);

    expect(migrationNames).toContain('0172_agent_awareness_setting');
    expect(migrationNames).not.toContain('0171_agent_awareness_setting');
    expect(new Set(migrationNames).size).toBe(migrationNames.length);
  });

  it('backfills defaults from the shared built-in slug lists', () => {
    expect(awarenessMigration).toContain(`slug IN (${ AgentAwarenessDefaults.DEFAULT_OFF_AGENT_SLUG_SQL })`);
    expect(awarenessMigration).toContain(`slug IN (${ AgentAwarenessDefaults.DEFAULT_ON_AGENT_SLUG_SQL })`);
  });
});

// Story: Existing installs apply migrations 0188+ cleanly and can reverse them without losing conversation history
// Asked: 2026-12-10 · Source: DB-HOT-PATHS-BRIEF.md S2 / ACCEPTANCE-db-hot-paths.md
// Catches: invalid expression-index SQL, a non-idempotent up/down path, an index left after rollback, or changed existing rows
it('applies and reverses the backend-thread index on a populated existing install', async() => {
  const db = new PGlite();
  databases.push(db);
  await db.exec(`
    CREATE TABLE conversation_history (
      id text PRIMARY KEY,
      type text NOT NULL,
      thread_state jsonb
    );
    INSERT INTO conversation_history (id, type, thread_state) VALUES
      ('tab-1', 'chat', '{"thread":{"backendThreadId":"backend-1"}}'::jsonb),
      ('tab-2', 'chat', '{"thread":{"backendThreadId":"backend-2"}}'::jsonb);
  `);
  const client = {
    query: async<T = any>(sql: string, params: any[] = []) => {
      if (sql.includes('pg_try_advisory_lock')) return { rows: [{ locked: true } as T], rowCount: 1 };
      if (sql.includes('pg_advisory_unlock')) return { rows: [{ pg_advisory_unlock: true } as T], rowCount: 1 };
      // PGlite has no concurrent-index mode; execute the identical index definition synchronously.
      return db.query<T>(sql.replace('INDEX CONCURRENTLY', 'INDEX'), params);
    },
  };

  await ConversationBackendThreadIndex.up(client as never);
  await ConversationBackendThreadIndex.up(client as never);
  const indexed = (await db.query<{ indexname: string }>(
    "SELECT indexname FROM pg_indexes WHERE tablename='conversation_history' AND indexname='idx_conv_history_backend_thread_id'",
  )).rows;
  expect(indexed).toEqual([{ indexname: 'idx_conv_history_backend_thread_id' }]);
  expect((await db.query<{ id: string }>('SELECT id FROM conversation_history ORDER BY id')).rows).toEqual([
    { id: 'tab-1' }, { id: 'tab-2' },
  ]);

  await ConversationBackendThreadIndex.down(client as never);
  await ConversationBackendThreadIndex.down(client as never);
  expect((await db.query(
    "SELECT indexname FROM pg_indexes WHERE tablename='conversation_history' AND indexname='idx_conv_history_backend_thread_id'",
  )).rows).toEqual([]);
  expect((await db.query<{ count: number }>('SELECT count(*)::int AS count FROM conversation_history')).rows[0].count).toBe(2);
});
