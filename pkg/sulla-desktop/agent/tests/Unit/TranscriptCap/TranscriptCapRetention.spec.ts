// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import { describe, expect, it } from 'vitest';

import type { AgentTranscriptStorageSessionPort, TranscriptPartition } from '@pkg/agent/database/models/AgentTranscriptPartitionRepository';
import { AgentTranscriptPartitionPlanner } from '@pkg/agent/services/AgentTranscriptPartitionPlanner';
import { AgentTranscriptRetentionRun } from '@pkg/agent/services/AgentTranscriptRetentionRun';
import { AgentTranscriptRetentionService } from '@pkg/agent/services/AgentTranscriptRetentionService';
import { AgentTranscriptStoragePolicy } from '@pkg/agent/services/AgentTranscriptStoragePolicy';

const GB = 1024 ** 3;
const HOUR = 3_600_000;
const NOW = new Date('2026-12-24T12:30:00Z');
const planner = new AgentTranscriptPartitionPlanner();

function part(hoursAgo: number, bytes: number, width = 6): TranscriptPartition {
  const upper = new Date(NOW.getTime() - (hoursAgo - width) * HOUR);
  return { name: `p${ hoursAgo }`, lowerAt: new Date(upper.getTime() - width * HOUR), upperAt: upper, totalBytes: bytes, detachPending: false };
}

/** An in-memory store of partitions that behaves like the real session for the rules under test. */
class FakeSession implements AgentTranscriptStorageSessionPort {
  liveRows = new Map<string, number>();   // partition name -> rows of live jobs
  lockedLive = new Set<string>();         // partitions whose live rows can't be moved right now
  dropped: string[] = [];
  moved: string[] = [];
  legacy = { exists: false, bytes: 0, dropped: false };
  throwOn: { step: keyof AgentTranscriptStorageSessionPort; code: string } | null = null;
  calls: string[] = [];
  created = 0;
  liveJobIds: string[] = [];
  liveBatches: Array<{ scannedRows: number; copiedRows: number; copiedBytes: number }> = [];
  onLiveBatch: () => void = () => {};
  constructor(public partitions: TranscriptPartition[]) {}
  private maybeThrow(step: keyof AgentTranscriptStorageSessionPort) {
    this.calls.push(step);
    if (this.throwOn?.step === step) throw Object.assign(new Error('db'), { code: this.throwOn.code });
  }
  async listPartitions() { this.calls.push('listPartitions'); return this.partitions.map(p => ({ ...p })); }
  async finalizePendingDetaches() { this.maybeThrow('finalizePendingDetaches'); return 0; }
  async dropOrphanPartitions() { this.maybeThrow('dropOrphanPartitions'); return 0; }
  async createPartition() { this.maybeThrow('createPartition'); this.created += 1; return true; }
  async moveLiveJobRowsForward(partition: TranscriptPartition) {
    if (this.lockedLive.has(partition.name)) return 0;
    const rows = this.liveRows.get(partition.name) ?? 0;
    if (rows > 0) { this.moved.push(partition.name); this.liveRows.set(partition.name, 0); }
    return rows;
  }
  async hasLiveJobRows(partition: TranscriptPartition) { return this.lockedLive.has(partition.name) && (this.liveRows.get(partition.name) ?? 0) > 0; }
  async dropPartition(partition: TranscriptPartition) {
    this.maybeThrow('dropPartition');
    this.partitions = this.partitions.filter(p => p.name !== partition.name);
    this.dropped.push(partition.name);
    return { rows: 10, bytes: partition.totalBytes };
  }
  async deleteRowsOlderThan() { return 0; }
  async readLegacyDrain() {
    return { legacyExists: this.legacy.exists, legacyBytes: this.legacy.bytes, status: 'pending' as const, cursorAt: null, cursorId: null, copiedBytes: 0, copiedRows: 0 };
  }
  async copyLegacyBatch() { this.calls.push('copyLegacyBatch'); return { scannedRows: 0, copiedRows: 0, copiedBytes: 0 }; }
  async listLiveJobIds() { return this.liveJobIds; }
  async copyLegacyLiveJobBatch() {
    this.calls.push('copyLegacyLiveJobBatch');
    this.onLiveBatch();
    return this.liveBatches.shift() ?? { scannedRows: 0, copiedRows: 0, copiedBytes: 0 };
  }
  async dropLegacy() { this.calls.push('dropLegacy'); this.legacy.dropped = true; this.legacy.exists = false; return this.legacy.bytes; }
  async recordPruneOutcome() {}
}

