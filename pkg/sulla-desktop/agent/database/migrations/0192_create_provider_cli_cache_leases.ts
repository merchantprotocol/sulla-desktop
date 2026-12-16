// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import type { PoolClient } from 'pg';

const PROVIDER_CLI_CACHE_MIGRATION_LOCK_CLASS = 1_398_030_412;
const PROVIDER_CLI_CACHE_MIGRATION_LOCK_OBJECT = 4_409_930;

/** Crash-visible cross-process lease rows for the versioned provider CLI cache. */
/**
 * Keep this as a function: DatabaseManager runs function-form migrations in a
 * transaction. Multiple starters can read the registry before either records
 * this migration, so the transaction-scoped fence serializes the DDL. The
 * unique migration name and ON CONFLICT DO NOTHING registry insert make the
 * post-commit record safe when both starters entered from a stale read.
 */
export const up = async(client: PoolClient): Promise<void> => {
  // The runner's transaction is READ COMMITTED (Postgres default), so each
  // command after waiting on the fence sees the preceding starter's committed
  // DDL. SET TRANSACTION is not allowed here: the runner may already have run
  // a statement-timeout query in this transaction.
  await client.query('SELECT pg_advisory_xact_lock($1::integer, $2::integer)', [
    PROVIDER_CLI_CACHE_MIGRATION_LOCK_CLASS,
    PROVIDER_CLI_CACHE_MIGRATION_LOCK_OBJECT,
  ]);
  await client.query(`
    CREATE TABLE IF NOT EXISTS provider_cli_cache_leases (
      lease_id UUID PRIMARY KEY,
      lease_mode TEXT NOT NULL CHECK (lease_mode IN ('shared', 'exclusive'))
    );
  `);
};

export const down = `DROP TABLE IF EXISTS provider_cli_cache_leases;`;
