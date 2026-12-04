// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { describe, expect, it, vi } from 'vitest';

import type {
  StorageCleanupInventory,
  StorageCleanupPlan,
  StorageCleanupReceipt,
  StorageCleanupTarget,
} from '@pkg/main/storageCleanup/StorageCleanupService';
import {
  StorageCleanupRetentionAdapter,
  StorageCleanupRetentionInventoryReader,
} from './StorageCleanupRetentionAdapter';
import {
  MemoryStorageRetentionStateRepository,
  JsonStorageRetentionStateRepository,
  StorageRetentionReceiptValidator,
} from './StorageRetentionPolicy';
import type {
  StorageRetentionCategoryAdapter,
  StorageRetentionCategoryUsage,
  StorageRetentionCleanupAuthority,
  StorageRetentionPlan,
} from './StorageRetentionContracts';
import {
  StorageRetentionPressureController,
  StorageRetentionService,
  type StorageRetentionTimers,
} from './StorageRetentionService';

const GiB = 1024 * 1024 * 1024;
const NOW = new Date('2026-12-04T00:00:00.000Z');
const SENSITIVE_PATH = '/mnt/data/sulla/runtime/agents/private-checkout';

interface Deferred<T> {
  promise: Promise<T>;
  resolve(value: T): void;
}

function deferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(done => { resolve = done; });
  return { promise, resolve };
}

function timers(): { implementation: StorageRetentionTimers; deadlines: (() => void)[]; intervalMs: number[] } {
  const deadlines: (() => void)[] = [];
  const intervalMs: number[] = [];
  return {
    implementation: {
      setInterval: (_callback, delayMs) => {
        intervalMs.push(delayMs);
        return { unref() {} } as unknown as ReturnType<typeof setInterval>;
      },
      clearInterval: vi.fn(),
      setTimeout: (callback) => {
        deadlines.push(callback);
        return { unref() {} } as unknown as ReturnType<typeof setTimeout>;
      },
      clearTimeout: vi.fn(),
    },
    deadlines,
    intervalMs,
  };
}

function disk(usedPercent: number) {
  const totalBytes = 100 * GiB;
  const freeBytes = totalBytes * (100 - usedPercent) / 100;
  return { status: 'measured' as const, totalBytes, freeBytes, usedPercent };
}

function inventory(targets: StorageCleanupTarget[]): StorageCleanupInventory {
  return {
    generatedAt: NOW.toISOString(),
    status: 'ready',
    targets,
    projects: [],
    allocatedBytes: targets.reduce((sum, target) => sum + (target.allocatedBytes ?? 0), 0),
    measuredAllocatedBytes: targets.reduce((sum, target) => sum + (target.allocatedBytes ?? 0), 0),
    unmeasuredCount: 0,
    eligibleBytes: targets.reduce((sum, target) => sum + (target.selectable ? target.recoverableBytes ?? 0 : 0), 0),
    scanErrors: [],
    authorityAvailable: true,
    runtimeAvailable: true,
    accounting: { guest: 'test fixture', host: 'test fixture' },
  };
}

function cleanupTarget(input: Partial<StorageCleanupTarget> = {}): StorageCleanupTarget {
  return {
    id: 'target-1',
    displayName: 'private checkout',
    repositoryName: 'repo',
    branchLabel: 'branch',
    path: SENSITIVE_PATH,
    workspaceRoot: SENSITIVE_PATH,
    source: 'agent',
    location: 'Sulla VM',
    allocatedBytes: 500,
    recoverableBytes: 300,
    lastActivityAt: '2026-11-01T00:00:00.000Z',
    measurement: 'measured',
    assessment: 'eligible',
    reasonCode: 'remote-verified-inactive',
    reason: 'Verified',
    selectable: true,
    associations: [],
    identity: {} as StorageCleanupTarget['identity'],
    repository: {} as StorageCleanupTarget['repository'],
    remoteEvidence: [],
    revision: 'revision-1',
    ...input,
  };
}

function usage(): StorageRetentionCategoryUsage {
  return {
    status: 'measured', usedBytes: 100, safelyReclaimableBytes: 50,
    protectedBytes: 50, observedAt: NOW.toISOString(), blockers: [],
  };
}

