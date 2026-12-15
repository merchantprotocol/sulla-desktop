// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import { providerCliContainerSettings, type ProviderCliSnapshot } from '@pkg/shared/providerCliSelection';

export interface ProviderCliCacheJobTask { providerCliSnapshot?: unknown }
export interface ProviderCliCacheJob { taskCount: number; tasks: readonly ProviderCliCacheJobTask[] }
export type ProviderCliCacheJobInventory =
  | { authoritative: true; jobs: readonly ProviderCliCacheJob[] }
  | { authoritative: false };

/** An inventory is usable only when its source can prove the list is complete. */
export type ProviderCliCacheConsumerInventory =
  | { authoritative: true; snapshots: readonly unknown[] }
  | { authoritative: false };

/** Durable owners not covered by the selected setting or ProviderCliPinnedVersionRepository. */
export interface ProviderCliCacheOwnerSource {
  durableJobs(): Promise<ProviderCliCacheJobInventory>;
  nonDelegatedResumeSnapshots(): Promise<ProviderCliCacheConsumerInventory>;
  crashRecoverableRootContainers(): Promise<ProviderCliCacheConsumerInventory>;
}

export type ProviderCliCacheBlockReason =
  | 'cross-process-lease-unavailable'
  | 'jobs-unavailable'
  | 'non-delegated-resume-owners-unavailable'
  | 'crash-recoverable-root-containers-unavailable'
  | 'incomplete-job-record'
  | 'missing-task-snapshot'
  | 'invalid-task-snapshot'
  | 'provider-cli-selection-unavailable'
  | 'provider-cli-selection-invalid'
  | 'provider-cli-pins-unavailable';

export type ProviderCliCacheOwnerSnapshot =
  | { ready: true; pinnedPrefixes: readonly string[] }
  | { ready: false; reason: ProviderCliCacheBlockReason };

/**
 * A durable shared lease handle. Its backing repository must serialize across
 * Desktop processes and leave an unresolved lease visible after a process
 * crash; only recovery with authoritative owner evidence may clear one.
 */
export interface ProviderCliCacheLeaseHandle {
  release(): Promise<void>;
}

/**
 * The repository is the cross-process fence around every provider-CLI cache
 * reader/writer. `acquireShared` must persist before the caller resolves a CLI
 * path; `acquireExclusive` must wait for every shared holder and fence new ones.
 */
export interface ProviderCliCacheLeaseRepository {
  readonly guarantees: { crossProcess: true; crashVisible: true };
  acquireShared(): Promise<ProviderCliCacheLeaseHandle>;
  acquireExclusive(): Promise<ProviderCliCacheLeaseHandle>;
}

/**
 * Every provider CLI download/publish/selection/restart and every launch,
 * restore, or resume acquires before resolving a selection or cache path, then
 * retains the handle through durable pin publication or confirmed container
 * mount. Parked/reopenable tasks stay in the durable-job inventory; root-chat
 * resumes and crash-recoverable containers use their own authoritative
 * inventories. Failed operations release in `finally`; crash-visible lease
 * records remain until recovery proves whether a mount/pin survived.
 */
export class ProviderCliCacheUseLease {
  private released = false;

  constructor(private readonly handle: ProviderCliCacheLeaseHandle) {}

  async publishDurablePin<T>(publish: () => Promise<T>): Promise<T> {
    return await this.finishAfter(publish);
  }

  async publishDurableSelection<T>(publish: () => Promise<T>): Promise<T> {
    return await this.finishAfter(publish);
  }

  async confirmMounted<T>(mount: () => Promise<T>): Promise<T> {
    return await this.finishAfter(mount);
  }

  async cancel(): Promise<void> {
    await this.release();
  }

  private async finishAfter<T>(operation: () => Promise<T>): Promise<T> {
    try { return await operation() } finally { await this.release() }
  }

  private async release(): Promise<void> {
    if (this.released) return;
    this.released = true;
    await this.handle.release();
  }
}

/** Resolves every persisted owner class before exclusive pruning may proceed. */
export class ProviderCliCacheOwnerResolver {
  constructor(private readonly source: ProviderCliCacheOwnerSource) {}

