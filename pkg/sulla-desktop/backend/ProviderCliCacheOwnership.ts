// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import {
  LEGACY_REQUIRED_PROVIDER_CLI_IDS,
  PROVIDER_CLI_IDS,
  VERSIONED_PROVIDER_CLI_IDS,
  providerCliContainerSettings,
  type ProviderCliSnapshot,
  type VersionedProviderCliId,
} from '@pkg/shared/providerCliSelection';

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

export interface ProviderCliCachePinnedVersion { provider: VersionedProviderCliId; version: string }

export type ProviderCliCacheOwnerSnapshot =
  | { ready: true; pinnedVersions: readonly ProviderCliCachePinnedVersion[] }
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
 * path. `tryAcquireExclusive({ timeoutMs: 0 })` is a single nonblocking attempt: it
 * returns undefined when any shared holder or other exclusive prevents cleanup,
 * and a failed attempt must not leave a writer-preferring fence that blocks new
 * shared callers. This keeps a stale lease from stalling launches or hourly work.
 */
export interface ProviderCliCacheLeaseRepository {
  readonly guarantees: { crossProcess: true; crashVisible: true };
  acquireShared(): Promise<ProviderCliCacheLeaseHandle>;
  tryAcquireExclusive(options: { timeoutMs: number }): Promise<ProviderCliCacheLeaseHandle | undefined>;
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
  private state: 'active' | 'in-progress' | 'released' = 'active';
  private operationCompletion?: Promise<void>;
  private releaseCompletion?: Promise<void>;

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
    if (this.state === 'in-progress') {
      await this.operationCompletion;
      return;
    }
    await this.release();
  }

  private finishAfter<T>(operation: () => Promise<T>): Promise<T> {
    if (this.state !== 'active') {
      throw new Error('Provider CLI cache use lease is already finishing or released.');
    }
    this.state = 'in-progress';
    // Defer invocation until after operationCompletion is set so a concurrent
    // cancel waits for the active operation instead of releasing underneath it.
    const operationResult = Promise.resolve().then(operation);
    const completion = operationResult.finally(() => this.release());
    this.operationCompletion = completion.then(() => undefined, () => undefined);
    return completion;
  }

  private release(): Promise<void> {
    if (!this.releaseCompletion) {
      this.state = 'released';
      this.releaseCompletion = Promise.resolve().then(() => this.handle.release());
    }
    return this.releaseCompletion;
  }
}

/** Resolves every persisted owner class before exclusive pruning may proceed. */
export class ProviderCliCacheOwnerResolver {
  constructor(
    private readonly source: ProviderCliCacheOwnerSource,
    private readonly snapshotPins: ProviderCliSnapshotPins = new ProviderCliSnapshotPins(),
  ) {}

  async resolve(): Promise<ProviderCliCacheOwnerSnapshot> {
    let inventory: ProviderCliCacheJobInventory;
    try { inventory = await this.source.durableJobs() }
    catch { return { ready: false, reason: 'jobs-unavailable' } }
    if (!inventory || inventory.authoritative !== true || !Array.isArray(inventory.jobs)) {
      return { ready: false, reason: 'jobs-unavailable' };
    }

    const pinned = new Map<VersionedProviderCliId, Set<string>>();
    for (const job of inventory.jobs) {
      if (!job || !Number.isSafeInteger(job.taskCount) || job.taskCount < 0 || !Array.isArray(job.tasks) || job.tasks.length !== job.taskCount) {
        return { ready: false, reason: 'incomplete-job-record' };
      }
      for (const task of job.tasks) {
        if (!task || task.providerCliSnapshot === undefined) {
          return { ready: false, reason: 'missing-task-snapshot' };
        }
        const versions = this.pinnedVersionsFrom(task.providerCliSnapshot);
        if (!versions) return { ready: false, reason: 'invalid-task-snapshot' };
        this.addPinnedVersions(pinned, versions);
      }
    }

    let resumes: ProviderCliCacheConsumerInventory;
    try { resumes = await this.source.nonDelegatedResumeSnapshots() }
    catch { return { ready: false, reason: 'non-delegated-resume-owners-unavailable' } }
    if (!resumes || resumes.authoritative !== true || !Array.isArray(resumes.snapshots)) {
      return { ready: false, reason: 'non-delegated-resume-owners-unavailable' };
    }
    for (const snapshot of resumes.snapshots) {
      const versions = this.pinnedVersionsFrom(snapshot);
      if (!versions) return { ready: false, reason: 'invalid-task-snapshot' };
      this.addPinnedVersions(pinned, versions);
    }

    let crashRecoverableRoots: ProviderCliCacheConsumerInventory;
    try { crashRecoverableRoots = await this.source.crashRecoverableRootContainers() }
    catch { return { ready: false, reason: 'crash-recoverable-root-containers-unavailable' } }
    if (!crashRecoverableRoots || crashRecoverableRoots.authoritative !== true || !Array.isArray(crashRecoverableRoots.snapshots)) {
      return { ready: false, reason: 'crash-recoverable-root-containers-unavailable' };
    }
    for (const snapshot of crashRecoverableRoots.snapshots) {
      const versions = this.pinnedVersionsFrom(snapshot);
      if (!versions) return { ready: false, reason: 'invalid-task-snapshot' };
      this.addPinnedVersions(pinned, versions);
    }

    const pinnedVersions = VERSIONED_PROVIDER_CLI_IDS.flatMap(provider =>
      [...(pinned.get(provider) ?? [])].sort().map(version => ({ provider, version })),
    );
    return { ready: true, pinnedVersions };
  }

