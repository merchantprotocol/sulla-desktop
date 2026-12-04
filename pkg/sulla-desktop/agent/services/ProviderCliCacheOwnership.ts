// SPDX-License-Identifier: GPL-2.0-or-later

import { PROVIDER_CLI_IDS, providerCliPinnedPrefixes, providerCliSnapshotForSelection, type ProviderCliSnapshot } from '@pkg/shared/providerCliSelection';

export interface ProviderCliCacheJobTask { status?: string; providerCliSnapshot?: unknown }
export interface ProviderCliCacheJob { status?: string; taskCount: number; tasks: readonly ProviderCliCacheJobTask[] }

export interface ProviderCliCacheOwnerSource {
  selectedCliVersions(): Promise<Record<string, unknown>>;
  durableJobs(): Promise<readonly ProviderCliCacheJob[]>;
  nonDelegatedResumeSnapshots(): Promise<ProviderCliCacheConsumerInventory>;
  crashRecoverableRootContainers(): Promise<ProviderCliCacheConsumerInventory>;
}

/** Complete, authoritative inventory evidence for one non-job consumer class. */
export type ProviderCliCacheConsumerInventory =
  | { authoritative: true; snapshots: readonly unknown[] }
  | { authoritative: false };

export class ProviderCliCacheOwnerSourceAdapter implements ProviderCliCacheOwnerSource {
  constructor(
    private readonly readSelections: () => Promise<Record<string, unknown>>,
    private readonly readJobs: () => Promise<readonly ProviderCliCacheJob[]>,
    private readonly readNonDelegatedResumeSnapshots: () => Promise<ProviderCliCacheConsumerInventory>,
    private readonly readCrashRecoverableRootContainers: () => Promise<ProviderCliCacheConsumerInventory>,
  ) {}

  selectedCliVersions(): Promise<Record<string, unknown>> { return this.readSelections() }
  durableJobs(): Promise<readonly ProviderCliCacheJob[]> { return this.readJobs() }
  nonDelegatedResumeSnapshots(): Promise<ProviderCliCacheConsumerInventory> { return this.readNonDelegatedResumeSnapshots() }
  crashRecoverableRootContainers(): Promise<ProviderCliCacheConsumerInventory> { return this.readCrashRecoverableRootContainers() }
}

export type ProviderCliCacheBlockReason =
  | 'settings-unavailable'
  | 'invalid-settings'
  | 'jobs-unavailable'
  | 'non-delegated-resume-owners-unavailable'
  | 'crash-recoverable-root-containers-unavailable'
  | 'incomplete-job-record'
  | 'missing-task-snapshot'
  | 'invalid-task-snapshot';

export type ProviderCliCacheOwnerSnapshot =
  | { ready: true; pinnedPrefixes: string[] }
  | { ready: false; reason: ProviderCliCacheBlockReason };

interface LeaseWaiter { mode: 'shared' | 'exclusive'; resolve(release: () => void): void }

/** Process-wide reader/writer lease for the app-owned provider CLI store. */
export class ProviderCliCacheLease {
  private activeReaders = 0;
  private activeWriter = false;
  private readonly waiters: LeaseWaiter[] = [];

  async acquireShared(): Promise<() => void> {
    if (!this.activeWriter && !this.waiters.some(waiter => waiter.mode === 'exclusive')) {
      this.activeReaders++;
      return this.releaseFor('shared');
    }
    return await new Promise(resolve => { this.waiters.push({ mode: 'shared', resolve }); this.drain(); });
  }

  async acquireExclusive(): Promise<() => void> {
    if (!this.activeWriter && this.activeReaders === 0 && this.waiters.length === 0) {
      this.activeWriter = true;
      return this.releaseFor('exclusive');
    }
    return await new Promise(resolve => { this.waiters.push({ mode: 'exclusive', resolve }); this.drain(); });
  }

  async withShared<T>(operation: () => Promise<T>): Promise<T> {
    const release = await this.acquireShared();
    try { return await operation() } finally { release() }
  }

  async withExclusive<T>(operation: () => Promise<T>): Promise<T> {
    const release = await this.acquireExclusive();
    try { return await operation() } finally { release() }
  }

  private releaseFor(mode: LeaseWaiter['mode']): () => void {
    let released = false;
    return () => {
      if (released) return;
      released = true;
      if (mode === 'exclusive') this.activeWriter = false;
      else this.activeReaders--;
      this.drain();
    };
  }

  private drain(): void {
    if (this.activeWriter || this.waiters.length === 0) return;
    if (this.waiters[0].mode === 'exclusive') {
      if (this.activeReaders !== 0) return;
      const waiter = this.waiters.shift()!;
      this.activeWriter = true;
      waiter.resolve(this.releaseFor('exclusive'));
      return;
    }
    while (this.waiters[0]?.mode === 'shared' && !this.activeWriter) {
      const waiter = this.waiters.shift()!;
      this.activeReaders++;
      waiter.resolve(this.releaseFor('shared'));
    }
  }
}

