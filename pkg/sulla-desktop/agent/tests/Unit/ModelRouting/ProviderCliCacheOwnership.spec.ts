// SPDX-License-Identifier: GPL-2.0-or-later

import { describe, expect, it } from 'vitest';

import {
  ProviderCliCacheLease, ProviderCliCacheOwnerResolver, ProviderCliCacheOwnership,
  type ProviderCliCacheJob,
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
  it('pins active selections and every persisted job state, including queued, parked, retryable, and recoverable tasks', async() => {
    const first = providerCliSnapshotForSelection({ 'claude-code': '2.2.0' });
    const second = providerCliSnapshotForSelection({ codex: '0.163.0' });
    const jobs: ProviderCliCacheJob[] = [
      { status: 'running', taskCount: 1, tasks: [{ status: 'queued', providerCliSnapshot: first }] },
      { status: 'parked', taskCount: 1, tasks: [{ status: 'parked', providerCliSnapshot: second }] },
      { status: 'failed', taskCount: 1, tasks: [{ status: 'recoverable', providerCliSnapshot: first }] },
      { status: 'completed', taskCount: 1, tasks: [{ status: 'retryable', providerCliSnapshot: second }] },
    ];
    const owners = new ProviderCliCacheOwnerResolver({
      selectedCliVersions: async() => ({ codex: '0.170.0' }),
      durableJobs: async() => jobs,
    });

    await expect(owners.resolve()).resolves.toEqual({
      ready: true,
      pinnedPrefixes: [
        '/mnt/data/sulla/provider-clis/claude-code/2.2.0',
        '/mnt/data/sulla/provider-clis/codex/0.163.0',
        '/mnt/data/sulla/provider-clis/codex/0.170.0',
      ],
    });
  });

  // risk: data loss — incomplete durable ownership evidence must prevent cleanup from running.
  it('refuses cleanup when durable job evidence is missing or malformed', async() => {
    const resolver = new ProviderCliCacheOwnerResolver({
      selectedCliVersions: async() => ({}),
      durableJobs: async() => [{ status: 'parked', taskCount: 1, tasks: [{ status: 'parked' }] }],
    });
    const ownership = new ProviderCliCacheOwnership(new ProviderCliCacheLease(), resolver);
    let cleanupRan = false;

    await expect(ownership.withCleanupLease(async() => { cleanupRan = true })).rejects.toMatchObject({
      name: 'ProviderCliCacheOwnershipUnavailableError', reason: 'missing-task-snapshot',
    });
    expect(cleanupRan).toBe(false);
  });

  // risk: data loss — unavailable settings or job storage must not be treated as an empty owner set.
  it('fails closed when either durable ownership source is unavailable', async() => {
    const availableJobs = async() => [];
    for (const [selectedCliVersions, durableJobs] of [
      [async() => { throw new Error('settings offline') }, availableJobs],
      [async() => ({}), async() => { throw new Error('jobs offline') }],
    ] as const) {
      const ownership = new ProviderCliCacheOwnership(new ProviderCliCacheLease(), new ProviderCliCacheOwnerResolver({ selectedCliVersions, durableJobs }));
      let cleanupRan = false;
      await expect(ownership.withCleanupLease(async() => { cleanupRan = true })).rejects.toMatchObject({
        name: 'ProviderCliCacheOwnershipUnavailableError',
      });
      expect(cleanupRan).toBe(false);
    }
  });
});
