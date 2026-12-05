// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { describe, expect, it } from 'vitest';

import type {
  StorageCleanupInventory,
  StorageCleanupPlan,
  StorageCleanupReceipt,
  StorageCleanupTarget,
} from '@pkg/main/storageCleanup/StorageCleanupService';
import {
  StorageCleanupRetentionAdapter,
  StorageCleanupRetentionInventoryReader,
} from '@pkg/main/storageRetention/StorageCleanupRetentionAdapter';
import {
  JsonStorageRetentionStateRepository,
  StorageRetentionReceiptValidator,
} from '@pkg/main/storageRetention/StorageRetentionPolicy';
import type { StorageRetentionCleanupAuthority } from '@pkg/main/storageRetention/StorageRetentionContracts';
import { StorageRetentionService } from '@pkg/main/storageRetention/StorageRetentionService';

const GiB = 1024 * 1024 * 1024;
const NOW = new Date('2026-12-04T00:00:00.000Z');
const SENSITIVE_PATH = '/mnt/data/sulla/runtime/agents/private-checkout';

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

function eligibleTarget(): StorageCleanupTarget {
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
    estimatedRecoverableBytes: 300,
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
  };
}

describe('StorageCleanupRetentionAdapter', () => {
  it('uses StorageCleanup authority and persists path-free receipts only', async() => {
    // risk: privacy and data safety — Git/worktree deletion must remain authority-validated and receipts path-free.
    const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'sulla-retention-test-'));
    const statePath = path.join(directory, 'retention', 'state.json');
    const repository = new JsonStorageRetentionStateRepository(statePath);
    const authorityPlan = {
      id: 'cleanup-plan-1',
      createdAt: NOW.toISOString(),
      expiresAt: new Date(NOW.getTime() + 60_000).toISOString(),
      selectedTargetIds: ['target-1'],
      targets: [{ id: 'target-1', path: SENSITIVE_PATH, source: 'agent' }],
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
    const requestedIds: string[][] = [];
    const cleanup:StorageRetentionCleanupAuthority = {
      inventory: async() => inventory([eligibleTarget()]),
      plan: async(input) => {
        requestedIds.push([...input.targetIds]);
        return authorityPlan;
      },
      execute: async() => authorityReceipt,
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
    });

    try {
      const result = await service.run('manual');
      const stateText = await fs.readFile(statePath, 'utf8');
      expect(result.cleanupSummary).toHaveLength(1);
      expect(requestedIds).toEqual([['target-1']]);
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