  private addPinnedVersions(
    destination: Map<VersionedProviderCliId, Set<string>>,
    versions: readonly ProviderCliCachePinnedVersion[],
  ): void {
    for (const { provider, version } of versions) {
      let pinned = destination.get(provider);
      if (!pinned) {
        pinned = new Set<string>();
        destination.set(provider, pinned);
      }
      pinned.add(version);
    }
  }

  private pinnedVersionsFrom(value: unknown): ProviderCliCachePinnedVersion[] | undefined {
    return this.snapshotPins.pinnedVersionsFrom(value);
  }
}

/** Parses one providerCliSnapshot into the versioned CLI versions it pins. */
export class ProviderCliSnapshotPins {
  private isCompleteSnapshot(snapshot: unknown): snapshot is ProviderCliSnapshot {
    if (snapshot === null || typeof snapshot !== 'object' || Array.isArray(snapshot)) return false;
    const snapshotFields = Object.keys(snapshot);
    if (
      snapshotFields.some(provider => !(PROVIDER_CLI_IDS as readonly string[]).includes(provider)) ||
      LEGACY_REQUIRED_PROVIDER_CLI_IDS.some(provider => !Object.prototype.hasOwnProperty.call(snapshot, provider))
    ) {
      return false;
    }
    const snapshotRecord = snapshot as Record<string, unknown>;
    for (const provider of PROVIDER_CLI_IDS) {
      if (provider === 'antigravity' && !Object.prototype.hasOwnProperty.call(snapshotRecord, provider)) continue;
      if (!Object.prototype.hasOwnProperty.call(snapshotRecord, provider)) return false;
      const selection = snapshotRecord[provider];
      if (selection === null || typeof selection !== 'object' || Array.isArray(selection)) return false;
      const selectionRecord = selection as Record<string, unknown>;
      const selectionFields = Object.keys(selectionRecord);
      if (selectionRecord.mode === 'image-default') {
        if (selectionFields.length !== 1 || selectionFields[0] !== 'mode') return false;
        continue;
      }
      if (
        selectionRecord.mode !== 'versioned' ||
        !(VERSIONED_PROVIDER_CLI_IDS as readonly string[]).includes(provider) ||
        selectionFields.length !== 2 ||
        !selectionFields.includes('mode') ||
        !selectionFields.includes('version') ||
        typeof selectionRecord.version !== 'string'
      ) {
        return false;
      }
    }
    return true;
  }

  /** Versions a snapshot pins, or undefined when it is not a complete, valid snapshot. */
  pinnedVersionsFrom(value: unknown): ProviderCliCachePinnedVersion[] | undefined {
    let snapshot: unknown = value;
    if (typeof snapshot === 'string') {
      try { snapshot = JSON.parse(snapshot) } catch { return undefined }
    }
    // Only a complete, schema-valid image-default snapshot proves an owner pins no versioned CLI.
    // Missing, malformed, or contradictory provider selections cannot authorize cache deletion.
    if (!this.isCompleteSnapshot(snapshot)) return undefined;
    try {
      return providerCliContainerSettings(snapshot).pinned.map(({ provider, version }) => ({
        provider,
        version,
      }));
    } catch { return undefined }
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
    let lease: ProviderCliCacheLeaseHandle | undefined;
    try { lease = await this.leases.tryAcquireExclusive({ timeoutMs: 0 }) }
    catch { throw new ProviderCliCacheOwnershipUnavailableError('cross-process-lease-unavailable') }
    if (!lease) throw new ProviderCliCacheOwnershipUnavailableError('cross-process-lease-unavailable');
    try {
      const owners = await this.owners.resolve();
      if (!owners.ready) throw new ProviderCliCacheOwnershipUnavailableError(owners.reason);
      return await operation(owners);
    } finally {
      // A failed release must not discard the operation's result: the lease
      // repository retries in the background and the next admission purges it.
      await lease.release().catch(() => undefined);
    }
  }

  private assertCrossProcessLease(): void {
    if (this.leases.guarantees?.crossProcess !== true || this.leases.guarantees?.crashVisible !== true) {
      throw new ProviderCliCacheOwnershipUnavailableError('cross-process-lease-unavailable');
    }
  }
}
