// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { describe, expect, it } from 'vitest';
import { ModelDefaultsHeartbeatMigration } from '../../../languagemodels/modelDefaults';

describe('Heartbeat default migration', () => {
  // Story: The one-time default swap waits for Kestrel's seed and never overwrites a later Human choice of Sulla.
  // Asked: 2026-12-22 · Source: Heartbeat Autopilot Epic A implementation acceptance
  // Catches: migrating before the seed exists, running twice, or treating a deliberate later Sulla pick as an old default.
  it('runs once after seed and respects later choices', async() => {
    const values = new Map<string, unknown>();
    const writes: Array<[string, unknown]> = [];
    const settings = {
      get: async(key: string, fallback?: unknown) => values.has(key) ? values.get(key) : fallback,
      set: async(key: string, value: unknown) => { values.set(key, value); writes.push([key, value]); },
    };
    let seeded = false;
    const migration = new ModelDefaultsHeartbeatMigration(settings, async() => seeded);
    const old = { chat: { kind: 'agent' as const, agentId: 'sulla' }, heartbeat: { kind: 'agent' as const, agentId: 'sulla' } };

    expect(await migration.migrate(old)).toBeNull();
    expect(writes).toEqual([]);
    seeded = true;
    expect(await migration.migrate(old)).toMatchObject({ heartbeat: { agentId: 'heartbeat', modelChoice: { mode: 'list' } } });
    expect(await migration.migrate(old)).toBeNull();

    values.delete('modelDefaultsHeartbeatMigratedV1');
    writes.length = 0;
    const humanChoice = { ...old, heartbeat: { kind: 'agent' as const, agentId: 'custom-agent' } };
    expect(await migration.migrate(humanChoice)).toBeNull();
    expect(writes).toEqual([['modelDefaultsHeartbeatMigratedV1', true]]);
  });
});
