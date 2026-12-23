// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { readdir, readFile } from 'node:fs/promises';
import { resolve } from 'node:path';

import type { Database } from '../db.js';
import { PostgresVaultSchemaMigrationRepository } from '../repositories/PostgresVaultSchemaMigrationRepository.js';

/**
 * Applies services/sulla-vault/migrations/NNN_*.sql in order under an advisory
 * lock. Ordinary migrations and ledger writes are transactional; migrations
 * marked for concurrent index creation are run outside a transaction while a
 * session lock keeps other migrators from racing. `moduleDir` is the directory
 * of the compiled db module (src/ or dist/); migrations are looked up next to it.
 */
export class VaultMigrator {
  private static readonly NON_TRANSACTIONAL_INDEX = /^-- SULLA-NON-TRANSACTIONAL-INDEX: ([a-z][a-z0-9_]*)\r?$/im;

  constructor(private readonly moduleDir: string) {}

  async migrate(db: Database): Promise<void> {
    const here = this.moduleDir;
    let dir: string | undefined;
    let files: string[] = [];
    for (const candidate of [resolve(here, '../migrations'), resolve(here, '../../migrations')]) {
      try {
        files = (await readdir(candidate)).filter((f) => /^\d{3}_.+\.sql$/.test(f)).sort();
        if (files.length) {
          dir = candidate;
          break;
        }
      } catch {
        // Try the source-tree path after the container path.
      }
    }
    if (!dir) {
      throw new Error('Could not find vault migrations');
    }
    const client = await db.connect();
    const ledger = new PostgresVaultSchemaMigrationRepository(client);
    let transactionOpen = false;
    let sessionLockHeld = false;
    try {
      await ledger.begin();
      transactionOpen = true;
      await ledger.lock();
      for (const file of files) {
        const version = file.replace(/\.sql$/, '');
        // 001 creates vault_schema_migrations itself, so it always runs (it is idempotent).
        if (version !== '001_initial') {
          if (await ledger.isApplied(version)) continue;
        }
        const script = await readFile(resolve(dir, file), 'utf8');
        const concurrentIndex = script.match(VaultMigrator.NON_TRANSACTIONAL_INDEX);
        if (!concurrentIndex) {
          await ledger.runScript(script);
          await ledger.recordApplied(version);
          continue;
        }

        // Hold a session lock across the commit/build/ledger transactions. The
        // xact lock alone would leave a gap for another migrator to race the DDL.
        await ledger.lockSession();
        sessionLockHeld = true;
        await ledger.commit();
        transactionOpen = false;
        await ledger.dropInvalidIndex(concurrentIndex[1]);
        await ledger.runScript(script.replace(VaultMigrator.NON_TRANSACTIONAL_INDEX, '').trim());
        await ledger.begin();
        transactionOpen = true;
        await ledger.recordApplied(version);
        await ledger.commit();
        transactionOpen = false;

        // Reacquire the transaction lock before releasing the session lock so
        // migrations later in the sequence retain the original serialization.
        await ledger.begin();
        transactionOpen = true;
        await ledger.lock();
        await ledger.unlockSession();
        sessionLockHeld = false;
      }
      await ledger.commit();
      transactionOpen = false;
    } catch (error) {
      if (transactionOpen) await ledger.rollback();
      if (sessionLockHeld) {
        try {
          await ledger.unlockSession();
        } catch {
          // Preserve the migration error; releasing the client also releases session locks.
        }
      }
      throw error;
    } finally {
      client.release();
    }
  }
}
