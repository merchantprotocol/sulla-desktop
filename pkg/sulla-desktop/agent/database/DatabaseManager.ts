// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

// DatabaseManager.ts
// Singleton – runs migrations + seeders once per process after backend is ready
// Tracks execution in postgres tables

import { migrationsRegistry } from './migrations';
import { MigrationDeferred } from './migrations/MigrationDeferred';
import { SullaSettingsModel } from './models/SullaSettingsModel';
import { serviceSecretProvider } from '../app/Providers/ServiceSecretServiceProvider';
import { skillsRegistry } from './registry/SkillsRegistry';
import { seedersRegistry } from './seeders';

import { postgresClient } from '@pkg/agent/database/PostgresClient';

const MIGRATIONS_TABLE = 'sulla_migrations';
const SEEDERS_TABLE = 'sulla_seeders';

type MigrationEntry = typeof migrationsRegistry[number];
/** Registry entries that opt out of the wrapping transaction (`transactional: false`). */
type NonTransactionalMigration = Extract<MigrationEntry, { transactional: false }>;

interface TrackedItem {
  id:          number;
  name:        string;
  executed_at: Date;
}

let instance: DatabaseManager | null = null;

export function getDatabaseManager(): DatabaseManager {
  if (!instance) instance = new DatabaseManager();
  return instance;
}

export class DatabaseManager {
  private initialized = false;
  private initializationPromise: Promise<void> | null = null;
  private pollingInterval:       NodeJS.Timeout | null = null;
  private isPolling = false;

  /**
   * Initialize the database: connect, run migrations, seed data, warm caches.
   * The ServiceLifecycleManager ensures PostgreSQL is reachable before calling this,
   * so no retry loop is needed.
   */
  async initialize(): Promise<void> {
    if (this.initialized) return;
    if (this.initializationPromise) return this.initializationPromise;

    this.initializationPromise = this.initializeOnce();
    try {
      await this.initializationPromise;
    } finally {
      this.initializationPromise = null;
    }
  }

  private async initializeOnce(): Promise<void> {
    console.log('[DB] Connecting to PostgreSQL...');

    // Use the shared singleton — lifecycle manager already verified the host port is reachable
    await postgresClient.initialize();
    await postgresClient.query('SELECT 1');
    console.log('[DB] Connection healthy');

    await this.runMigrations();

    // One-time usage ledger history import (moved out of migration 0220). Runs in the
    // background, resumes from its saved cursor, and never blocks or fails startup.
    try {
      const { providerUsageBackfillProvider } = await import('@pkg/agent/app/Providers/ProviderUsageBackfillServiceProvider');
      providerUsageBackfillProvider.backfill.start();
    } catch (error) {
      console.warn('[DB] Provider usage ledger backfill could not start:', error);
    }

    try {
      const { refreshIntegrationCatalog } = await import('@pkg/agent/integrations/catalog');
      await refreshIntegrationCatalog();
    } catch (error) {
      console.warn('[DB] Database integration catalog refresh failed:', error);
    }

    // Built-in agents ship in the app bundle. Re-asserted every boot: inserts
    // missing ones and refreshes only rows untouched since the last seed.
    // Non-fatal; a failure re-seeds on the next boot.
    try {
      const { retireBuiltinAgents, seedBuiltinAgents } = await import('@pkg/agent/builtinAgents/seedBuiltinAgents');
      const result = await seedBuiltinAgents();
      console.log(`[DB] Built-in agents: ${ result.inserted } inserted, ${ result.refreshed } refreshed, ${ result.adopted } adopted, ${ result.filled } card-filled, ${ result.kept } kept (edited), ${ result.unchanged } unchanged, ${ result.skipped } deleted by user`);
      if (result.errors.length) console.warn('[DB] Built-in agent seed errors:', result.errors);
      const retired = await retireBuiltinAgents();
      if (retired.disabled) console.log(`[DB] Built-in agents: ${ retired.disabled } retired agent(s) switched off`);
      if (retired.errors.length) console.warn('[DB] Built-in agent retire errors:', retired.errors);
    } catch (error) {
      console.warn('[DB] Built-in agent seed failed:', error);
    }

    // Built-in skills ship in the app bundle the same way. Seeded before the
    // skills registry warms up (which then imports folder skills the table
    // does not have yet). Non-fatal; a failure re-seeds on the next boot.
    try {
      const { retireBuiltinSkills, seedBuiltinSkills } = await import('@pkg/agent/builtinSkills/seedBuiltinSkills');
      const result = await seedBuiltinSkills();
      console.log(`[DB] Built-in skills: ${ result.inserted } inserted, ${ result.refreshed } refreshed, ${ result.adopted } adopted, ${ result.kept } kept (edited), ${ result.unchanged } unchanged, ${ result.skipped } deleted by user`);
      if (result.errors.length) console.warn('[DB] Built-in skill seed errors:', result.errors);
      const retired = await retireBuiltinSkills();
      if (retired.disabled) console.log(`[DB] Built-in skills: ${ retired.disabled } retired skill(s) disabled`);
      if (retired.errors.length) console.warn('[DB] Built-in skill retire errors:', retired.errors);
    } catch (error) {
      console.warn('[DB] Built-in skill seed failed:', error);
    }

    // Now that tables are ready, sync settings to persistent storage
    await SullaSettingsModel.bootstrap();
    // The service secret was read from the settings file before PostgreSQL was
    // up; make the database agree now (the database wins on a difference).
    await serviceSecretProvider.converge();

    // Settings are ready to be used in seeding
    await this.runSeeders();

    // Seed the editable system-prompt sections from their baked native
    // fallbacks (write-only-if-absent; honors is_customized). Non-fatal —
    // the section factories remain the runtime fallback if this fails.
    try {
      const { SystemPromptSectionModel } = await import('@pkg/agent/database/models/SystemPromptSectionModel');
      await SystemPromptSectionModel.seedDefaults();
    } catch (error) {
      console.warn('[DB] SystemPromptSectionModel.seedDefaults() failed:', error);
    }

    // Re-assert the locked core routines from their bundled definitions.
    // Idempotent + self-healing; non-fatal — a failure here just means the
    // routine re-seeds on the next boot.
    try {
      const { seedCoreRoutines } = await import('@pkg/agent/routines/core/seedCoreRoutines');
      await seedCoreRoutines();
    } catch (error) {
      console.warn('[DB] seedCoreRoutines() failed:', error);
    }

    // Warm skills registry cache
    try {
      await skillsRegistry.initialize();
    } catch (error) {
      console.warn('[DB] SkillsRegistry warm initialization failed:', error);
    }

    this.initialized = true;
    console.log('[DB] Database fully initialized');
  }

