// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import { describe, expect, it, vi } from 'vitest';

import { ProviderCliVersionPruner } from '@pkg/backend/ProviderCliVersionPruner';
import { SettingsDrivenAgentContainerPruner } from '@pkg/main/agentContainerPrune/SettingsDrivenAgentContainerPruner';
import { ManagedImageGenerationPolicy } from '@pkg/main/vmStorageRetention/ManagedImageGenerationPolicy';
import { VmStorageMaintenanceSettings } from '@pkg/main/vmStorageRetention/VmStorageMaintenanceSettings';
import { VmStorageRetentionRunner } from '@pkg/main/vmStorageRetention/VmStorageRetentionRunner';
import { VmStorageRetentionStateStore } from '@pkg/main/vmStorageRetention/VmStorageRetentionStateStore';

const image = (id: string, createdAt: string, tag: string) => ({
  id,
  createdAt,
  repoTags: [tag],
  repoDigests: [],
  uniqueBytes: 10,
});

describe('VM storage retention safety', () => {
  // Story: VM image retention keeps the pinned current image, one previous generation, and every image still used by a container
  // Asked: 2026-12-10 · Source: ACCEPTANCE-agent-workspace-isolation.md, L7
  // Catches: cleanup deleting a rollback image, a pin, or an image referenced by any container
  it('only plans old unpinned and unused managed image generations', () => {
    const policy = new ManagedImageGenerationPolicy({ repositoryOf: () => 'merchant/sulla' });
    const plan = policy.plan({
      complete: true,
      observedAt: '2026-12-10T04:00:00Z',
      usedBytes: 40,
      images: [
        image('current', '2026-12-10T04:00:00Z', 'merchant/sulla:current'),
        image('previous', '2026-12-10T03:00:00Z', 'merchant/sulla:previous'),
        image('in-use', '2026-12-10T02:00:00Z', 'merchant/sulla:in-use'),
        image('old', '2026-12-10T01:00:00Z', 'merchant/sulla:old'),
      ],
      containers: [{ state: 'running', imageId: 'in-use', imageReferences: [] }],
      pins: { complete: true, managedRepositories: ['merchant/sulla'], references: ['merchant/sulla:current'], imageIds: [] },
    });

    expect(plan.removals.map(item => item.imageId)).toEqual(['old']);
  });

  // Story: Invalid storage settings are rejected so cleanup cannot run with unsafe caps or intervals
  // Asked: 2026-12-10 · Source: ACCEPTANCE-agent-workspace-isolation.md, L7/L9
  // Catches: negative, out-of-range, fractional integer, or unknown settings being accepted
  it.each([
    { 'storage.logs.maxMb': 9 },
    { 'storage.logs.maxMb': 10.5 },
    { 'storage.dockerPrune.agentContainerRetentionHours': 0 },
    { 'storage.unknown': true },
  ])('rejects an invalid settings patch %#', patch => {
    expect(() => VmStorageMaintenanceSettings.validatePatch(patch)).toThrow();
  });

  // Story: One failed maintenance task never prevents later storage safeguards from running
  // Asked: 2026-12-10 · Source: ACCEPTANCE-agent-workspace-isolation.md, L7
  // Catches: a single adapter failure aborting the rest of the retention pass
  it('continues after a task fails', async() => {
    const ran = vi.fn(async() => ({ status: 'completed' as const, bytesFreed: 7, notes: [] }));
    const schedule = () => ({ enabled: true, intervalMs: 1 });
    const state = new VmStorageRetentionStateStore('/unused/vm-storage-retention-state.json');
    vi.spyOn(state, 'read').mockResolvedValue({ version: 1, taskLastRunAt: {}, lastRun: null });
    vi.spyOn(state, 'write').mockResolvedValue();
    const runner = new VmStorageRetentionRunner([
      { name: 'broken', schedule, run: vi.fn(async() => { throw new Error('boom'); }) },
      { name: 'later', schedule, run: ran },
    ], state, { info: vi.fn(), warn: vi.fn(), error: vi.fn() }, () => Date.parse('2026-12-10T18:00:00Z'));

    const result = await runner.runPass(VmStorageMaintenanceSettings.defaults(), { trigger: 'manual', dryRun: false });

    expect(result.tasks).toMatchObject([{ name: 'broken', status: 'failed' }, { name: 'later', status: 'completed' }]);
    expect(ran).toHaveBeenCalledOnce();
  });

  // Story: Turning agent-container pruning off removes nothing
  // Asked: 2026-12-10 · Source: ACCEPTANCE-agent-workspace-isolation.md, L9
  // Catches: the disabled setting still invoking a destructive scheduled pass
  it('uses a dry pass when agent-container pruning is disabled', async() => {
    const scheduled = vi.fn();
    const manual = vi.fn(async() => ({ status: 'completed' }));
    const wrapper = new SettingsDrivenAgentContainerPruner(
      async() => ({ read: async() => ({ enabled: false, retentionMs: 123 }) }),
      () => ({ runScheduledPass: scheduled, runManualPass: manual } as any),
      456,
      false,
      { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
    );

    await wrapper.runScheduledPass();

    expect(manual).toHaveBeenCalledWith({ dryRun: true });
    expect(scheduled).not.toHaveBeenCalled();
  });
});

describe('provider CLI retention', () => {
  // Story: Provider CLI cleanup keeps the selected version, its previous version, and every version pinned by a reopenable task
  // Asked: 2026-12-10 · Source: ACCEPTANCE-agent-workspace-isolation.md, L7
  // Catches: selected, rollback, or task-pinned CLI versions entering the deletion request
  it('deletes only old versions that are neither rollback nor task-pinned', async() => {
    const deleted: string[][] = [];
    const versions = ['4.0.0', '3.0.0', '2.0.0', '1.0.0', '0.5.0'];
    const pruner = new ProviderCliVersionPruner(
      { read: async() => ({ 'claude-code': '3.0.0' }) },
      {
        list: async(root) => root.endsWith('/claude-code') ? versions.map(name => ({ name, type: 'd' as const, mtimeMs: 0 })) : undefined,
        delete: async(_root, names) => { deleted.push([...names]); return []; },
      },
      (current, candidate) => current === undefined || Number(candidate.split('.')[0]) > Number(current.split('.')[0]),
      { pinnedVersions: async() => new Map([['claude-code', new Set(['1.0.0'])]]) },
    );

    const result = await pruner.prune();
    const claude = result.find(item => item.provider === 'claude-code');

    expect(claude?.kept).toEqual(['4.0.0', '3.0.0', '2.0.0', '1.0.0']);
    expect(deleted).toContainEqual(['0.5.0']);
  });
});