function run(session: FakeSession, over: Partial<ConstructorParameters<typeof AgentTranscriptRetentionRun>[2]> = {}) {
  return new AgentTranscriptRetentionRun(session, planner, {
    capBytes: 2 * GB, maxAgeDays: 7, horizonDays: 7, pressure: 'normal', rowBatchSize: 2000,
    now: () => NOW, elapsedNow: () => 0, deadline: 1e9, yieldBetween: async() => {}, ...over,
  }).execute();
}

// Story: Transcript storage stays under the Settings cap (default 2 GB); oldest finished transcripts go first and the space is returned
// Asked: 2026-12-23 · Source: Feature Brief T2/T3 (cap, oldest-first, down to 90% of the cap, whole-partition drop)
// Catches: over-cap data kept, newest data dropped before oldest, or trimming stopping at the cap (re-triggering every minute)
describe('S1/S4 cap rule drops whole oldest partitions down to 90% of the cap', () => {
  it('drops oldest first until at or under 90% of the cap, and never the newest', async() => {
    // 4 x 1 GB, newest first in time. Cap 2 GB: must end <= 1.8 GB, i.e. keep only 1 GB.
    const session = new FakeSession([part(30, GB), part(24, GB), part(18, GB), part(12, GB)]);
    const outcome = await run(session);
    expect(session.dropped).toEqual(['p30', 'p24', 'p18']);
    expect(session.partitions.map(p => p.name)).toEqual(['p12']);
    expect(outcome.bytesAfter).toBeLessThanOrEqual(1.8 * GB);
    expect(outcome.returnedBytes).toBe(3 * GB);
    expect(outcome.partitionsDropped).toBe(3);
  });

  it('does nothing while total is at or under the cap', async() => {
    const session = new FakeSession([part(24, GB), part(18, 0.9 * GB)]);
    await run(session);
    expect(session.dropped).toEqual([]);
  });

  it('"no cap" never drops by size', async() => {
    const session = new FakeSession([part(30, 50 * GB), part(24, 50 * GB)]);
    await run(session, { capBytes: null });
    expect(session.dropped).toEqual([]);
  });

  it('never drops the partition that still contains "now"', async() => {
    const current = { name: 'cur', lowerAt: new Date(NOW.getTime() - HOUR), upperAt: new Date(NOW.getTime() + 5 * HOUR), totalBytes: 9 * GB, detachPending: false };
    const session = new FakeSession([part(12, GB), current]);
    await run(session);
    expect(session.dropped).toEqual(['p12']);
    expect(session.partitions.map(p => p.name)).toEqual(['cur']);
  });

  it('drops the pre-partitioning legacy table (not row deletes) and reports its bytes returned', async() => {
    const session = new FakeSession([part(12, 0.1 * GB)]);
    session.legacy = { exists: true, bytes: 6 * GB, dropped: false };
    const outcome = await run(session);
    expect(session.legacy.dropped).toBe(true);
    expect(outcome.returnedBytes).toBe(6 * GB);
    expect(outcome.rowsRemoved).toBe(0);
  });
});

// Story: Transcripts of queued/running/parked jobs are not removed while total size is under 2x the cap
// Asked: 2026-12-23 · Source: Feature Brief T2
// Catches: a running agent's transcript being deleted by the cap rule, or the cap never being enforced past 2x
describe('S1 live job transcripts are kept under 2x the cap', () => {
  it('moves live-job rows forward before dropping their old partition', async() => {
    const session = new FakeSession([part(30, 1.5 * GB), part(12, GB)]);
    session.liveRows.set('p30', 42);
    await run(session);
    expect(session.moved).toEqual(['p30']);
    expect(session.dropped).toContain('p30');
  });

  it('leaves a partition alone (retries next run) when its live rows are locked by a writer', async() => {
    const session = new FakeSession([part(30, 1.5 * GB), part(12, GB)]);
    session.liveRows.set('p30', 5);
    session.lockedLive.add('p30');
    const outcome = await run(session);
    expect(session.dropped).toEqual([]);
    expect(outcome.deferredReason).toBe('live_rows_locked');
  });

  it('past 2x the cap the cap rule drops partitions without protecting live jobs', () => {
    const decision = planner.nextDrop({ partitions: [part(30, 3 * GB), part(12, 2 * GB)], totalBytes: 5 * GB, capBytes: 2 * GB, horizonDays: 7, now: NOW });
    expect(decision?.includeLiveJobs).toBe(true);
    const under = planner.nextDrop({ partitions: [part(30, 3 * GB), part(12, GB)], totalBytes: 3 * GB, capBytes: 2 * GB, horizonDays: 7, now: NOW });
    expect(under).toMatchObject({ rule: 'cap', includeLiveJobs: false });
  });
});