  async stop(): Promise<void> {
    if (this.pollingInterval) {
      clearInterval(this.pollingInterval);
      this.pollingInterval = null;
    }
    await postgresClient.end();
  }

  private async getExecuted(table: string): Promise<Set<string>> {
    const res = await postgresClient.query(`SELECT name FROM ${ table }`);
    return new Set(res.map((r: TrackedItem) => r.name));
  }

  private async runMigrations(): Promise<void> {
    console.log('[DB] Running migrations...');

    // Ensure migrations table exists
    try {
      await postgresClient.query(`
        CREATE TABLE IF NOT EXISTS ${ MIGRATIONS_TABLE } (
          id SERIAL PRIMARY KEY,
          name VARCHAR(255) UNIQUE NOT NULL,
          executed_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
        )
      `);
      console.log('[DB] Migrations table created successfully');
    } catch (err: any) {
      if (err.code === '42P07') {
        console.log('[DB] Migrations table already exists');
      } else {
        console.error('[DB] Failed to create migrations table:', err);
        throw err;
      }
    }

    const executed = await this.getExecuted(MIGRATIONS_TABLE);

    // Log migration counts
    const totalMigrations = migrationsRegistry.length;
    const alreadyRunCount = Array.from(executed).filter(name =>
      migrationsRegistry.some(mig => mig.name === name),
    ).length;
    const needToRunCount = totalMigrations - alreadyRunCount;

    console.log(`[DB] ${ alreadyRunCount } migrations already run, ${ needToRunCount } migrations need to be run`);

    for (const mig of migrationsRegistry) {
      if (executed.has(mig.name)) {
        console.log(`[DB] Skip migration (already run): ${ mig.name }`);
        continue;
      }

      try {
        console.log(`[DB] Running migration: ${ mig.name }`);
        if (DatabaseManager.runsOutsideTransaction(mig)) {
          // Another starter may have read the same stale ledger. The opt-in
          // migration must serialize its own work and recognize completed DDL;
          // the ledger INSERT below is independently idempotent.
          const client = await postgresClient.getClient();
          let completed = false;
          let outcome: unknown;
          try {
            outcome = await mig.up(client);
            completed = true;
          } finally {
            // A failed migration might not have released its session advisory lock.
            client.release(!completed);
          }
          if (outcome instanceof MigrationDeferred) {
            // No ledger row: it runs again on the next start.
            console.warn(`[DB] Migration deferred to the next start: ${ mig.name } (${ outcome.reason })`);
            continue;
          }
        } else if (typeof mig.up === 'function') {
          await postgresClient.transaction(mig.up);
        } else {
          await postgresClient.query(mig.up);
        }

        await postgresClient.query(
          `INSERT INTO ${ MIGRATIONS_TABLE } (name) VALUES ($1) ON CONFLICT DO NOTHING`,
          [mig.name],
        );
        console.log(`[DB] Migration completed: ${ mig.name }`);
      } catch (err) {
        console.error(`Migration failed: ${ mig.name }`, err);
        throw err; // fail fast on migrations
      }
    }

    console.log('[DB] Migrations complete');
  }

  /**
   * Type guard, so the transactional branch is narrowed to migrations whose
   * `up` takes a PoolClient and returns nothing (an inline `&&` check does not
   * narrow the else branch, which let a non-transactional `up` that can return
   * MigrationDeferred leak into postgresClient.transaction()).
   */
  private static runsOutsideTransaction(mig: MigrationEntry): mig is NonTransactionalMigration {
    return 'transactional' in mig && mig.transactional === false;
  }

  private async runSeeders(): Promise<void> {
    console.log('[DB] Running seeders...');

    const executed = await this.getExecuted(SEEDERS_TABLE);

    for (const seeder of seedersRegistry) {
      if (executed.has(seeder.name)) {
        console.log(`[DB] Skip seeder (already run): ${ seeder.name }`);
        continue;
      }

      try {
        console.log(`[DB] Running seeder: ${ seeder.name }`);
        await seeder.run();

        await postgresClient.query(
          `INSERT INTO ${ SEEDERS_TABLE } (name) VALUES ($1) ON CONFLICT DO NOTHING`,
          [seeder.name],
        );
      } catch (err) {
        console.error(`Seeder failed: ${ seeder.name }`, err);
        // seeders usually non-fatal → continue
      }
    }

    console.log('[DB] Seeders complete');
  }

}
