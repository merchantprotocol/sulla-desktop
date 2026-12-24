// Sulla Desktop · https://sulladesktop.com
// SPDX-License-Identifier: GPL-2.0-or-later
import { beforeEach, describe, expect, it, vi } from 'vitest';

const { graphExecute } = vi.hoisted(() => ({ graphExecute: vi.fn(async(_state: any) => undefined) }));
vi.mock('../../../database/models/HeartbeatRunAuditModel', () => ({ HeartbeatRunAuditModel: { record: vi.fn(async() => undefined) } }));
vi.mock('../../../../main/SleepPreventionService', () => ({ startCaffeinate: vi.fn(), stopCaffeinate: vi.fn(), scheduleWake: vi.fn() }));
vi.mock('../../../database/models/SullaSettingsModel', () => ({ SullaSettingsModel: { get: vi.fn(async(_key: string, fallback: unknown) => fallback), set: vi.fn() } }));
vi.mock('../../../services/GraphRegistry', () => ({ GraphRegistry: { getOrCreateOverlordGraph: vi.fn(async() => ({ graph: { execute: graphExecute }, state: { metadata: {}, messages: [] } })) } }));
vi.mock('../../../tools/util/CommandRunner', () => ({ runCommand: vi.fn(async() => ({ stdout: '', stderr: '', exitCode: 1 })) }));

import { HeartbeatService } from '../../../services/HeartbeatService';
import { HeartbeatRunLease, type HeartbeatLeaseWork, type HeartbeatRunLeaseOwner, type HeartbeatRunLeaseStore } from '../../../services/HeartbeatRunLease';

class MemoryLeaseStore implements HeartbeatRunLeaseStore {
  lease: HeartbeatRunLeaseOwner | null = null;
  work: HeartbeatLeaseWork = { count: 0, reasons: [], workflowRecoveries: [] };
  private add(w: HeartbeatLeaseWork) { this.work = { count: this.work.count + w.count, reasons: [...this.work.reasons, ...w.reasons], workflowRecoveries: [...this.work.workflowRecoveries, ...w.workflowRecoveries] }; }
  async claim(owner: HeartbeatRunLeaseOwner, reason: string, w: HeartbeatLeaseWork) { if (!this.lease) { this.add(w); this.lease = owner; return true; } this.add(w.count ? w : { count: 1, reasons: [reason], workflowRecoveries: [] }); return false; }
  async queueWake(reason: string) { if (!this.lease) return false; this.add({ count: 1, reasons: [reason], workflowRecoveries: [] }); return true; }
  async defer(w: HeartbeatLeaseWork) { this.add(w); }
  async pending() { return { ...this.work }; }
  async begin(owner: HeartbeatRunLeaseOwner) { if (this.lease?.token !== owner.token) return null; const w = this.work; this.work = { count: 0, reasons: [], workflowRecoveries: [] }; return w; }
  async renew(owner: HeartbeatRunLeaseOwner) { return this.lease?.token === owner.token; }
  async complete(owner: HeartbeatRunLeaseOwner) { if (this.lease?.token !== owner.token) return null; this.lease = null; return { pending: { ...this.work } }; }
  async release(owner: HeartbeatRunLeaseOwner) { if (this.lease?.token !== owner.token) return null; this.lease = null; return { ...this.work }; }
}

describe('Heartbeat wake first message', () => {
  beforeEach(() => graphExecute.mockClear());

  // Story: A Heartbeat wake starts from a short neutral trigger, not the old idea-lab brainstorm instruction.
  // Asked: 2026-12-23 · Source: Heartbeat Autopilot ACCEPTANCE.md, live acceptance round 3
  // Catches: the legacy "brainstorm at least five fresh ideas" directive reaching the agent as its first user message.
  it('sends a neutral trigger as the first user message', async() => {
    const deps = [{ buildEnv: () => ({}) }, { read: vi.fn(async() => ({ providerId: null, weeklyWindow: null, fiveHourWindow: null, dataState: 'missing', budgetPace: null })) },
      { readDecision: vi.fn(async() => null), readState: vi.fn(async() => ({ providerId: null })), save: vi.fn(async() => undefined) },
      { decide: vi.fn(() => ({ mode: 'normal', reason: 'fixture', intervalMinutes: 15, workSize: 1, dataState: 'missing', nextDueAt: '2026-12-23T20:15:00.000Z', decidedAt: '2026-12-23T20:00:00.000Z' })) }] as const;
    const lease = new HeartbeatRunLease(new MemoryLeaseStore(), 1, 60_000, 3_600_000, 3_600_000, 30_000);
    const service = new HeartbeatService(deps[0] as any, deps[1] as any, deps[2] as any, deps[3] as any, lease, { peekBatch: async() => [], ack: async() => undefined } as any, { render: () => '' } as any) as any;
    await service.triggerHeartbeat();
    expect(graphExecute).toHaveBeenCalledTimes(1);
    const first = graphExecute.mock.calls[0][0].messages[0];
    expect(first.role).toBe('user');
    expect(first.content).not.toMatch(/brainstorm at least five fresh ideas/i);
    expect(first.content).not.toMatch(/idea lab/i);
    expect(first.content.length).toBeLessThan(600);
  });
});
