// Sulla Desktop · https://sulladesktop.com
// SPDX-License-Identifier: GPL-2.0-or-later
import { beforeEach, describe, expect, it, vi } from 'vitest';

const { auditRecord, graphExecute, graphHook } = vi.hoisted(() => ({
  auditRecord: vi.fn<(row: any) => Promise<void>>(async() => undefined),
  graphExecute: vi.fn(async() => undefined),
  graphHook: { run: undefined as undefined | (() => void) },
}));
vi.mock('../../../database/models/HeartbeatRunAuditModel', () => ({ HeartbeatRunAuditModel: { record: auditRecord } }));
vi.mock('../../../../main/SleepPreventionService', () => ({ startCaffeinate: vi.fn(), stopCaffeinate: vi.fn(), scheduleWake: vi.fn() }));
vi.mock('../../../database/models/SullaSettingsModel', () => ({ SullaSettingsModel: { get: vi.fn(async(_key: string, fallback: unknown) => fallback), set: vi.fn() } }));
vi.mock('../../../services/GraphRegistry', () => ({ GraphRegistry: { getOrCreateOverlordGraph: vi.fn(async() => { graphHook.run?.(); return { graph: { execute: graphExecute }, state: { metadata: {}, messages: [] } }; }) } }));
vi.mock('../../../tools/util/CommandRunner', () => ({ runCommand: vi.fn(async() => ({ stdout: '', stderr: '', exitCode: 1 })) }));

import { HeartbeatService } from '../../../services/HeartbeatService';
import { HeartbeatRunLease, type HeartbeatLeaseWork, type HeartbeatRunLeaseOwner, type HeartbeatRunLeaseStore } from '../../../services/HeartbeatRunLease';

/** Minimal in-memory twin of the Redis lease store: one owner at a time, pending work kept until begin. */
class MemoryLeaseStore implements HeartbeatRunLeaseStore {
  lease: HeartbeatRunLeaseOwner | null = null;
  work: HeartbeatLeaseWork = { count: 0, reasons: [], workflowRecoveries: [] };
  private add(w: HeartbeatLeaseWork) { this.work = { count: this.work.count + w.count, reasons: [...this.work.reasons, ...w.reasons], workflowRecoveries: [...this.work.workflowRecoveries, ...w.workflowRecoveries] }; }
  async claim(owner: HeartbeatRunLeaseOwner, reason: string, w: HeartbeatLeaseWork) {
    if (!this.lease) { this.add(w); this.lease = owner; return true; }
    this.add(w.count ? w : { count: 1, reasons: [reason], workflowRecoveries: [] });
    return false;
  }
  async queueWake(reason: string) { if (!this.lease) return false; this.add({ count: 1, reasons: [reason], workflowRecoveries: [] }); return true; }
  async defer(w: HeartbeatLeaseWork) { this.add(w); }
  async pending() { return { ...this.work }; }
  async begin(owner: HeartbeatRunLeaseOwner) {
    if (this.lease?.token !== owner.token) return null;
    const w = this.work; this.work = { count: 0, reasons: [], workflowRecoveries: [] }; return w;
  }
  async renew(owner: HeartbeatRunLeaseOwner) { return this.lease?.token === owner.token; }
  async complete(owner: HeartbeatRunLeaseOwner) {
    if (this.lease?.token !== owner.token) return null;
    this.lease = null; return { pending: { ...this.work } };
  }
  async release(owner: HeartbeatRunLeaseOwner) {
    if (this.lease?.token !== owner.token) return null;
    this.lease = null; return { ...this.work };
  }
}
const newLease = () => new HeartbeatRunLease(new MemoryLeaseStore(), 1, 60_000, 3_600_000, 3_600_000, 30_000);
const fakeInbox = () => ({ peekBatch: async() => [], ack: async() => undefined }) as any;
const fakeInboxPrompt = () => ({ render: () => '' }) as any;
const noDocker = () => ({ buildEnv: () => ({}) }) as any;

