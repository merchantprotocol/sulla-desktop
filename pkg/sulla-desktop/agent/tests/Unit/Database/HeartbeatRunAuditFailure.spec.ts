// Sulla Desktop · https://sulladesktop.com
// SPDX-License-Identifier: GPL-2.0-or-later
import { describe, expect, it, vi } from 'vitest';
const query = vi.hoisted(() => vi.fn(async(sql: string) => { if (/INSERT INTO heartbeat_run_audit/.test(sql)) throw new Error('synthetic db outage'); return { rows: [] }; }));
vi.mock('../../../database/PostgresClient', () => ({ postgresClient: { query } }));
import { HeartbeatRunAuditModel } from '../../../database/models/HeartbeatRunAuditModel';

describe('Heartbeat audit write diagnostics', () => {
  // Story: A failed Heartbeat audit write is an error that identifies the run and event without exposing payload secrets.
  // Asked: 2026-12-23 · Source: Heartbeat Autopilot ACCEPTANCE.md skip audit
  // Catches: silent audit loss that cannot be tied back to the failed lifecycle transition.
  it('logs run_id and event_type at error level when the database write fails', async() => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    await HeartbeatRunAuditModel.record({ runId: 'heartbeat_synthetic', startedAt: new Date('2026-12-23T20:00:00Z'), eventType: 'started', statusNote: 'SECRET_MUST_NOT_LOG' });
    expect(error).toHaveBeenCalledWith(expect.stringContaining('Failed to record heartbeat run audit'), expect.objectContaining({ runId: 'heartbeat_synthetic', eventType: 'started' }));
    expect(JSON.stringify(error.mock.calls)).not.toContain('SECRET_MUST_NOT_LOG');
  });
});