/** Resolves every durable owner before cleanup may inspect or mutate this store. */
export class ProviderCliCacheOwnerResolver {
  constructor(private readonly source: ProviderCliCacheOwnerSource) {}

  async resolve(): Promise<ProviderCliCacheOwnerSnapshot> {
    let selections: Record<string, unknown>;
    try { selections = await this.source.selectedCliVersions() }
    catch { return { ready: false, reason: 'settings-unavailable' } }
    if (!selections || typeof selections !== 'object' || Array.isArray(selections)) return { ready: false, reason: 'invalid-settings' };
    if (Object.keys(selections).some(provider => !(PROVIDER_CLI_IDS as readonly string[]).includes(provider))) return { ready: false, reason: 'invalid-settings' };

    let current: ProviderCliSnapshot;
    try { current = providerCliSnapshotForSelection(selections) }
    catch { return { ready: false, reason: 'invalid-settings' } }

    let jobs: readonly ProviderCliCacheJob[];
    try { jobs = await this.source.durableJobs() }
    catch { return { ready: false, reason: 'jobs-unavailable' } }
    if (!Array.isArray(jobs)) return { ready: false, reason: 'jobs-unavailable' };

    const pinned = new Set(providerCliPinnedPrefixes(current).map(row => row.prefix));
    for (const job of jobs) {
      if (!job || !Number.isSafeInteger(job.taskCount) || job.taskCount < 0 || !Array.isArray(job.tasks) || job.tasks.length !== job.taskCount) {
        return { ready: false, reason: 'incomplete-job-record' };
      }
      for (const task of job.tasks) {
        if (!task || task.providerCliSnapshot === undefined || task.providerCliSnapshot === null) {
          return { ready: false, reason: 'missing-task-snapshot' };
        }
        try {
          for (const row of providerCliPinnedPrefixes(task.providerCliSnapshot)) pinned.add(row.prefix);
        } catch { return { ready: false, reason: 'invalid-task-snapshot' } }
      }
    }
    let resumes: ProviderCliCacheConsumerInventory;
    try { resumes = await this.source.nonDelegatedResumeSnapshots() }
    catch { return { ready: false, reason: 'non-delegated-resume-owners-unavailable' } }
    if (!resumes || resumes.authoritative !== true || !Array.isArray(resumes.snapshots)) {
      return { ready: false, reason: 'non-delegated-resume-owners-unavailable' };
    }
    for (const snapshot of resumes.snapshots) {
      if (snapshot === undefined || snapshot === null) return { ready: false, reason: 'invalid-task-snapshot' };
      try {
        for (const row of providerCliPinnedPrefixes(snapshot)) pinned.add(row.prefix);
      } catch { return { ready: false, reason: 'invalid-task-snapshot' } }
    }
    let crashRecoverableRoots: ProviderCliCacheConsumerInventory;
    try { crashRecoverableRoots = await this.source.crashRecoverableRootContainers() }
    catch { return { ready: false, reason: 'crash-recoverable-root-containers-unavailable' } }
    if (!crashRecoverableRoots || crashRecoverableRoots.authoritative !== true || !Array.isArray(crashRecoverableRoots.snapshots)) {
      return { ready: false, reason: 'crash-recoverable-root-containers-unavailable' };
    }
    for (const snapshot of crashRecoverableRoots.snapshots) {
      if (snapshot === undefined || snapshot === null) return { ready: false, reason: 'invalid-task-snapshot' };
      try {
        for (const row of providerCliPinnedPrefixes(snapshot)) pinned.add(row.prefix);
      } catch { return { ready: false, reason: 'invalid-task-snapshot' } }
    }
    return { ready: true, pinnedPrefixes: [...pinned].sort() };
  }
}

export class ProviderCliCacheOwnershipUnavailableError extends Error {
  constructor(readonly reason: ProviderCliCacheBlockReason) {
    super(`Provider CLI cache ownership is unavailable (${ reason }); cleanup must fail closed.`);
    this.name = 'ProviderCliCacheOwnershipUnavailableError';
  }
}

/** Owns coordination for the exact versioned provider-CLI package store, not Docker or npm's global cache. */
export class ProviderCliCacheOwnership {
  constructor(private readonly lease: ProviderCliCacheLease, private readonly owners: ProviderCliCacheOwnerResolver) {}

  acquireShared(): Promise<() => void> { return this.lease.acquireShared() }
  withShared<T>(operation: () => Promise<T>): Promise<T> { return this.lease.withShared(operation) }

  withCleanupLease<T>(operation: (owners: Extract<ProviderCliCacheOwnerSnapshot, { ready: true }>) => Promise<T>): Promise<T> {
    return this.lease.withExclusive(async() => {
      const owners = await this.owners.resolve();
      if (!owners.ready) throw new ProviderCliCacheOwnershipUnavailableError(owners.reason);
      return await operation(owners);
    });
  }
}