  async resolve(): Promise<ProviderCliCacheOwnerSnapshot> {
    let inventory: ProviderCliCacheJobInventory;
    try { inventory = await this.source.durableJobs() }
    catch { return { ready: false, reason: 'jobs-unavailable' } }
    if (!inventory || inventory.authoritative !== true || !Array.isArray(inventory.jobs)) {
      return { ready: false, reason: 'jobs-unavailable' };
    }

    const pinned = new Set<string>();
    for (const job of inventory.jobs) {
      if (!job || !Number.isSafeInteger(job.taskCount) || job.taskCount < 0 || !Array.isArray(job.tasks) || job.tasks.length !== job.taskCount) {
        return { ready: false, reason: 'incomplete-job-record' };
      }
      for (const task of job.tasks) {
        if (!task || task.providerCliSnapshot === undefined || task.providerCliSnapshot === null) {
          return { ready: false, reason: 'missing-task-snapshot' };
        }
        const prefixes = this.prefixesFrom(task.providerCliSnapshot);
        if (!prefixes) return { ready: false, reason: 'invalid-task-snapshot' };
        prefixes.forEach(prefix => pinned.add(prefix));
      }
    }

    let resumes: ProviderCliCacheConsumerInventory;
    try { resumes = await this.source.nonDelegatedResumeSnapshots() }
    catch { return { ready: false, reason: 'non-delegated-resume-owners-unavailable' } }
    if (!resumes || resumes.authoritative !== true || !Array.isArray(resumes.snapshots)) {
      return { ready: false, reason: 'non-delegated-resume-owners-unavailable' };
    }
    for (const snapshot of resumes.snapshots) {
      const prefixes = this.prefixesFrom(snapshot);
      if (!prefixes) return { ready: false, reason: 'invalid-task-snapshot' };
      prefixes.forEach(prefix => pinned.add(prefix));
    }

    let crashRecoverableRoots: ProviderCliCacheConsumerInventory;
    try { crashRecoverableRoots = await this.source.crashRecoverableRootContainers() }
    catch { return { ready: false, reason: 'crash-recoverable-root-containers-unavailable' } }
    if (!crashRecoverableRoots || crashRecoverableRoots.authoritative !== true || !Array.isArray(crashRecoverableRoots.snapshots)) {
      return { ready: false, reason: 'crash-recoverable-root-containers-unavailable' };
    }
    for (const snapshot of crashRecoverableRoots.snapshots) {
      const prefixes = this.prefixesFrom(snapshot);
      if (!prefixes) return { ready: false, reason: 'invalid-task-snapshot' };
      prefixes.forEach(prefix => pinned.add(prefix));
    }

    return { ready: true, pinnedPrefixes: [...pinned].sort() };
  }

  private prefixesFrom(value: unknown): string[] | undefined {
    let snapshot: unknown = value;
    if (typeof snapshot === 'string') {
      try { snapshot = JSON.parse(snapshot) } catch { return undefined }
    }
    try { return providerCliContainerSettings(snapshot as ProviderCliSnapshot).pinned.map(row => row.prefix) }
    catch { return undefined }
  }
}

export class ProviderCliCacheOwnershipUnavailableError extends Error {
  constructor(readonly reason: ProviderCliCacheBlockReason) {
    super(`Provider CLI cache ownership is unavailable (${ reason }); cleanup must retain every version.`);
    this.name = 'ProviderCliCacheOwnershipUnavailableError';
  }
}

/** Owns the lease and complete owner inventory for the versioned CLI package store. */
export class ProviderCliCacheOwnership {
  constructor(private readonly leases: ProviderCliCacheLeaseRepository, private readonly owners: ProviderCliCacheOwnerResolver) {}

  async acquireUseLease(): Promise<ProviderCliCacheUseLease> {
    this.assertCrossProcessLease();
    return new ProviderCliCacheUseLease(await this.leases.acquireShared());
  }

  async withCleanupLease<T>(operation: (owners: Extract<ProviderCliCacheOwnerSnapshot, { ready: true }>) => Promise<T>): Promise<T> {
    this.assertCrossProcessLease();
    const lease = await this.leases.acquireExclusive();
    try {
      const owners = await this.owners.resolve();
      if (!owners.ready) throw new ProviderCliCacheOwnershipUnavailableError(owners.reason);
      return await operation(owners);
    } finally {
      await lease.release();
    }
  }

  private assertCrossProcessLease(): void {
    if (this.leases.guarantees?.crossProcess !== true || this.leases.guarantees?.crashVisible !== true) {
      throw new ProviderCliCacheOwnershipUnavailableError('cross-process-lease-unavailable');
    }
  }
}