function ownerAdapter(
  category: 'application-logs' | 'package-cache',
  planCalls: string[],
  holdExecution?: Deferred<{
    status: 'completed';
    completedAt: string;
    removedBytes: number;
    guestFreeSpaceDeltaBytes: number;
    skippedCount: number;
    blockerCodes: string[];
  }>,
): StorageRetentionCategoryAdapter {
  const adapterId = `test-${ category }`;
  const plan = (context: Parameters<NonNullable<StorageRetentionCategoryAdapter['plan']>>[0]): StorageRetentionPlan => {
    planCalls.push(category);
    const common = {
      adapterId,
      planId: `${ category }-plan`,
      createdAt: NOW.toISOString(),
      expiresAt: new Date(NOW.getTime() + 60_000).toISOString(),
      candidateCount: context.maxCandidates,
      estimatedReclaimableBytes: context.maxCandidates * 10,
    };
    return category === 'application-logs'
      ? { ...common, category, operation: 'diagnostic-log-writer' }
      : { ...common, category, operation: 'package-manager-cache-gc' };
  };
  return {
    category,
    adapterId,
    operation: category === 'application-logs' ? 'diagnostic-log-writer' : 'package-manager-cache-gc',
    inspect: async() => usage(),
    plan: async(context) => plan(context),
    execute: async(plan, _context) => {
      if (holdExecution) return holdExecution.promise;
      return {
        status: 'completed',
        completedAt: NOW.toISOString(),
        removedBytes: plan.estimatedReclaimableBytes,
        guestFreeSpaceDeltaBytes: plan.estimatedReclaimableBytes,
        skippedCount: 0,
        blockerCodes: [],
      };
    },
  };
}

