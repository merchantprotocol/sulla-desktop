// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import { beforeEach, describe, expect, it, vi } from 'vitest';

const { queries, registry } = vi.hoisted(() => ({
  queries:  [] as Array<{ text: string; params?: unknown[] }>,
  registry: [] as any[],
}));

vi.mock('@pkg/agent/database/PostgresClient', () => ({
  postgresClient: {
    query:     async(text: string, params?: unknown[]) => { queries.push({ text, params }); return []; },
    transaction: async(work: any) => work({ query: async() => ({ rows: [] }) }),
    getClient: async() => ({ release: () => {} }),
  },
}));
vi.mock('@pkg/agent/database/migrations', () => ({ migrationsRegistry: registry }));
vi.mock('@pkg/agent/database/models/SullaSettingsModel', () => ({ SullaSettingsModel: {} }));
vi.mock('@pkg/agent/app/Providers/ServiceSecretServiceProvider', () => ({ serviceSecretProvider: {} }));
vi.mock('@pkg/agent/database/registry/SkillsRegistry', () => ({ skillsRegistry: {} }));
vi.mock('@pkg/agent/database/seeders', () => ({ seedersRegistry: [] }));

import { DatabaseManager } from '@pkg/agent/database/DatabaseManager';
import { MigrationDeferred } from '@pkg/agent/database/migrations/MigrationDeferred';

const ledgerNames = () => queries.filter(q => q.text.includes('INSERT INTO sulla_migrations')).map(q => (q.params as string[])[0]);

// Story: A transcript migration that could not get its lock this start does not block the app and runs again next start
// Asked: 2026-12-23 · Source: Feature Brief constraint "migrations reversible, no boot failure" + Opus epic review
// Catches: a deferred migration being recorded as done (never retried), or aborting boot, or later migrations being skipped
describe('S4 deferred migration is not recorded in the ledger', () => {
  beforeEach(() => { queries.length = 0; registry.length = 0; vi.spyOn(console, 'log').mockImplementation(() => {}); vi.spyOn(console, 'warn').mockImplementation(() => {}); });

  it('skips the ledger row for MigrationDeferred, still records completed ones and keeps going', async() => {
    registry.push(
      { name: '0211_deferred', transactional: false, up: async() => new MigrationDeferred('lock never free') },
      { name: '0212_done', transactional: false, up: async() => undefined },
    );
    await (new DatabaseManager() as any).runMigrations();
    expect(ledgerNames()).toEqual(['0212_done']);
  });
});
