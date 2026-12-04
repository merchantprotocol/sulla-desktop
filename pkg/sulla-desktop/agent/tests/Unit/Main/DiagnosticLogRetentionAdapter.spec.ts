// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { describe, expect, it } from 'vitest';
import { APPLICATION_DIAGNOSTIC_LOG_MAX_BACKUPS } from '@pkg/utils/DiagnosticLogFileWriter';
import { DiagnosticLogRetentionAdapter } from '@pkg/main/storageRetentionAdapters/DiagnosticLogRetentionAdapter';
import type {
  DiagnosticLogSegmentExpiryResult,
  DiagnosticLogSegmentIdentity,
  DiagnosticLogSegmentInventory,
  DiagnosticLogSegmentOwner,
} from '@pkg/main/storageRetentionAdapters/DiagnosticLogSegmentOwnerService';
import type { DiagnosticLogRetentionCategory, RetentionAdapterContext } from '@pkg/main/storageRetentionAdapters/DiagnosticRetentionAdapterPort';

const MiB = 1024 * 1024;
const now = Date.parse('2026-12-04T00:00:00.000Z');

class SyntheticDiagnosticLogOwner implements DiagnosticLogSegmentOwner {
  expiries: DiagnosticLogSegmentIdentity[] = [];
  maxBackupCounts: Array<number | undefined> = [];
  onInspect?: () => void;

  constructor(public inventory: DiagnosticLogSegmentInventory) {}

  async inspect(): Promise<DiagnosticLogSegmentInventory> {
    const result = { ...this.inventory, candidates: [...this.inventory.candidates], blockers: [...this.inventory.blockers] };
    this.onInspect?.();
    return result;
  }

  async expireClosedDiagnosticSegment(
    _category: DiagnosticLogRetentionCategory,
    candidate: DiagnosticLogSegmentIdentity,
    _cutoffMs: number | null,
    isExecutionAllowed: () => boolean = () => true,
    maxBackupCount?: number,
  ): Promise<DiagnosticLogSegmentExpiryResult> {
    if (!isExecutionAllowed()) return { removed: false, removedBytes: 0, blockerCode: 'diagnostic-log-execution-stopped' };
    this.expiries.push(candidate);
    this.maxBackupCounts.push(maxBackupCount);
    return { removed: true, removedBytes: candidate.sizeBytes };
  }
}

function context(_category: DiagnosticLogRetentionCategory, maxAgeDays: number | null, maxBytes: number | null): RetentionAdapterContext {
  return {
    policy: { automatic: true, maxAgeDays, maxBytes },
    pressureTier: 'normal',
    disk: { status: 'measured', totalBytes: 10 * 1024 * MiB, freeBytes: 5 * 1024 * MiB, usedPercent: 50 },
    deadlineAt: now + 60_000,
    signal: new AbortController().signal,
    maxCandidates: 2,
    cursor: null,
    cleanup: { inventory: async() => ({}) },
  };
}

function segment(segmentId: string, modifiedAtMs: number, inode: number, sizeBytes = 128): DiagnosticLogSegmentIdentity {
  return { basename: 'chat.log', segmentId, device: 1, inode, sizeBytes, modifiedAtMs };
}

