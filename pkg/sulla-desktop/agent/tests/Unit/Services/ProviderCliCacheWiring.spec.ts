// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import { describe, expect, it, vi } from 'vitest';

import { ProviderCliLaunchFence, ProviderCliLiveSnapshotRegistry } from '@pkg/backend/ProviderCliCacheLiveOwners';
import {
  ProviderCliCacheOwnerResolver,
  ProviderCliCacheOwnership,
  ProviderCliCacheOwnershipUnavailableError,
  type ProviderCliCacheJobInventory,
  type ProviderCliCacheLeaseRepository,
} from '@pkg/backend/ProviderCliCacheOwnership';
import { ProviderCliVersionPruner } from '@pkg/backend/ProviderCliVersionPruner';
import { ProviderCliCacheOwnerInventoryService } from '@pkg/main/vmStorageRetention/ProviderCliCacheOwnerInventoryService';
import { ProviderCliCacheRuntime } from '@pkg/main/vmStorageRetention/ProviderCliCacheRuntime';
import { ProviderCliMaintenanceMutationGuard } from '@pkg/main/vmStorageRetention/ProviderCliMaintenanceMutationGuard';
import { ProviderCliVersionPruneTask } from '@pkg/main/vmStorageRetention/ProviderCliVersionPruneTask';
import { VmStorageMaintenanceSettings } from '@pkg/main/vmStorageRetention/VmStorageMaintenanceSettings';
import { VmStorageMaintenanceDisabledError, type VmRetentionTaskContext } from '@pkg/main/vmStorageRetention/VmStorageRetentionTypes';
import { PROVIDER_CLI_IDS, VERSIONED_PROVIDER_CLI_IDS, type VersionedProviderCliId } from '@pkg/shared/providerCliSelection';

const imageDefaults = Object.fromEntries(PROVIDER_CLI_IDS.map(provider => [provider, { mode: 'image-default' }]));
const claudeSnapshot = (version: string) => ({ ...imageDefaults, 'claude-code': { mode: 'versioned', version } });
const entries = (...names: string[]) => names.map(name => ({ name, type: 'd' as const, mtimeMs: 0 }));
const isNewer = (current: string | undefined, candidate: string) => current === undefined || Number(candidate.split('.').join('')) > Number(current.split('.').join(''));
const noTaskPins = { pinnedVersions: async() => new Map<VersionedProviderCliId, Set<string>>(VERSIONED_PROVIDER_CLI_IDS.map(provider => [provider, new Set<string>()])) };
const enabledSettings = { read: async() => VmStorageMaintenanceSettings.defaults() };

/** In-memory lease table with the repository's admission rules. */
class MemoryLeases implements ProviderCliCacheLeaseRepository {
  readonly guarantees = { crossProcess: true as const, crashVisible: true as const };
  shared = 0;
  exclusive = 0;
  unavailable = false;

  async acquireShared() {
    if (this.unavailable || this.exclusive) throw new ProviderCliCacheOwnershipUnavailableError('cross-process-lease-unavailable');
    this.shared++;
    let released = false;
    return { release: async() => { if (!released) { released = true; this.shared-- } } };
  }

  async tryAcquireExclusive() {
    if (this.unavailable || this.shared || this.exclusive) return undefined;
    this.exclusive++;
    return { release: async() => { this.exclusive-- } };
  }
}

/** The owners a real Desktop process has: durable jobs (with a parked task) plus live containers. */
function cacheWith(jobs: ProviderCliCacheJobInventory, live = new ProviderCliLiveSnapshotRegistry(), leases = new MemoryLeases()) {
  const inventory = new ProviderCliCacheOwnerInventoryService({ read: async() => jobs }, live);
  const ownership = new ProviderCliCacheOwnership(leases, new ProviderCliCacheOwnerResolver(inventory));
  const remove = vi.fn(async(root: string, names: readonly string[], dryRun: boolean) => names.map(name => ({ path: `${ root }/${ name }`, deleted: !dryRun, bytes: 100 })));
  const pruner = new ProviderCliVersionPruner({
    selections: { read: async() => ({ 'claude-code': '3.0.0' }) },
    directory: { list: async(root: string) => root.endsWith('/claude-code') ? entries('3.0.0', '2.0.0', '1.5.0', '1.2.0', '1.0.0') : [], delete: remove },
    isNewer,
    pins: noTaskPins,
    ownership,
    mutationGuard: new ProviderCliMaintenanceMutationGuard(enabledSettings),
  });
  const deleted = () => remove.mock.calls.flatMap(call => [...call[1]]);
  return { pruner, live, leases, deleted, ownership };
}

