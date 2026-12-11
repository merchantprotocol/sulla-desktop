// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import { PGlite } from '@electric-sql/pglite';
import { afterEach, describe, expect, it, vi } from 'vitest';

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

  // Story: Migration 0188 runs outside a transaction so PostgreSQL can build its index concurrently
  // Asked: 2026-12-10 · Source: DB-HOT-PATHS-BRIEF.md S2 / Opus cross-company review
  // Catches: the migration registry wrapping CREATE INDEX CONCURRENTLY in a transaction
  it('registers the backend-thread index migration as non-transactional', () => {
    expect(migrationsRegistry.find(migration => migration.name === '0188_conversation_backend_thread_index')?.transactional).toBe(false);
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

// Story: Migration 0188 repairs an invalid interrupted index before declaring the existing install migrated
// Asked: 2026-12-10 · Source: DB-HOT-PATHS-BRIEF.md S2 / Opus cross-company review
// Catches: an invalid same-named index preventing a clean rebuild
it('drops and rebuilds an invalid pre-existing backend-thread index', async() => {
  const queries: string[] = [];
  const client = {
    query: vi.fn(async(sql: string) => {
      queries.push(sql);
      if (sql.includes('pg_try_advisory_lock')) return { rows: [{ locked: true }] };
      if (sql.includes('FROM pg_index')) return { rows: [{ qualified_name: 'public.idx_conv_history_backend_thread_id', valid: false }] };
      return { rows: [] };
    }),
  };

  await ConversationBackendThreadIndex.up(client as never);

  expect(queries.some(sql => sql.includes('DROP INDEX CONCURRENTLY IF EXISTS public.idx_conv_history_backend_thread_id'))).toBe(true);
  expect(queries.some(sql => sql.includes('CREATE INDEX CONCURRENTLY idx_conv_history_backend_thread_id'))).toBe(true);
});

// Story: Migration 0188 always releases its session lock when index creation fails so a later startup can recover
// Asked: 2026-12-10 · Source: DB-HOT-PATHS-BRIEF.md S2 / Opus cross-company review
// Catches: failed CREATE INDEX leaving the advisory lock held for the database session
it('releases the migration advisory lock when index creation throws', async() => {
  const queries: string[] = [];
  const client = {
    query: vi.fn(async(sql: string) => {
      queries.push(sql);
      if (sql.includes('pg_try_advisory_lock')) return { rows: [{ locked: true }] };
      if (sql.includes('FROM pg_index')) return { rows: [] };
      if (sql.includes('CREATE INDEX CONCURRENTLY')) throw new Error('synthetic create failure');
      return { rows: [] };
    }),
  };

  await expect(ConversationBackendThreadIndex.up(client as never)).rejects.toThrow('synthetic create failure');
  expect(queries.at(-1)).toContain('pg_advisory_unlock');
});
