// SPDX-License-Identifier: GPL-2.0-or-later

import { describe, expect, it } from 'vitest';

import {
  ProviderCliCacheLease, ProviderCliCacheOwnerResolver, ProviderCliCacheOwnership,
  type ProviderCliCacheJob, type ProviderCliCacheConsumerInventory,
} from '@pkg/agent/services/ProviderCliCacheOwnership';
import { providerCliSnapshotForSelection } from '@pkg/shared/providerCliSelection';

describe('provider CLI package-store ownership', () => {
  // risk: data loss — an exclusive cleanup lease must wait for active installers/readers and block later writers.
  it('lets installers share the lease and gives queued cleanup exclusive access before later writers', async() => {
    const lease = new ProviderCliCacheLease();
    const releaseFirstWriter = await lease.acquireShared();
    const releaseSecondWriter = await lease.acquireShared();
    const order: string[] = [];
    let cleanupEntered = false;
    const cleanup = lease.withExclusive(async() => { cleanupEntered = true; order.push('cleanup') });
    await Promise.resolve();
    expect(cleanupEntered).toBe(false);

    const laterWriter = lease.withShared(async() => { order.push('later-writer') });
    releaseFirstWriter();
    releaseSecondWriter();
    await Promise.all([cleanup, laterWriter]);
    expect(order).toEqual(['cleanup', 'later-writer']);
  });

  // risk: data loss — retained jobs can resume/recover later, so every persisted snapshot remains pinned.
  it('pins active selections, persisted jobs, root resumes, and crash-recoverable containers', async() => {
    const first = providerCliSnapshotForSelection({ 'claude-code': '2.2.0' });
    const second = providerCliSnapshotForSelection({ codex: '0.163.0' });
    const rootResume = providerCliSnapshotForSelection({ 'claude-code': '2.3.0' });
    const crashRecoverableRoot = providerCliSnapshotForSelection({ codex: '0.171.0' });
    const jobs: ProviderCliCacheJob[] = [
      { status: 'running', taskCount: 1, tasks: [{ status: 'queued', providerCliSnapshot: first }] },
      { status: 'parked', taskCount: 1, tasks: [{ status: 'parked', providerCliSnapshot: second }] },
      { status: 'failed', taskCount: 1, tasks: [{ status: 'recoverable', providerCliSnapshot: first }] },
      { status: 'completed', taskCount: 1, tasks: [{ status: 'retryable', providerCliSnapshot: second }] },
    ];
    const owners = new ProviderCliCacheOwnerResolver({
      selectedCliVersions: async() => ({ codex: '0.170.0' }),
      durableJobs: async() => jobs,
      nonDelegatedResumeSnapshots: async(): Promise<ProviderCliCacheConsumerInventory> => ({ authoritative: true, snapshots: [rootResume] }),
      crashRecoverableRootContainers: async(): Promise<ProviderCliCacheConsumerInventory> => ({ authoritative: true, snapshots: [crashRecoverableRoot] }),
    });

    await expect(owners.resolve()).resolves.toEqual({
      ready: true,
      pinnedPrefixes: [
        '/mnt/data/sulla/provider-clis/claude-code/2.2.0',
        '/mnt/data/sulla/provider-clis/claude-code/2.3.0',
        '/mnt/data/sulla/provider-clis/codex/0.163.0',
        '/mnt/data/sulla/provider-clis/codex/0.171.0',
        '/mnt/data/sulla/provider-clis/codex/0.170.0',
      ],
    });
  });

  // risk: data loss — incomplete durable ownership evidence must prevent cleanup from running.
  it('refuses cleanup when durable job evidence is missing or malformed', async() => {
    const resolver = new ProviderCliCacheOwnerResolver({
      selectedCliVersions: async() => ({}),
      durableJobs: async() => [{ status: 'parked', taskCount: 1, tasks: [{ status: 'parked' }] }],
      nonDelegatedResumeSnapshots: async() => ({ authoritative: true, snapshots: [] }),
      crashRecoverableRootContainers: async() => ({ authoritative: true, snapshots: [] }),
    });
    const ownership = new ProviderCliCacheOwnership(new ProviderCliCacheLease(), resolver);
    let cleanupRan = false;

    await expect(ownership.withCleanupLease(async() => { cleanupRan = true })).rejects.toMatchObject({
      name: 'ProviderCliCacheOwnershipUnavailableError', reason: 'missing-task-snapshot',
    });
    expect(cleanupRan).toBe(false);
  });

  // risk: data loss — unavailable settings or job storage must not be treated as an empty owner set.
  it('fails closed when any consumer inventory is unavailable', async() => {
    const availableJobs = async() => [];
    const validResumes = async(): Promise<ProviderCliCacheConsumerInventory> => ({ authoritative: true, snapshots: [] });
    const incompleteEvidence = [
      {
        selectedCliVersions: async() => { throw new Error('settings offline') },
        durableJobs: availableJobs,
        nonDelegatedResumeSnapshots: validResumes,
        crashRecoverableRootContainers: validResumes,
      },
      {
        selectedCliVersions: async() => ({}),
        durableJobs: async() => { throw new Error('jobs offline') },
        nonDelegatedResumeSnapshots: validResumes,
        crashRecoverableRootContainers: validResumes,
      },
      {
        selectedCliVersions: async() => ({}),
        durableJobs: availableJobs,
        nonDelegatedResumeSnapshots: async(): Promise<ProviderCliCacheConsumerInventory> => ({ authoritative: false }),
        crashRecoverableRootContainers: validResumes,
      },
      {
        selectedCliVersions: async() => ({}),
        durableJobs: availableJobs,
        nonDelegatedResumeSnapshots: validResumes,
        crashRecoverableRootContainers: async(): Promise<ProviderCliCacheConsumerInventory> => ({ authoritative: false }),
      },
    ];
    for (const source of incompleteEvidence) {
      const ownership = new ProviderCliCacheOwnership(new ProviderCliCacheLease(), new ProviderCliCacheOwnerResolver(source));
      let cleanupRan = false;
      await expect(ownership.withCleanupLease(async() => { cleanupRan = true })).rejects.toMatchObject({
        name: 'ProviderCliCacheOwnershipUnavailableError',
      });
      expect(cleanupRan).toBe(false);
    }
  });

  // risk: data loss — root-chat provider resumes are process-local today and must block cleanup, not be omitted.
  it('does not present delegated-job pins as complete while root-chat resume ownership is unknown', async() => {
    const ownership = new ProviderCliCacheOwnership(new ProviderCliCacheLease(), new ProviderCliCacheOwnerResolver({
      selectedCliVersions: async() => ({}),
      durableJobs: async() => [],
      nonDelegatedResumeSnapshots: async() => ({ authoritative: false }),
      crashRecoverableRootContainers: async() => ({ authoritative: true, snapshots: [] }),
    }));
    let cleanupRan = false;

    await expect(ownership.withCleanupLease(async() => { cleanupRan = true })).rejects.toMatchObject({
      name: 'ProviderCliCacheOwnershipUnavailableError', reason: 'non-delegated-resume-owners-unavailable',
    });
    expect(cleanupRan).toBe(false);
  });

  // risk: data loss — persisted delegated pins and live root resumes are not proof that crash-recoverable root containers were inventoried.
  it('does not authorize cleanup from delegated and resume pins when crash-recoverable root containers are unknown', async() => {
    const ownership = new ProviderCliCacheOwnership(new ProviderCliCacheLease(), new ProviderCliCacheOwnerResolver({
      selectedCliVersions: async() => ({ codex: '0.170.0' }),
      durableJobs: async() => [{ status: 'failed', taskCount: 1, tasks: [{ status: 'recoverable', providerCliSnapshot: providerCliSnapshotForSelection({ codex: '0.163.0' }) }] }],
      nonDelegatedResumeSnapshots: async() => ({ authoritative: true, snapshots: [providerCliSnapshotForSelection({ 'claude-code': '2.3.0' })] }),
      crashRecoverableRootContainers: async() => ({ authoritative: false }),
    }));
    let cleanupRan = false;

    await expect(ownership.withCleanupLease(async() => { cleanupRan = true })).rejects.toMatchObject({
      name: 'ProviderCliCacheOwnershipUnavailableError', reason: 'crash-recoverable-root-containers-unavailable',
    });
    expect(cleanupRan).toBe(false);
  });
});
