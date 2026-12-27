// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
import { describe, expect, it, vi } from 'vitest';
import { ClearUnownedHeartbeatModelPinMigration } from '../../../database/migrations/0212_clear_unowned_heartbeat_model_pin';

const other = { agentId: 'agent-o', revision: 2, candidates: [{ model: 'm', provider: 'p' }] };
const pin = { agentId: 'agent-hb', revision: 1, editToken: 't', candidates: [{ model: 'gemini-4-neon', provider: 'antigravity' }], connections: { antigravity: 'c1' } };
const routing = (heartbeat: Record<string, unknown>) => JSON.stringify({ classes: {}, workerBindings: { heartbeat, other } });

async function run(stored: string | null) {
  const query = vi.fn(async(sql: string, _params?: unknown[]) => ({ rows: /^SELECT/.test(sql) && stored !== null ? [{ value: stored }] : [] }));
  await ClearUnownedHeartbeatModelPinMigration.up({ query } as any);
  return query.mock.calls.filter(([sql]) => /^UPDATE/.test(String(sql))).map(([, params]) => params as string[]);
}

describe('Clearing the stale heartbeat model pin', () => {
  // Story: Heartbeat runs the model its agent definition says, not a leftover pin written by an older heartbeat config.
  // Asked: 2026-12-23 · Source: Heartbeat Autopilot ACCEPTANCE.md A8c, live acceptance round 3 (#4579)
  // Catches: the stale un-owned antigravity/gemini-4-neon mapping surviving an upgrade and still deciding every wake's model, or other agents' mappings being removed.
  it('removes only an un-owned heartbeat pin and keeps the rest of the routing', async() => {
    const updates = await run(routing(pin));
    expect(updates).toEqual([['modelRouting', JSON.stringify({ classes: {}, workerBindings: { other } })]]);
  });

  // Story: A heartbeat pin that a published file declares (or is still settling) is never removed by the upgrade.
  // Asked: 2026-12-23 · Source: Heartbeat Autopilot ACCEPTANCE.md A8c, live acceptance round 3 (#4579)
  // Catches: the migration deleting a pin Jonathon's published heartbeat config really asks for.
  it.each([
    ['file-owned', { filePublication: { fileId: 'f', versionId: 'v', revision: 1 } }],
    ['pending publication', { pendingPublication: { fileId: 'f', versionId: 'v' } }],
  ])('keeps a %s heartbeat pin', async(_name, marker) => {
    expect(await run(routing({ ...pin, ...marker }))).toEqual([]);
  });

  // Story: A heartbeat pin Jonathon chose himself in AI Models is never cleared by the upgrade.
  // Asked: 2026-12-23 · Source: Heartbeat Autopilot ACCEPTANCE.md A8c, live acceptance round 3 (#4580)
  // Catches: the migration deleting an owner's own un-published pin because it only looks "un-owned".
  it.each([
    ['edited (revision 2) gemini pin', { revision: 2 }],
    ['revision 1 claude-opus pin', { candidates: [{ model: 'claude-opus-5-5', provider: 'claude-code' }] }],
    ['revision 1 pin with two candidates', { candidates: [{ model: 'gemini-4-neon', provider: 'antigravity' }, { model: 'claude-opus-5-5', provider: 'claude-code' }] }],
  ])('keeps an un-owned %s', async(_name, override) => {
    expect(await run(routing({ ...pin, ...override }))).toEqual([]);
  });

  // Story: Upgrading never fails or invents data when there is nothing to clear.
  // Asked: 2026-12-23 · Source: Heartbeat Autopilot ACCEPTANCE.md A8c, live acceptance round 3 (#4579)
  // Catches: a crash on a fresh install, on unreadable stored routing, or on routing without a heartbeat binding.
  it('does nothing without a row, with malformed JSON, or without a heartbeat binding', async() => {
    expect(await run(null)).toEqual([]);
    expect(await run('not json')).toEqual([]);
    expect(await run(JSON.stringify({ workerBindings: { 'coding-manager-sol': { agentId: 'a', revision: 1, candidates: [] } } }))).toEqual([]);
  });
});
