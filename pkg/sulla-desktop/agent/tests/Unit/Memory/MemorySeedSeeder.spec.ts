// SPDX-License-Identifier: GPL-2.0-or-later
// Story: "seed knowledge must still be recalled" — asked by Jonathon, Dec 16 2026 (v7 code removal epic, B3).
// Retired the old case (asserted the v7 subject_memory.skills upgrade path, which no longer exists).
// Fails if: the core seed stops landing in the eight-domain store, touches the v7 tables, or a second run rewrites it.
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { MEMORY_SEED_VERSION, initialize } from '@pkg/agent/database/seeders/MemorySeedSeeder';

import { FakeSeededDomainDatabase } from './FakeSeededDomainDatabase';

const database = vi.hoisted(() => ({ current: null as unknown as FakeSeededDomainDatabase }));

vi.mock('@pkg/agent/database/PostgresClient', () => ({
  postgresClient: { transaction: (operation: never) => database.current.transaction(operation) },
}));

describe('core memory seed install', () => {
  beforeEach(() => {
    database.current = new FakeSeededDomainDatabase();
    vi.spyOn(console, 'log').mockImplementation(() => undefined);
  });

  it('puts the shipped seed into the domain store and a second run changes nothing', async () => {
    expect(MEMORY_SEED_VERSION).toBeGreaterThan(0);

    await initialize();
    const stored = database.current.observations.length;
    const writes = database.current.writes.length;
    expect(stored).toBeGreaterThan(0);
    expect(database.current.revisions.every(row => row.source_thread_id.startsWith('seeded:seed:') && row.source_agent_id === 'memory-seed')).toBe(true);
    expect(database.current.statements.some(sql => /subject_memory/i.test(sql))).toBe(false);

    await initialize();
    expect(database.current.observations).toHaveLength(stored);
    expect(database.current.writes).toHaveLength(writes);
  });
});