// Story: The age limit (default 7 days, now a setting) still applies alongside the cap
// Asked: 2026-12-23 · Source: Feature Brief T4
// Catches: age retention disappearing when the cap rule was added, or the setting being ignored
describe('S2 age rule', () => {
  it('drops a partition older than the configured horizon even when well under the cap', async() => {
    const session = new FakeSession([part(24 * 8, 0.01 * GB), part(24 * 3, 0.01 * GB)]);
    await run(session);
    expect(session.dropped).toEqual(['p192']);
  });

  it('a shorter age setting drops more; a longer one keeps it', async() => {
    const keep = new FakeSession([part(24 * 8, 0.01 * GB)]);
    await run(keep, { horizonDays: 30, maxAgeDays: 30 });
    expect(keep.dropped).toEqual([]);
    const cut = new FakeSession([part(24 * 3, 0.01 * GB)]);
    await run(cut, { horizonDays: 2, maxAgeDays: 2 });
    expect(cut.dropped).toEqual(['p72']);
  });

  it('low disk shortens the horizon to the emergency 3 days but never lengthens it', () => {
    expect(planner.horizonDays(7, true)).toBe(AgentTranscriptStoragePolicy.EMERGENCY_RETENTION_AGE_DAYS);
    expect(planner.horizonDays(2, true)).toBe(2);
    expect(planner.horizonDays(7, false)).toBe(7);
  });
});

// Story: One prune at a time with bounded work; a slow or failing database never wedges the scheduler or blocks writers
// Asked: 2026-12-23 · Source: Feature Brief T5 + Break-it (DB restart mid-prune, 150 agents writing)
// Catches: a prune that runs forever, or a lock/timeout error that crashes the run instead of deferring to the next one
describe('S5 bounded, retryable runs', () => {
  it('stops at the run deadline instead of continuing to drop', async() => {
    const session = new FakeSession([part(30, GB), part(24, GB), part(18, GB), part(12, GB)]);
    const outcome = await run(session, { elapsedNow: () => 10, deadline: 5 });
    expect(session.dropped).toEqual([]);
    expect(outcome.budgetYielded).toBe(true);
  });

  it.each(['55P03', '57014', '40P01'])('a database %s (lock/statement timeout/deadlock) defers the run instead of throwing', async code => {
    const session = new FakeSession([part(30, 3 * GB), part(12, GB)]);
    session.throwOn = { step: 'dropPartition', code };
    const outcome = await run(session);
    expect(outcome.deferredReason).toBe(`db_${ code }`);
  });

  it('an unexpected error is not swallowed', async() => {
    const session = new FakeSession([part(30, 3 * GB), part(12, GB)]);
    session.throwOn = { step: 'dropPartition', code: 'XX000' };
    await expect(run(session)).rejects.toThrow();
  });
});

// Story: Lowering the cap in Settings takes effect on the next run, and a run holds the cluster-wide lock (one at a time)
// Asked: 2026-12-23 · Source: Feature Brief T1/T5
// Catches: the service caching the cap, or running when another run holds the lock
describe('S3/S5 retention service reads settings each run and defers to the run lock', () => {
  function service(session: FakeSession, capRef: { capBytes: number | null }, lockHeld = false) {
    return new AgentTranscriptRetentionService(
      { getStorageStats: async() => ({ liveBytes: 0, tableBytes: 0, rowCount: 0 }) } as never,
      AgentTranscriptStoragePolicy.fromEnvironment({}),
      { warn: () => {} },
      { now: () => 0 },
      async() => {},
      {
        storage:   { withRunSession: async(callback: (s: never) => Promise<unknown>) => (lockHeld ? null : callback(session as never)) } as never,
        settings:  { read: async() => ({ settings: { agentTranscriptCapGb: 0, agentTranscriptMaxAgeDays: 7 }, capBytes: capRef.capBytes }) },
        planner,
        wallClock: { now: () => NOW },
      },
    );
  }

  it('applies a lowered cap on the very next run with the same service instance', async() => {
    const session = new FakeSession([part(30, GB), part(24, GB), part(18, GB), part(12, GB)]);
    const cap = { capBytes: 10 * GB };
    const svc = service(session, cap);
    expect((await svc.runOnce()).deletedRows).toBe(0);
    cap.capBytes = 2 * GB;
    expect((await svc.runOnce()).deletedRows).toBeGreaterThan(0);
    expect(session.partitions.map(p => p.name)).toEqual(['p12']);
  });

  it('does nothing when another run holds the lock', async() => {
    const session = new FakeSession([part(30, 9 * GB)]);
    const result = await service(session, { capBytes: GB }, true).runOnce();
    expect(result.deletedRows).toBe(0);
    expect(session.dropped).toEqual([]);
  });
});

