// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { describe, expect, it } from 'vitest';

import type {
  StorageCleanupInventory,
  StorageCleanupPlan,
  StorageCleanupReceipt,
} from '@pkg/main/storageCleanup/StorageCleanupService';
import type {
  StorageRetentionCategoryAdapter,
  StorageRetentionCategoryUsage,
  StorageRetentionCleanupAuthority,
} from '@pkg/main/storageRetention/StorageRetentionContracts';
import { MemoryStorageRetentionStateRepository } from '@pkg/main/storageRetention/StorageRetentionPolicy';
import { StorageRetentionService } from '@pkg/main/storageRetention/StorageRetentionService';

const GiB = 1024 * 1024 * 1024;
const NOW = new Date('2026-12-04T00:00:00.000Z');

function emptyInventory(): StorageCleanupInventory {
  return {
    generatedAt: NOW.toISOString(), status: 'ready', targets: [], projects: [],
    allocatedBytes: 0, measuredAllocatedBytes: 0, unmeasuredCount: 0, eligibleBytes: 0,
    scanErrors: [], authorityAvailable: true, runtimeAvailable: true,
    accounting: { guest: 'test fixture', host: 'test fixture' },
  };
}

function usage(): StorageRetentionCategoryUsage {
  return {
    status: 'measured', usedBytes: 100, safelyReclaimableBytes: 30,
    protectedBytes: 70, observedAt: NOW.toISOString(), blockers: [],
  };
}

describe('StorageRetentionService runtime StorageCleanup route', () => {
  it('revalidates category ownership before mutation and persists a path-free receipt', async() => {
    // risk: data safety — runtime owner IDs must be revalidated as runtime targets before StorageCleanup executes.
    const repository = new MemoryStorageRetentionStateRepository();
    const initial = await repository.read();
    await repository.write({
      ...initial,
      policy: {
        ...initial.policy,
        categories: {
          ...initial.policy.categories,
          'conversation-runtime': { ...initial.policy.categories['conversation-runtime'], automatic: true },
        },
      },
    });

    const plannedTargetIds: string[][] = [];
    const executedPlanIds: string[] = [];
    let revalidatedSource = 'conversation-runtime';
    const cleanup:StorageRetentionCleanupAuthority = {
      inventory: async() => emptyInventory(),
      plan: async(input) => {
        plannedTargetIds.push([...input.targetIds]);
        return {
          id: 'validated-runtime-plan',
          createdAt: NOW.toISOString(),
          expiresAt: new Date(NOW.getTime() + 60_000).toISOString(),
          selectedTargetIds: [...input.targetIds],
          targets: input.targetIds.map(id => ({ id, path: '/private/runtime', source: revalidatedSource })),
          blocked: [],
          estimatedRecoverableBytes: 30,
        } as unknown as StorageCleanupPlan;
      },
      execute: async(planId) => {
        executedPlanIds.push(planId);
        return {
          planId,
          status: 'completed',
          finishedAt: NOW.toISOString(),
          targets: [{ id: 'runtime-target', status: 'removed' }],
          removedBytes: 30,
          guestFreeSpaceDeltaBytes: 30,
        } as unknown as StorageCleanupReceipt;
      },
    };
    const runtimeAdapter:StorageRetentionCategoryAdapter = {
      category: 'conversation-runtime',
      adapterId: 'conversation-runtime',
      operation: 'storage-cleanup',
      inspect: async() => usage(),
      plan: async() => ({
        adapterId: 'conversation-runtime',
        category: 'conversation-runtime',
        operation: 'storage-cleanup',
        createdAt: NOW.toISOString(),
        expiresAt: new Date(NOW.getTime() + 60_000).toISOString(),
        targetIds: ['runtime-target'],
        estimatedReclaimableBytes: 30,
      }),
    };
    const service = new StorageRetentionService({
      readDiskHealth: async() => ({ state: 'ok', totalBytes: 100 * GiB, freeBytes: 50 * GiB, percentFree: 50 }),
      repository,
      cleanup,
      adapters: [runtimeAdapter],
      now: () => new Date(NOW),
      randomId: () => 'runtime-cleanup-run',
    });

    const completed = await service.run('manual');
    expect(plannedTargetIds).toEqual([['runtime-target']]);
    expect(executedPlanIds).toEqual(['validated-runtime-plan']);
    expect(completed.cleanupSummary).toMatchObject([{
      category: 'conversation-runtime', adapterId: 'conversation-runtime', operation: 'storage-cleanup', targetCount: 1,
    }]);
    expect(JSON.stringify(completed)).not.toContain('/private/runtime');

    revalidatedSource = 'agent';
    const staleCategory = await service.run('manual');
    expect(plannedTargetIds).toEqual([['runtime-target'], ['runtime-target']]);
    expect(executedPlanIds).toEqual(['validated-runtime-plan']);
    expect(staleCategory.categories['conversation-runtime']).toMatchObject({
      cleanupStatus: 'failed', blockerCode: 'cleanup-operation-failed',
    });
  });
});
