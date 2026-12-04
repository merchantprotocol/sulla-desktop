// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { describe, expect, it, vi } from 'vitest';

import type {
  StorageCleanupInventory,
  StorageCleanupTarget,
} from '@pkg/main/storageCleanup/StorageCleanupService';
import {
  MemoryStorageRetentionStateRepository,
} from '@pkg/main/storageRetention/StorageRetentionPolicy';
import type {
  StorageRetentionCategoryAdapter,
  StorageRetentionCategoryUsage,
  StorageRetentionCleanupAuthority,
  StorageRetentionPlan,
} from '@pkg/main/storageRetention/StorageRetentionContracts';
import {
  StorageRetentionService,
  type StorageRetentionTimers,
} from '@pkg/main/storageRetention/StorageRetentionService';

const GiB = 1024 * 1024 * 1024;
const NOW = new Date('2026-12-04T00:00:00.000Z');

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

describe('StorageRetentionService', () => {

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
    expect(first.categories['application-logs']).toMatchObject({
      adapterId: 'test-application-logs', operation: 'diagnostic-log-writer',
    });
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

  it('reports unwired PostgreSQL aggregate usage as unknown without adding cleanup policy', async() => {
    // risk: data safety — the engine must not imply zero Postgres usage or invent table deletion.
    const repository = new MemoryStorageRetentionStateRepository();
    const cleanup:StorageRetentionCleanupAuthority = {
      inventory: async() => inventory([]),
      plan: async() => { throw new Error('unused'); },
      execute: async() => { throw new Error('unused'); },
    };
    const service = new StorageRetentionService({
      readDiskHealth: async() => ({ state: 'ok', totalBytes: 100 * GiB, freeBytes: 50 * GiB, percentFree: 50 }),
      repository,
      cleanup,
      adapters: [],
      now: () => new Date(NOW),
      randomId: () => 'postgres-status-run',
      timers: timers().implementation,
    });

    const result = await service.run('manual');
    const state = await repository.read();

    expect(result.categories.postgres).toMatchObject({
      status: 'unknown', blockerCode: 'postgres-aggregate-usage-unavailable', cleanupStatus: 'not-requested',
    });
    expect(result.categories.postgres?.adapterId).toBeUndefined();
    expect(result.categories.postgres?.operation).toBeUndefined();
    expect(result.cleanupSummary.some(item => item.category === 'postgres')).toBe(false);
    expect(state.policy.categories.postgres).toEqual({ automatic: false, maxAgeDays: null, maxBytes: null });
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

  it('rejects a runtime adapter route that bypasses StorageCleanupService', () => {
    // risk: data safety — runtime eligibility, plan, and receipt must come from the shared cleanup authority.
    const directDeleteAdapter = {
      category: 'conversation-runtime',
      adapterId: 'conversation-runtime',
      operation: 'conversation-runtime-owner-api',
      inspect: async() => usage(),
      plan: async() => undefined,
      execute: async() => ({
        status: 'completed', completedAt: NOW.toISOString(), removedBytes: 0,
        guestFreeSpaceDeltaBytes: 0, skippedCount: 0, blockerCodes: [],
      }),
    } as unknown as StorageRetentionCategoryAdapter;
    const cleanup:StorageRetentionCleanupAuthority = {
      inventory: async() => inventory([]),
      plan: async() => { throw new Error('unused'); },
      execute: async() => { throw new Error('unused'); },
    };

    expect(() => new StorageRetentionService({
      readDiskHealth: async() => ({ state: 'unknown', totalBytes: null, freeBytes: null, percentFree: null }),
      repository: new MemoryStorageRetentionStateRepository(),
      cleanup,
      adapters: [directDeleteAdapter],
      now: () => new Date(NOW),
      randomId: () => 'reject-direct-runtime-delete',
      timers: timers().implementation,
    })).toThrow('Invalid storage-retention adapter');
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

});