// Story: Transcript inserts never start failing because the next partitions were not created in time
// Asked: 2026-12-23 · Source: Feature Brief T3/T5 + Opus epic review (partitions-ahead must not depend on later steps)
// Catches: a lock timeout while finishing a detach or dropping an orphan skipping partition creation, so every insert fails once the lookahead runs out
describe('S5 partitions ahead are created first and isolated from later steps', () => {
  it.each(['finalizePendingDetaches', 'dropOrphanPartitions'] as const)('creates partitions before, and despite, a 55P03 in %s', async step => {
    const session = new FakeSession([part(12, 0.1 * GB)]);
    session.throwOn = { step, code: '55P03' };
    const outcome = await run(session);
    expect(session.created).toBeGreaterThan(0);
    expect(outcome.partitionsCreated).toBe(session.created);
    expect(session.calls.indexOf('createPartition')).toBeLessThan(session.calls.indexOf(step));
    expect(outcome.deferredReason).toBe('db_55P03');
    expect(outcome.partitionsAheadError).toBeNull();
  });

  it('a failure creating partitions is reported loudly and does not stop the cap/age steps', async() => {
    const session = new FakeSession([part(30, 3 * GB), part(12, GB)]);
    session.throwOn = { step: 'createPartition', code: '55P03' };
    const logged: string[] = [];
    const outcome = await new AgentTranscriptRetentionRun(session, planner, {
      capBytes: 2 * GB, maxAgeDays: 7, horizonDays: 7, pressure: 'normal', rowBatchSize: 2000,
      now: () => NOW, elapsedNow: () => 0, deadline: 1e9, yieldBetween: async() => {},
    }, { warn: message => logged.push(message), error: message => logged.push(message) }).execute();
    expect(outcome.partitionsAheadError).toBe('55P03');
    expect(logged).toHaveLength(1);
    expect(session.dropped).toEqual(['p30']);
  });
});

// Story: Transcripts of queued/running/parked jobs survive the move off the old table; the old table is only dropped once they are copied
// Asked: 2026-12-23 · Source: Feature Brief S1/T2 + Opus epic review (live-job rows copied before legacy drop)
// Catches: dropping the legacy table while a running job's older transcript lines were not copied yet
describe('S1/S4 live-job rows are copied before the legacy table is dropped', () => {
  it('copies live-job rows first, then drains and drops the legacy table', async() => {
    const session = new FakeSession([part(12, 0.1 * GB)]);
    session.legacy = { exists: true, bytes: 6 * GB, dropped: false };
    session.liveJobIds = ['job-live'];
    session.liveBatches = [{ scannedRows: 3, copiedRows: 3, copiedBytes: 1000 }];
    await run(session);
    const calls = session.calls;
    expect(calls.indexOf('copyLegacyLiveJobBatch')).toBeGreaterThan(-1);
    expect(calls.indexOf('copyLegacyLiveJobBatch')).toBeLessThan(calls.indexOf('dropLegacy'));
    expect(session.legacy.dropped).toBe(true);
  });

  it('keeps the legacy table (retries next run) when the run ran out of time during the live-job copy', async() => {
    const session = new FakeSession([part(12, 0.1 * GB)]);
    session.legacy = { exists: true, bytes: 6 * GB, dropped: false };
    session.liveJobIds = ['job-live'];
    session.liveBatches = [{ scannedRows: 500, copiedRows: 500, copiedBytes: 1000 }, { scannedRows: 500, copiedRows: 500, copiedBytes: 1000 }];
    let now = 0;
    session.onLiveBatch = () => { now = 100; };
    const outcome = await run(session, { elapsedNow: () => now, deadline: 50 });
    expect(session.legacy.dropped).toBe(false);
    expect(outcome.legacyDropped).toBe(false);
    expect(outcome.budgetYielded).toBe(true);
  });
});