const parkedJob: ProviderCliCacheJobInventory = {
  authoritative: true,
  jobs: [{ taskCount: 2, tasks: [{ providerCliSnapshot: claudeSnapshot('1.5.0') }, { providerCliSnapshot: null }] }],
};

const context = (patch: Partial<VmRetentionTaskContext> = {}): VmRetentionTaskContext => ({
  dryRun: false, settings: VmStorageMaintenanceSettings.defaults(), freedSoFarBytes: 0, manual: false, ...patch,
});

describe('provider CLI cache pruning with real ownership', () => {
  // Story: The provider CLI cache shrinks again, but never under a running or parked agent
  // Asked: 2026-12-15 · Source: hourly storage sweep review M2 / ACCEPTANCE S6
  // Catches: pruning permanently off (unbounded growth), or deleting a version a running/parked agent uses
  it('deletes only versions no selection, parked job or running container owns', async() => {
    const { pruner, live, deleted } = cacheWith(parkedJob);
    const running = live.hold(claudeSnapshot('1.2.0'));

    const receipt = await new ProviderCliVersionPruneTask(pruner).run(context());

    expect(receipt.status).toBe('completed');
    expect(deleted()).toEqual(['1.0.0']);
    expect(receipt.bytesFreed).toBe(100);

    running.release();
    await new ProviderCliVersionPruneTask(pruner).run(context());
    expect(deleted()).toEqual(['1.0.0', '1.2.0', '1.0.0']);
  });

  // Story: When ownership cannot be proven nothing is deleted and the sweep says so
  // Asked: 2026-12-15 · Source: hourly storage sweep review M2
  // Catches: the task reporting 'completed' while it silently retains every version forever
  it('retains every version and reports blocked while a launch holds the shared lease', async() => {
    const { pruner, leases, deleted } = cacheWith(parkedJob);
    const launch = await leases.acquireShared();

    const receipt = await new ProviderCliVersionPruneTask(pruner).run(context());

    expect(receipt.status).toBe('blocked');
    expect(receipt.notes[0]).toBe('provider-cli-ownership-unavailable:cross-process-lease-unavailable');
    expect(deleted()).toEqual([]);
    await launch.release();
  });

  // Story: Missing durable job evidence blocks cleanup instead of guessing
  // Asked: 2026-12-15 · Source: hourly storage sweep review M2
  // Catches: an unreadable job registry being treated as "no owners" and deleting a parked agent's CLI
  it('blocks when the job registry is not authoritative', async() => {
    const { pruner, deleted } = cacheWith({ authoritative: false });
    const receipt = await new ProviderCliVersionPruneTask(pruner).run(context());
    expect(receipt.status).toBe('blocked');
    expect(deleted()).toEqual([]);
  });

  // Story: Turning maintenance off mid-pass stops CLI deletes immediately
  // Asked: 2026-12-15 · Source: ACCEPTANCE S8
  // Catches: a pass that already started deleting after storage.maintenance.enabled was switched off
  it('keeps every candidate when the pass guard reports maintenance disabled', async() => {
    const { pruner, deleted } = cacheWith(parkedJob);
    const receipt = await new ProviderCliVersionPruneTask(pruner).run(context({
      mutationGuard: { assertAllowed: async() => { throw new VmStorageMaintenanceDisabledError() } },
    }));
    expect(deleted()).toEqual([]);
    expect(receipt.notes.join(' ')).toContain('mutation-guard-blocked:2');
  });

  // Story: A Desktop session whose database cannot provide ownership never prunes
  // Asked: 2026-12-15 · Source: hourly storage sweep review M2
  // Catches: a runtime without lease storage building a pruner that deletes without a fence
  it('builds a retain-all pruner when lease storage is unavailable', async() => {
    const runtime = new ProviderCliCacheRuntime(async() => { throw new Error('database offline') }, { info: vi.fn(), warn: vi.fn() });
    const remove = vi.fn(async() => []);
    const pruner = await runtime.createPruner({
      selections: { read: async() => ({ 'claude-code': '3.0.0' }) },
      directory: { list: async() => entries('3.0.0', '1.0.0'), delete: remove },
      isNewer,
      pins: noTaskPins,
      mutationGuard: new ProviderCliMaintenanceMutationGuard(enabledSettings),
    });
    const receipt = await new ProviderCliVersionPruneTask(pruner).run(context());
    expect(receipt.status).toBe('blocked');
    expect(remove).not.toHaveBeenCalled();
  });
});

