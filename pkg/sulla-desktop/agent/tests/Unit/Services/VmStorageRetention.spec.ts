// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import { describe, expect, it, vi } from 'vitest';

import { ProviderCliVersionPruner } from '@pkg/backend/ProviderCliVersionPruner';
import { ProviderCliCacheOwnerResolver, ProviderCliCacheOwnership, type ProviderCliCacheOwnerSource } from '@pkg/backend/ProviderCliCacheOwnership';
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
  const imageDefaultSnapshot = {
    'claude-code': { mode: 'image-default' as const },
    codex: { mode: 'image-default' as const },
    opencode: { mode: 'image-default' as const },
    cursor: { mode: 'image-default' as const },
  };
  const authoritativeOwners = (snapshots: readonly unknown[] = []): ProviderCliCacheOwnerSource => ({
    durableJobs: async() => ({ authoritative: true, jobs: snapshots.map(providerCliSnapshot => ({ taskCount: 1, tasks: [{ providerCliSnapshot }] })) }),
    nonDelegatedResumeSnapshots: async() => ({ authoritative: true, snapshots: [] }),
    crashRecoverableRootContainers: async() => ({ authoritative: true, snapshots: [] }),
  });
  const ownership = (source: ProviderCliCacheOwnerSource = authoritativeOwners()) => {
    const release = vi.fn(async() => undefined);
    const tryAcquireExclusive = vi.fn(async({ timeoutMs }: { timeoutMs: number }) => {
      expect(timeoutMs).toBe(0);
      return { release };
    });
    return {
      value: new ProviderCliCacheOwnership(
        { guarantees: { crossProcess: true, crashVisible: true }, acquireShared: vi.fn(), tryAcquireExclusive },
        new ProviderCliCacheOwnerResolver(source),
      ),
      release,
      tryAcquireExclusive,
    };
  };
  const fullPins = () => new Map([
    ['claude-code' as const, new Set<string>()],
    ['codex' as const, new Set<string>()],
    ['antigravity' as const, new Set<string>()],
  ]);
  const entries = (...names: string[]) => names.map(name => ({ name, type: 'd' as const, mtimeMs: 0 }));
  const isNewer = (current: string | undefined, candidate: string) => current === undefined || Number(candidate.split('.')[0]) > Number(current.split('.')[0]);

  // Story: Provider CLI cleanup keeps the selected version, its previous version, and every version pinned by a reopenable task
  // Asked: 2026-12-10 · Source: ACCEPTANCE-agent-workspace-isolation.md, L7
  // Catches: selected, rollback, or task-pinned CLI versions entering the deletion request
  it('deletes only old versions that are neither rollback nor task-pinned', async() => {
    const deleted: string[][] = [];
    const versions = ['4.0.0', '3.0.0', '2.0.0', '1.0.0', '0.5.0'];
    const fence = ownership(authoritativeOwners([imageDefaultSnapshot]));
    const pruner = new ProviderCliVersionPruner({
      selections: { read: async() => ({ 'claude-code': '3.0.0', codex: undefined }) },
      directory: {
        list: async(root) => root.endsWith('/claude-code') ? entries(...versions) : [],
        delete: async(_root, names) => { deleted.push([...names]); return []; },
      },
      isNewer,
      pins: { pinnedVersions: async() => new Map([['claude-code', new Set(['1.0.0'])], ['codex', new Set<string>()], ['antigravity', new Set<string>()]]) },
      ownership: fence.value,
      mutationGuard: { assertMutationAllowed: async() => true },
    });

    const result = await pruner.prune();
    const claude = result.find(item => item.provider === 'claude-code');

    expect(claude?.kept).toEqual(['4.0.0', '3.0.0', '2.0.0', '1.0.0']);
    expect(deleted).toContainEqual(['0.5.0']);
    expect(fence.release).toHaveBeenCalledOnce();
  });

  // Story: Provider CLI cleanup retains everything unless complete ownership evidence and the exclusive lease make deletion safe
  // Asked: 2026-12-15 · Source: hourly sweep brief, dependent product PR #3905
  // Catches: an unfenced cleanup deleting a CLI version while another process may still resolve or mount it
  it('does not delete when ownership is not configured', async() => {
    const remove = vi.fn(async() => []);
    const pruner = new ProviderCliVersionPruner({
      selections: { read: async() => ({}) },
      directory: { list: async() => entries('1.0.0'), delete: remove },
      isNewer,
      pins: { pinnedVersions: async() => fullPins() },
      mutationGuard: { assertMutationAllowed: async() => true },
    });

    const result = await pruner.prune();

    expect(remove).not.toHaveBeenCalled();
    expect(result.every(row => row.note === 'ownership-unavailable:cross-process-lease-unavailable')).toBe(true);
  });

  // Story: Provider CLI cleanup retains everything unless complete ownership evidence and the exclusive lease make deletion safe
  // Asked: 2026-12-15 · Source: hourly sweep brief, dependent product PR #3905
  // Catches: incomplete or corrupt durable-owner snapshots being mistaken for proof that no owner pins a version
  it.each([
    ['incomplete', { ...imageDefaultSnapshot, cursor: undefined }],
    ['corrupt', null],
  ])('does not delete for a %s durable-owner snapshot', async(_label, snapshot) => {
    const remove = vi.fn(async() => []);
    const fence = ownership(authoritativeOwners([snapshot]));
    const pruner = new ProviderCliVersionPruner({
      selections: { read: async() => ({ 'claude-code': '2.0.0', codex: undefined }) },
      directory: { list: async(root) => root.endsWith('/claude-code') ? entries('2.0.0', '1.0.0', '0.5.0') : [], delete: remove },
      isNewer,
      pins: { pinnedVersions: async() => fullPins() },
      ownership: fence.value,
      mutationGuard: { assertMutationAllowed: async() => true },
    });

    const result = await pruner.prune();

    expect(remove).not.toHaveBeenCalled();
    expect(result.every(row => row.note === 'ownership-unavailable:invalid-task-snapshot')).toBe(true);
  });

  it('prunes old antigravity versions while allowing legacy 4-key durable snapshots', async() => {
    const deleted: string[][] = [];
    const legacyFourKey = {
      'claude-code': { mode: 'image-default' }, codex: { mode: 'image-default' },
      opencode: { mode: 'image-default' }, cursor: { mode: 'image-default' },
    };
    const fence = ownership(authoritativeOwners([legacyFourKey]));
    const pruner = new ProviderCliVersionPruner({
      selections: { read: async() => ({ antigravity: '3.0.0' }) },
      directory: {
        list: async(root) => root.endsWith('/antigravity') ? entries('3.0.0', '2.0.0', '1.0.0', '0.5.0') : [],
        delete: async(_root, names) => { deleted.push([...names]); return []; },
      },
      isNewer,
      pins: { pinnedVersions: async() => new Map([['claude-code', new Set<string>()], ['codex', new Set<string>()], ['antigravity', new Set(['1.0.0'])]]) },
      ownership: fence.value,
      mutationGuard: { assertMutationAllowed: async() => true },
    });

    const result = await pruner.prune();
    const ag = result.find(item => item.provider === 'antigravity');
    expect(ag?.kept).toEqual(['3.0.0', '2.0.0', '1.0.0']);
    expect(deleted).toContainEqual(['0.5.0']);
  });

  // Story: Provider CLI cleanup retains everything unless complete ownership evidence and the exclusive lease make deletion safe
  // Asked: 2026-12-15 · Source: hourly sweep brief, dependent product PR #3905
  // Catches: a busy or failed exclusive lease being treated as permission to delete
  it.each(['unavailable', 'throws'] as const)('does not delete when the bounded exclusive lease %s', async(mode) => {
    const remove = vi.fn(async() => []);
    const leases = {
      guarantees: { crossProcess: true as const, crashVisible: true as const },
      acquireShared: vi.fn(),
      tryAcquireExclusive: vi.fn(async({ timeoutMs }: { timeoutMs: number }) => {
        expect(timeoutMs).toBe(0);
        if (mode === 'throws') throw new Error('busy');
        return undefined;
      }),
    };
    const pruner = new ProviderCliVersionPruner({
      selections: { read: async() => ({}) },
      directory: { list: async() => entries('1.0.0'), delete: remove },
      isNewer,
      pins: { pinnedVersions: async() => fullPins() },
      ownership: new ProviderCliCacheOwnership(leases, new ProviderCliCacheOwnerResolver(authoritativeOwners())),
      mutationGuard: { assertMutationAllowed: async() => true },
    });

    await pruner.prune();

    expect(remove).not.toHaveBeenCalled();
    expect(leases.tryAcquireExclusive).toHaveBeenCalledWith({ timeoutMs: 0 });
  });

  // Story: Provider CLI cleanup validates every provider before making an irreversible deletion
  // Asked: 2026-12-15 · Source: hourly sweep brief, dependent product PR #3905
  // Catches: a valid earlier provider being deleted before a corrupt later provider selection fails closed
  it('does not delete an earlier provider when a later provider selection is invalid', async() => {
    const remove = vi.fn(async() => []);
    const fence = ownership();
    const pruner = new ProviderCliVersionPruner({
      selections: { read: async() => ({ 'claude-code': '2.0.0', codex: 'latest' }) },
      directory: { list: async(root) => root.endsWith('/claude-code') ? entries('2.0.0', '1.0.0', '0.5.0') : entries('1.0.0'), delete: remove },
      isNewer,
      pins: { pinnedVersions: async() => fullPins() },
      ownership: fence.value,
      mutationGuard: { assertMutationAllowed: async() => true },
    });

    await pruner.prune();

    expect(remove).not.toHaveBeenCalled();
  });

  // Story: Disabling cleanup during a pass stops each pending provider CLI deletion, while dry-run stays read-only
  // Asked: 2026-12-15 · Source: hourly sweep brief, dependent product PR #3905
  // Catches: one stale policy decision authorizing later deletes, guard errors becoming permission, or dry-run mutating the guest
  it.each(['deny', 'throw'] as const)('rechecks the mutation guard per candidate when it will %s', async(mode) => {
    const remove = vi.fn(async() => []);
    const guard = vi.fn(async() => {
      if (mode === 'throw') throw new Error('policy unavailable');
      return false;
    });
    const pruner = new ProviderCliVersionPruner({
      selections: { read: async() => ({ 'claude-code': '3.0.0', codex: undefined }) },
      directory: { list: async(root) => root.endsWith('/claude-code') ? entries('3.0.0', '2.0.0', '1.0.0', '0.5.0') : [], delete: remove },
      isNewer,
      pins: { pinnedVersions: async() => fullPins() },
      ownership: ownership().value,
      mutationGuard: { assertMutationAllowed: guard },
    });

    const result = await pruner.prune();

    expect(guard).toHaveBeenCalledTimes(2);
    expect(remove).not.toHaveBeenCalled();
    expect(result[0]?.kept).toContain('1.0.0');
    expect(result[0]?.kept).toContain('0.5.0');
  });

  // Story: Disabling cleanup during a pass stops each pending provider CLI deletion, while dry-run stays read-only
  // Asked: 2026-12-15 · Source: hourly sweep brief, dependent product PR #3905
  // Catches: a dry-run invoking mutable policy state or forgetting to pass the guest deletion adapter its read-only flag
  it('keeps dry-run independent of the mutation guard and marks every candidate read-only', async() => {
    const remove = vi.fn(async() => []);
    const guard = vi.fn(async() => { throw new Error('must not run'); });
    const pruner = new ProviderCliVersionPruner({
      selections: { read: async() => ({ 'claude-code': '3.0.0', codex: undefined }) },
      directory: { list: async(root) => root.endsWith('/claude-code') ? entries('3.0.0', '2.0.0', '1.0.0') : [], delete: remove },
      isNewer,
      pins: { pinnedVersions: async() => fullPins() },
      ownership: ownership().value,
      mutationGuard: { assertMutationAllowed: guard },
    });

    await pruner.prune({ dryRun: true });

    expect(guard).not.toHaveBeenCalled();
    expect(remove).toHaveBeenCalledWith(expect.stringContaining('/claude-code'), ['1.0.0'], true);
  });

  // Story: Provider CLI cleanup keeps the exact provider and version owned by every durable runtime, regardless of cache root
  // Asked: 2026-12-15 · Source: hourly sweep brief, dependent product PR #3905
  // Catches: root-prefix coupling losing an owner pin and deleting its mounted provider version
  it('keeps a pinned owned provider and version under a non-default cache root', async() => {
    const remove = vi.fn(async() => []);
    const ownerSnapshot = { ...imageDefaultSnapshot, codex: { mode: 'versioned' as const, version: '1.0.0' } };
    const pruner = new ProviderCliVersionPruner({
      selections: { read: async() => ({ 'claude-code': undefined, codex: '2.0.0' }) },
      directory: { list: async(root) => root.endsWith('/codex') ? entries('2.0.0', '1.0.0', '0.5.0') : [], delete: remove },
      isNewer,
      pins: { pinnedVersions: async() => fullPins() },
      root: '/synthetic/provider-clis',
      ownership: ownership(authoritativeOwners([ownerSnapshot])).value,
      mutationGuard: { assertMutationAllowed: async() => true },
    });

    const result = await pruner.prune();

    expect(result.find(row => row.provider === 'codex')?.kept).toEqual(['2.0.0', '1.0.0']);
    expect(remove).toHaveBeenCalledWith('/synthetic/provider-clis/codex', ['0.5.0'], false);
  });
});
