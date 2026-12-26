// Sulla Desktop · https://sulladesktop.com
// SPDX-License-Identifier: GPL-2.0-or-later
import { beforeEach, expect, it, vi } from 'vitest';
const f = vi.hoisted(() => ({ query: vi.fn(async() => ({ rows: [] })), queryOne: vi.fn() }));
vi.mock('../../../database/PostgresClient', () => ({ postgresClient: f }));
import { HeartbeatRunAuditModel } from '../../../database/models/HeartbeatRunAuditModel';

beforeEach(() => { f.query.mockClear(); f.queryOne.mockReset(); });

// Story: Settings shows a quiet skipped-wake line only when that skip is newer than the last completed Heartbeat run.
// Asked: 2026-12-23 · Source: Heartbeat Autopilot ACCEPTANCE.md A10
// Catches: a resolved old skip remaining visible or the picked provider disappearing from the status.
it('returns only the database-selected unresolved latest skip with provider provenance', async() => {
  f.queryOne.mockResolvedValueOnce({ started_at: new Date('2026-12-23T20:00:00.000Z'), status_note: 'picked_model_unavailable:fixture-b' });
  await expect(HeartbeatRunAuditModel.latestSkipAfterLastCompletedRun()).resolves.toEqual({
    at: '2026-12-23T20:00:00.000Z', reason: 'picked_model_unavailable:fixture-b', providerId: 'fixture-b',
  });
  expect(f.queryOne.mock.calls[0][0]).toContain("skipped.started_at > COALESCE");
  expect(f.queryOne.mock.calls[0][0]).toContain("WHERE event_type = 'completed'");
  f.queryOne.mockResolvedValueOnce(undefined);
  await expect(HeartbeatRunAuditModel.latestSkipAfterLastCompletedRun()).resolves.toBeUndefined();
});