describe('provider CLI launch fence', () => {
  // Story: A launch waits out a short prune instead of failing, and holds the lease while it resolves the CLI path
  // Asked: 2026-12-15 · Source: hourly storage sweep review M2/S2
  // Catches: a launch failing because a prune held the exclusive lease, or launching without the fence when it was free
  it('retries while a prune holds the exclusive lease, then admits with a shared lease', async() => {
    const leases = new MemoryLeases();
    const { ownership } = cacheWith(parkedJob, undefined, leases);
    const prune = await leases.tryAcquireExclusive();
    const wait = vi.fn(async() => { await prune!.release() });
    const fence = new ProviderCliLaunchFence(async() => ownership, { warn: vi.fn() }, { delays: [5, 5], delay: { wait } });

    const admission = await fence.admit(1);

    expect(admission.leased).toBe(true);
    expect(wait).toHaveBeenCalledOnce();
    expect(leases.shared).toBe(1);
    admission.release();
    await vi.waitFor(() => expect(leases.shared).toBe(0));
  });

  // Story: A launch never waits on a database outage
  // Asked: 2026-12-15 · Source: PR #3987 review M1
  // Catches: every launch retrying a dead database for ~63 s (each attempt up to ~115 s in pool checkout)
  it('fails fast and launches unfenced on any error other than a held exclusive lease', async() => {
    // risk: availability — launch stall during a database outage
    const warn = vi.fn();
    const acquire = vi.fn(async() => { throw new Error('lease storage offline') });
    const wait = vi.fn(async() => undefined);
    const fence = new ProviderCliLaunchFence(acquire, { warn }, { delays: [1, 1], delay: { wait } });

    const admission = await fence.admit(2);

    expect(admission.leased).toBe(false);
    expect(acquire).toHaveBeenCalledOnce();
    expect(wait).not.toHaveBeenCalled();
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('lease storage offline'));

    const ownership = vi.fn();
    const noPins = await new ProviderCliLaunchFence(ownership, { warn }).admit(0);
    expect(noPins.leased).toBe(false);
    expect(ownership).not.toHaveBeenCalled();
  });

  // Story: A hung database cannot hold a launch past the fence deadline
  // Asked: 2026-12-15 · Source: PR #3987 review M1
  // Catches: one acquisition stuck in pool checkout (~115 s) delaying the launch, and a late lease never being released
  it('gives up at the deadline on a hung acquisition and releases the lease if it arrives later', async() => {
    // risk: availability — launch stall; lease leak blocking pruning
    let grant!: (lease: { cancel(): Promise<void> }) => void;
    const cancel = vi.fn(async() => undefined);
    const ownership = async() => ({ acquireUseLease: () => new Promise(resolve => { grant = resolve as typeof grant }) }) as never;
    const fence = new ProviderCliLaunchFence(ownership, { warn: vi.fn() }, { deadlineMs: 40 });

    const startedAt = Date.now();
    const admission = await fence.admit(1);

    expect(admission.leased).toBe(false);
    expect(Date.now() - startedAt).toBeLessThan(1_000);
    grant({ cancel });
    await vi.waitFor(() => expect(cancel).toHaveBeenCalledOnce());
  });

  // Story: Cancelling a launch stops its wait for the CLI cache lease
  // Asked: 2026-12-15 · Source: PR #3987 review M1
  // Catches: retry sleeps that ignore launchSignal
  it('stops waiting as soon as the launch is aborted', async() => {
    // risk: availability — a cancelled launch keeps a slot busy
    const leases = new MemoryLeases();
    const { ownership } = cacheWith(parkedJob, undefined, leases);
    await leases.tryAcquireExclusive();
    const launch = new AbortController();
    const fence = new ProviderCliLaunchFence(async() => ownership, { warn: vi.fn() }, { deadlineMs: 60_000, delays: [60_000] });

    const startedAt = Date.now();
    const pending = fence.admit(1, launch.signal);
    setTimeout(() => launch.abort(), 20);
    const admission = await pending;

    expect(admission.leased).toBe(false);
    expect(Date.now() - startedAt).toBeLessThan(1_000);
  });

  // Story: A version held by a launch or recovery is owned until it is released
  // Asked: 2026-12-15 · Source: hourly storage sweep review M2
  // Catches: a recovering root container's CLI being pruned between container loss and rebuild
  it('reports live holds as an authoritative inventory and drops them on release', () => {
    const live = new ProviderCliLiveSnapshotRegistry();
    const hold = live.hold(claudeSnapshot('1.2.0'));
    live.hold(undefined).release();
    expect(live.inventory()).toEqual({ authoritative: true, snapshots: [claudeSnapshot('1.2.0')] });
    hold.release();
    hold.release();
    expect(live.inventory()).toEqual({ authoritative: true, snapshots: [] });
  });
});