describe('Heartbeat audit lifecycle', () => {
  beforeEach(() => { vi.useFakeTimers(); vi.setSystemTime(new Date('2026-12-23T20:00:00.000Z')); auditRecord.mockClear(); graphExecute.mockClear(); graphHook.run = undefined; });

  // Story: Repeated busy scheduler ticks during one Heartbeat run leave one skipped audit row whose count increments; a later run gets a new row.
  // Asked: 2026-12-23 · Source: Heartbeat Autopilot ACCEPTANCE.md skip audit
  // Catches: audit-table flooding or different runs being collapsed into one skip record.
  it('upserts one counted busy-skip row per in-flight run', async() => {
    const service = new HeartbeatService(noDocker(), undefined, undefined, undefined, newLease(), fakeInbox(), fakeInboxPrompt()) as any;
    service.isExecuting = true;
    service.executionStartedMs = Date.now() - 1_000;
    await service.triggerHeartbeat();
    await service.triggerHeartbeat();
    expect(auditRecord.mock.calls.map(([row]) => [row.runId, row.statusNote])).toEqual([
      ['heartbeat_skip_busy_1798055999000', expect.stringContaining('(1x during run started')],
      ['heartbeat_skip_busy_1798055999000', expect.stringContaining('(2x during run started')],
    ]);
    service.executionStartedMs = Date.now() + 1_000;
    await service.triggerHeartbeat();
    expect(auditRecord.mock.calls[2][0].runId).toBe('heartbeat_skip_busy_1798056001000');
    expect(auditRecord.mock.calls[2][0].statusNote).toContain('(1x during run started');
  });

  // Story: A quota-deferred explicit wake writes exactly one uniquely identified skipped audit row.
  // Asked: 2026-12-23 · Source: Heartbeat Autopilot ACCEPTANCE.md skip audit
  // Catches: deferred wakes disappearing from audit history or conflicting with another skipped wake.
  it('uses a unique skipped audit id for each quota-deferred wake', async() => {
    const service = new HeartbeatService(noDocker(), undefined, undefined, undefined, newLease(), fakeInbox(), fakeInboxPrompt()) as any;
    await service.recordSkippedWakeAudit(Date.now(), 'Wake deferred by quota hold');
    await service.recordSkippedWakeAudit(Date.now(), 'Wake deferred by quota hold');
    expect(auditRecord).toHaveBeenCalledTimes(2);
    expect(auditRecord.mock.calls[0][0]).toMatchObject({ runId: 'heartbeat_skip_1798056000000_1', eventType: 'skipped', status: 'skipped' });
    expect(auditRecord.mock.calls[1][0].runId).toBe('heartbeat_skip_1798056000000_2');
  });
  // Story: Every real Heartbeat run uses one audit row from started through completed, and an abort before graph execution updates that row to aborted.
  // Asked: 2026-12-23 · Source: Heartbeat Autopilot ACCEPTANCE.md skip audit
  // Catches: orphaned started rows, duplicate completion rows, or a pre-execution abort reported as completed.
  it('keeps one run id through normal completion and pre-graph abort', async() => {
    const deps = [noDocker(), { read: vi.fn(async() => ({ providerId: null, weeklyWindow: null, fiveHourWindow: null, dataState: 'missing', budgetPace: null })) },
      { readDecision: vi.fn(async() => null), readState: vi.fn(async() => ({ providerId: null })), save: vi.fn(async() => undefined) },
      { decide: vi.fn(() => ({ mode: 'normal', reason: 'fixture', intervalMinutes: 15, workSize: 1, dataState: 'missing', nextDueAt: '2026-12-23T20:15:00.000Z', decidedAt: '2026-12-23T20:00:00.000Z' })) }] as const;
    const completed = new HeartbeatService(deps[0], deps[1] as any, deps[2] as any, deps[3] as any, newLease(), fakeInbox(), fakeInboxPrompt()) as any;
    await completed.triggerHeartbeat();
    expect(auditRecord.mock.calls.map(([audit]) => [audit.runId, audit.eventType])).toEqual([
      ['heartbeat_1798056000000', 'started'], ['heartbeat_1798056000000', 'completed'],
    ]);

    auditRecord.mockClear();
    graphExecute.mockClear();
    vi.setSystemTime(new Date('2026-12-23T20:01:00.000Z'));
    const aborted = new HeartbeatService(deps[0], deps[1] as any, deps[2] as any, deps[3] as any, newLease(), fakeInbox(), fakeInboxPrompt()) as any;
    graphHook.run = () => aborted.activeAbort.abort();
    await aborted.triggerHeartbeat();
    expect(graphExecute).not.toHaveBeenCalled();
    expect(auditRecord.mock.calls.map(([audit]) => [audit.runId, audit.eventType, audit.status])).toEqual([
      ['heartbeat_1798056060000', 'started', undefined], ['heartbeat_1798056060000', 'aborted', 'aborted'],
    ]);
  });

});
