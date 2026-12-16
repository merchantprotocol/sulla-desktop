// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import type { PoolClient } from 'pg';

const PROVIDER_CLI_CACHE_MIGRATION_LOCK_CLASS = 1_398_030_412;
const PROVIDER_CLI_CACHE_MIGRATION_LOCK_OBJECT = 4_409_930;

/**
 * Owner identity for provider CLI cache leases: the app session (one id per
 * Desktop process start), the process id and the creation time. Startup
 * recovery removes rows a previous session left behind, so a crash during an
 * exclusive prune can never block later launches. Rows written before this
 * column existed have a NULL session and are treated as a previous session.
 */
export const up = async(client: PoolClient): Promise<void> => {
  // Same transaction-scoped fence as 0192 so parallel starters serialize the DDL.
  await client.query('SELECT pg_advisory_xact_lock($1::integer, $2::integer)', [
    PROVIDER_CLI_CACHE_MIGRATION_LOCK_CLASS,
    PROVIDER_CLI_CACHE_MIGRATION_LOCK_OBJECT,
  ]);
  await client.query(`
    ALTER TABLE provider_cli_cache_leases
      ADD COLUMN IF NOT EXISTS owner_session_id TEXT,
      ADD COLUMN IF NOT EXISTS owner_pid INTEGER,
      ADD COLUMN IF NOT EXISTS created_at TIMESTAMPTZ NOT NULL DEFAULT now();
  `);
  await client.query(`
    CREATE INDEX IF NOT EXISTS provider_cli_cache_leases_owner_session_idx
      ON provider_cli_cache_leases (owner_session_id);
  `);
};

export const down = `
  DROP INDEX IF EXISTS provider_cli_cache_leases_owner_session_idx;
  ALTER TABLE provider_cli_cache_leases
    DROP COLUMN IF EXISTS created_at,
    DROP COLUMN IF EXISTS owner_pid,
    DROP COLUMN IF EXISTS owner_session_id;
`;