describe('StorageRetentionPressureController', () => {
  it('escalates at 80/90/95 percent and requires two recovery samples', () => {
    // risk: data safety — only measured thresholds may trigger automatic pressure runs.
    const controller = new StorageRetentionPressureController(0, 2 * GiB, 2);
    const time = NOW.getTime();

    expect(controller.observe(disk(80), time).tier).toBe('80');
    expect(controller.observe(disk(90), time + 1).tier).toBe('90');
    expect(controller.observe(disk(95), time + 2).tier).toBe('95');
    expect(controller.observe(disk(75), time + 3).tier).toBe('95');
    expect(controller.observe(disk(75), time + 4).tier).toBe('normal');
  });

  it('keeps a category fair after a 30-target pass and rotates the next pass', async() => {
    // risk: availability — one high-priority category cannot consume more than 30 targets or starve peers.
    const planCalls: string[] = [];
    const repository = new MemoryStorageRetentionStateRepository();
    const testTimers = timers();
    const cleanup = { inventory: async() => inventory([]), plan: async() => { throw new Error('unused'); }, execute: async() => { throw new Error('unused'); } } as unknown as StorageRetentionCleanupAuthority;
    const service = new StorageRetentionService({
      readDiskHealth: async() => ({ state: 'ok', totalBytes: 100 * GiB, freeBytes: 50 * GiB, percentFree: 50 }),
      repository,
      cleanup,
      adapters: [ownerAdapter('application-logs', planCalls), ownerAdapter('package-cache', planCalls)],
      now: () => new Date(NOW),
      randomId: () => 'run-id',
      timers: testTimers.implementation,
    });

    const first = await service.run('manual');
    expect(first.cleanupSummary[0]?.targetCount).toBe(30);
    expect(planCalls).toEqual(['application-logs']);

    const second = await service.run('manual');
    expect(second.cleanupSummary[0]?.targetCount).toBe(30);
    expect(planCalls).toEqual(['application-logs', 'package-cache']);
  });

  it('does not authorize cleanup when the data-disk measurement is unknown', async() => {
    // risk: data safety — missing disk telemetry must never be treated as pressure or authorize deletion.
    let executions = 0;
    const adapter = ownerAdapter('application-logs', []);
    adapter.execute = async(plan) => {
      executions += 1;
      return {
        status: 'completed', completedAt: NOW.toISOString(), removedBytes: plan.estimatedReclaimableBytes,
        guestFreeSpaceDeltaBytes: plan.estimatedReclaimableBytes, skippedCount: 0, blockerCodes: [],
      };
    };
    const cleanup:StorageRetentionCleanupAuthority = {
      inventory: async() => inventory([]),
      plan: async() => { throw new Error('unused'); },
      execute: async() => { throw new Error('unused'); },
    };
    const service = new StorageRetentionService({
      readDiskHealth: async() => ({ state: 'unknown', totalBytes: null, freeBytes: null, percentFree: null }),
      repository: new MemoryStorageRetentionStateRepository(),
      cleanup,
      adapters: [adapter],
      now: () => new Date(NOW),
      randomId: () => 'unknown-disk-run',
      timers: timers().implementation,
    });

    const result = await service.run('manual');

    expect(result.disk.status).toBe('unknown');
    expect(result.categories['application-logs']).toMatchObject({
      cleanupStatus: 'skipped', blockerCode: 'disk-usage-unknown',
    });
    expect(result.cleanupSummary).toHaveLength(0);
    expect(executions).toBe(0);
  });

  it('seals the typed adapter composition at service start', async() => {
    // risk: data safety — owner APIs must be closed over before scheduled cleanup can begin.
    const cleanup:StorageRetentionCleanupAuthority = {
      inventory: async() => inventory([]),
      plan: async() => { throw new Error('unused'); },
      execute: async() => { throw new Error('unused'); },
    };
    const service = new StorageRetentionService({
      readDiskHealth: async() => ({ state: 'unknown', totalBytes: null, freeBytes: null, percentFree: null }),
      repository: new MemoryStorageRetentionStateRepository(),
      cleanup,
      adapters: [ownerAdapter('application-logs', [])],
      now: () => new Date(NOW),
      randomId: () => 'sealed-adapters-run',
      timers: timers().implementation,
    });

    service.start();
    expect(() => service.registerAdapter(ownerAdapter('package-cache', [])))
      .toThrow('Storage-retention adapters must be registered before first start');
    await service.stop();
  });

  it('keeps the overlap lock while an abort-ignoring plan is pending and rejects its late plan', async() => {
    // risk: data safety — a late plan cannot execute and an overlapping run cannot take the lock.
    const waiting = deferred<StorageRetentionPlan | undefined>();
    const enteredPlan = deferred<void>();
    let executions = 0;
    const lateAdapter:StorageRetentionCategoryAdapter = {
      category: 'application-logs',
      adapterId: 'late-plan-test',
      operation: 'diagnostic-log-writer',
      inspect: async() => usage(),
      plan: async() => { enteredPlan.resolve(); return waiting.promise; },
      execute: async() => {
        executions += 1;
        return { status: 'completed', completedAt: NOW.toISOString(), removedBytes: 1, guestFreeSpaceDeltaBytes: 1, skippedCount: 0, blockerCodes: [] };
      },
    };
    const testTimers = timers();
    const service = new StorageRetentionService({
      readDiskHealth: async() => ({ state: 'ok', totalBytes: 100 * GiB, freeBytes: 50 * GiB, percentFree: 50 }),
      repository: new MemoryStorageRetentionStateRepository(),
      cleanup: { inventory: async() => inventory([]), plan: async() => { throw new Error('unused'); }, execute: async() => { throw new Error('unused'); } },
      adapters: [lateAdapter],
      now: () => new Date(NOW),
      randomId: () => 'run-id',
      timers: testTimers.implementation,
    });

    const running = service.run('manual');
    await enteredPlan.promise;
    testTimers.deadlines[0]();
    const overlap = await service.run('hourly');
    expect(overlap.status).toBe('skipped-overlap');
    waiting.resolve({
      adapterId: 'late-plan-test', category: 'application-logs', operation: 'diagnostic-log-writer',
      planId: 'late-plan', createdAt: NOW.toISOString(), expiresAt: new Date(NOW.getTime() + 60_000).toISOString(),
      candidateCount: 1, estimatedReclaimableBytes: 1,
    });

    const result = await running;
    expect(result.status).toBe('partial');
    expect(executions).toBe(0);
  });

  it('waits for an owner mutation to settle before stop releases the pass', async() => {
    // risk: data safety — shutdown cannot release the coordinator while an owner API may still mutate.
    const executing = deferred<void>();
    const mutation = deferred<{
      status: 'completed'; completedAt: string; removedBytes: number;
      guestFreeSpaceDeltaBytes: number; skippedCount: number; blockerCodes: string[];
    }>();
    const testTimers = timers();
    const originalAdapter = ownerAdapter('application-logs', [], mutation);
    originalAdapter.execute = async(_plan, context) => {
      expect(context.signal.aborted).toBe(false);
      executing.resolve();
      return mutation.promise;
    };
    const waitingService = new StorageRetentionService({
      readDiskHealth: async() => ({ state: 'ok', totalBytes: 100 * GiB, freeBytes: 50 * GiB, percentFree: 50 }),
      repository: new MemoryStorageRetentionStateRepository(),
      cleanup: { inventory: async() => inventory([]), plan: async() => { throw new Error('unused'); }, execute: async() => { throw new Error('unused'); } },
      adapters: [originalAdapter],
      now: () => new Date(NOW),
      randomId: () => 'run-id',
      timers: testTimers.implementation,
    });
    waitingService.start();
    await executing.promise;
    testTimers.deadlines[0]();
    let stopped = false;
    const stopping = waitingService.stop().then(() => { stopped = true; });
    await Promise.resolve();
    expect(stopped).toBe(false);
    mutation.resolve({ status: 'completed', completedAt: NOW.toISOString(), removedBytes: 1, guestFreeSpaceDeltaBytes: 1, skippedCount: 0, blockerCodes: [] });
    await stopping;
    expect(stopped).toBe(true);
  });

  it('persists path-free cleanup receipts and rejects unsafe path-bearing identifiers', async() => {
    // risk: privacy — persisted policy and receipts must never disclose local filesystem paths.
    const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'sulla-retention-test-'));
    const statePath = path.join(directory, 'retention', 'state.json');
    const repository = new JsonStorageRetentionStateRepository(statePath);
    const target = cleanupTarget();
    const authorityPlan = {
      id: 'cleanup-plan-1',
      createdAt: NOW.toISOString(),
      expiresAt: new Date(NOW.getTime() + 60_000).toISOString(),
      selectedTargetIds: ['target-1'],
      targets: [{ id: 'target-1', path: SENSITIVE_PATH }],
      blocked: [],
      estimatedRecoverableBytes: 300,
    } as unknown as StorageCleanupPlan;
    const authorityReceipt = {
      planId: authorityPlan.id,
      status: 'completed',
      startedAt: NOW.toISOString(),
      finishedAt: NOW.toISOString(),
      targets: [{ id: 'target-1', path: SENSITIVE_PATH, status: 'removed' }],
      removedBytes: 300,
      guestFreeSpaceDeltaBytes: 300,
    } as unknown as StorageCleanupReceipt;
    const cleanup:StorageRetentionCleanupAuthority = {
      inventory: vi.fn().mockResolvedValue(inventory([target])),
      plan: vi.fn().mockResolvedValue(authorityPlan),
      execute: vi.fn().mockResolvedValue(authorityReceipt),
    };
    const now = () => new Date(NOW);
    const adapter = new StorageCleanupRetentionAdapter(
      'agent-workspaces', cleanup, new StorageCleanupRetentionInventoryReader(cleanup, now), now,
    );
    const service = new StorageRetentionService({
      readDiskHealth: async() => ({ state: 'ok', totalBytes: 100 * GiB, freeBytes: 50 * GiB, percentFree: 50 }),
      repository,
      cleanup,
      adapters: [adapter],
      now,
      randomId: () => 'retention-run-1',
      timers: timers().implementation,
    });

    try {
      const result = await service.run('manual');
      const stateText = await fs.readFile(statePath, 'utf8');
      expect(result.cleanupSummary).toHaveLength(1);
      expect(cleanup.plan).toHaveBeenCalledWith({ targetIds: ['target-1'] });
      expect(JSON.stringify(result)).not.toContain(SENSITIVE_PATH);
      expect(stateText).not.toContain(SENSITIVE_PATH);
      expect(stateText).not.toContain('target-1');
      const unsafeReceipt = { ...result, runId: SENSITIVE_PATH };
      expect(() => new StorageRetentionReceiptValidator().validate(unsafeReceipt)).toThrow('Invalid storage-retention receipt');
      const unsafePlanId = {
        ...result,
        cleanupSummary: result.cleanupSummary.map(item => ({ ...item, planId: SENSITIVE_PATH })),
      };
      expect(() => new StorageRetentionReceiptValidator().validate(unsafePlanId)).toThrow('Invalid storage-retention cleanup receipt');
    } finally {
      await fs.rm(directory, { recursive: true, force: true });
    }
  });
});