describe('DiagnosticLogRetentionAdapter', () => {
  // risk: data retention — max-age is an upper bound, so expired logs remain eligible even below the byte cap.
  it('plans age expiry independently of the configured byte cap', async() => {
    const cases = [
      { category: 'conversation-logs' as const, ageDays: 7, bytes: 256 * MiB },
      { category: 'application-logs' as const, ageDays: 14, bytes: 512 * MiB },
    ];
    for (const policy of cases) {
      const owner = new SyntheticDiagnosticLogOwner({
        complete: true,
        usedBytes: policy.bytes - 1024,
        candidates: [
          segment('2026-11-01T00-00-00-000-segment-old', now - (policy.ageDays + 1) * 86_400_000, 1),
          segment('2026-11-30T00-00-00-000-segment-young', now - Math.max(0, policy.ageDays - 1) * 86_400_000, 2),
        ],
        blockers: [],
      });
      const adapter = new DiagnosticLogRetentionAdapter(policy.category, owner, undefined, () => now, () => `plan-${policy.category}`);
      const run = context(policy.category, policy.ageDays, policy.bytes);
      const usage = await adapter.inspect(run);
      const plan = await adapter.plan(run, usage);

      expect(usage.status).toBe('measured');
      expect(usage.safelyReclaimableBytes).toBe(128);
      expect(plan?.candidateCount).toBe(1);
      expect(plan?.estimatedReclaimableBytes).toBe(128);
      expect(JSON.stringify(plan)).not.toContain('chat.log');
    }
  });

  // risk: data retention — a hard byte cap may expire a younger segment; age is not a minimum retention promise.
  it('uses byte pressure as a maximum even when every candidate is younger than the age bound', async() => {
    const young = segment('2026-12-01T00-00-00-000-segment-young', now - 3 * 86_400_000, 3, 400);
    const owner = new SyntheticDiagnosticLogOwner({ complete: true, usedBytes: 600, candidates: [young], blockers: [] });
    const adapter = new DiagnosticLogRetentionAdapter('conversation-logs', owner, undefined, () => now, () => 'plan-pressure-0001');
    const run = context('conversation-logs', 7, 500);
    const usage = await adapter.inspect(run);
    const plan = await adapter.plan(run, usage);

    expect(usage.safelyReclaimableBytes).toBe(400);
    expect(plan?.candidateCount).toBe(1);
    const receipt = await adapter.execute(plan!, run);
    expect(receipt.status).toBe('completed');
    expect(owner.expiries).toEqual([young]);
  });

  // risk: data retention — the historical writer cap remains active even when user-configurable cleanup is disabled.
  it('plans the historical five-backup limit through the diagnostic owner without user retention settings', async() => {
    const history = Array.from({ length: APPLICATION_DIAGNOSTIC_LOG_MAX_BACKUPS + 1 }, (_, index) => ({
      ...segment(`2026-11-0${ index + 1 }T00-00-00-000Z-segment-${ String(index + 1).padStart(8, '0') }`, now - index * 1_000, index + 1, 64),
      basename: 'background.log',
    }));
    const oldest = history[0]!;
    const owner = new SyntheticDiagnosticLogOwner({
      complete: true,
      usedBytes: history.reduce((total, item) => total + item.sizeBytes, 0),
      candidates: history,
      segments: history,
      backupOverflowCandidates: [oldest],
      blockers: [],
    });
    const adapter = new DiagnosticLogRetentionAdapter('application-logs', owner, undefined, () => now, () => 'plan-five-backups-001');
    const run = context('application-logs', null, null);
    run.policy.automatic = false;
    const usage = await adapter.inspect(run);
    const plan = await adapter.plan(run, usage);

    expect(usage.safelyReclaimableBytes).toBe(oldest.sizeBytes);
    expect(plan?.candidateCount).toBe(1);
    const receipt = await adapter.execute(plan!, run);

    expect(receipt.status).toBe('completed');
    expect(owner.expiries).toEqual([oldest]);
    expect(owner.maxBackupCounts).toEqual([APPLICATION_DIAGNOSTIC_LOG_MAX_BACKUPS]);
  });

  // risk: data retention — a path/inode replacement between planning and expiry must never delete the replacement.
  it('refuses an opaque plan when the exact planned inode changes before execution', async() => {
    const planned = segment('2026-11-01T00-00-00-000-segment-race', now - 20 * 86_400_000, 10, 400);
    const owner = new SyntheticDiagnosticLogOwner({ complete: true, usedBytes: 600, candidates: [planned], blockers: [] });
    const adapter = new DiagnosticLogRetentionAdapter('application-logs', owner, undefined, () => now, () => 'plan-race-0001');
    const run = context('application-logs', 14, 500);
    const plan = await adapter.plan(run, await adapter.inspect(run));
    expect(plan).toBeDefined();

    owner.inventory = { ...owner.inventory, candidates: [segment(planned.segmentId, planned.modifiedAtMs, 11, planned.sizeBytes)] };
    const receipt = await adapter.execute(plan!, run);

    expect(receipt.status).toBe('blocked');
    expect(receipt.removedBytes).toBe(0);
    expect(owner.expiries).toHaveLength(0);
  });

  // risk: data retention — cancellation during execution-time inventory must stop before invoking the destructive owner operation.
  it('honors cancellation while rechecking the planned segment before expiry', async() => {
    const candidate = segment('2026-11-01T00-00-00-000-segment-cancel', now - 20 * 86_400_000, 20, 400);
    const owner = new SyntheticDiagnosticLogOwner({ complete: true, usedBytes: 600, candidates: [candidate], blockers: [] });
    const adapter = new DiagnosticLogRetentionAdapter('application-logs', owner, undefined, () => now, () => 'plan-cancel-0001');
    const run = context('application-logs', 14, 500);
    const plan = await adapter.plan(run, await adapter.inspect(run));
    expect(plan).toBeDefined();

    const cancellation = new AbortController();
    run.signal = cancellation.signal;
    owner.onInspect = () => cancellation.abort();
    const receipt = await adapter.execute(plan!, run);

    expect(receipt.status).toBe('cancelled');
    expect(receipt.removedBytes).toBe(0);
    expect(owner.expiries).toHaveLength(0);
  });

  // risk: data retention — the adapter must not run policy-driven expiry after automation is disabled or policy is unconfigured.
  it('does not plan when automatic cleanup is disabled or both policy bounds are absent', async() => {
    const candidate = segment('2026-11-01T00-00-00-000-segment-policy', now - 20 * 86_400_000, 12);
    const owner = new SyntheticDiagnosticLogOwner({ complete: true, usedBytes: 1_000, candidates: [candidate], blockers: [] });
    const adapter = new DiagnosticLogRetentionAdapter('conversation-logs', owner, undefined, () => now, () => 'plan-policy-0001');
    const disabled = context('conversation-logs', 7, 256 * MiB);
    disabled.policy.automatic = false;
    expect(await adapter.plan(disabled, await adapter.inspect(disabled))).toBeUndefined();

    const missingSize = context('conversation-logs', 7, null);
    missingSize.policy.maxBytes = null;
    missingSize.policy.maxAgeDays = null;
    expect(await adapter.plan(missingSize, await adapter.inspect(missingSize))).toBeUndefined();
  });
});
