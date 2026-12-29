// Sulla Desktop · https://sulladesktop.com
// SPDX-License-Identifier: GPL-2.0-or-later
import { describe, expect, it } from 'vitest';
import { ModelDefaultsHeartbeatMigration } from '../../../languagemodels/modelDefaults';

describe('Heartbeat default migration', () => {
  // Story: Jonathon's saved Heartbeat picker choice upgrades to the same agent/model union as New chat and is persisted only once.
  // Asked: 2026-12-23 · Source: Heartbeat Autopilot ACCEPTANCE.md A9
  // Catches: a legacy agent becoming a model, an exact model pin being lost, or the migration writing repeatedly.
  it('normalizes every legacy picker form and remains stable after the one-time migration', async() => {
    const values = new Map<string, unknown>();
    const writes: Array<[string, unknown]> = [];
    const settings = {
      get: async(key: string, fallback?: unknown) => values.has(key) ? values.get(key) : fallback,
      set: async(key: string, value: unknown) => { values.set(key, value); writes.push([key, value]); },
    };
    const migration = new ModelDefaultsHeartbeatMigration(settings, async() => true);
    const pin = { mode: 'pin' as const, provider: 'fixture-b', model: 'fixture-b-pro' };
    // The two-step picker (#4499) keeps the agent's model step alongside the agent.
    expect(migration.normalize({ agentId: 'heartbeat', modelChoice: { mode: 'list' } }, false)).toEqual({ kind: 'agent', agentId: 'heartbeat', modelChoice: { mode: 'list' } });
    expect(migration.normalize({ agentId: 'heartbeat', modelChoice: pin }, false)).toEqual({ kind: 'model', choice: pin });
    expect(migration.normalize({ agentId: 'worker-x', modelChoice: pin }, false)).toEqual({ kind: 'agent', agentId: 'worker-x', modelChoice: pin });
    const old = { chat: { kind: 'agent' as const, agentId: 'sulla' }, heartbeat: { kind: 'agent' as const, agentId: 'sulla' } };
    expect(await migration.migrate(old)).toMatchObject({ heartbeat: { kind: 'model', choice: { mode: 'list' } } });
    expect(writes).toHaveLength(2);
    expect(await migration.migrate(old)).toBeNull();
    expect(writes).toHaveLength(2);
  });
});
