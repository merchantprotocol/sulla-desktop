// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { EventEmitter } from 'node:events';
import { describe, expect, it } from 'vitest';

import { State, type VMBackend } from '@pkg/backend/backend';
import type { StorageRetentionCleanupAuthority } from '@pkg/main/storageRetention/StorageRetentionContracts';
import { MemoryStorageRetentionStateRepository } from '@pkg/main/storageRetention/StorageRetentionPolicy';
import { StorageRetentionLifecycleRegistration } from '@pkg/main/storageRetention/StorageRetentionLifecycleRegistration';
import type { StorageRetentionTimers } from '@pkg/main/storageRetention/StorageRetentionService';

const NOW = new Date('2026-12-04T00:00:00.000Z');

describe('StorageRetentionLifecycleRegistration', () => {
  it('starts after database-manager, schedules hourly/pressure passes, and stops through the lifecycle', async() => {
    // risk: availability and shutdown — retention must start on the VM's real data disk and stop before DB teardown.
    const events = new EventEmitter();
    const repository = new MemoryStorageRetentionStateRepository();
    const intervalMs: number[] = [];
    const clearedIntervals: unknown[] = [];
    const timers:StorageRetentionTimers = {
      setInterval: (_callback, delayMs) => {
        intervalMs.push(delayMs);
        return { unref() {} } as unknown as ReturnType<typeof setInterval>;
      },
      clearInterval: handle => { clearedIntervals.push(handle); },
      setTimeout: () => ({ unref() {} } as unknown as ReturnType<typeof setTimeout>),
      clearTimeout: () => undefined,
    };
    const cleanup = {
      inventory: async() => { throw new Error('no adapter registered'); },
      plan: async() => { throw new Error('no adapter registered'); },
      execute: async() => { throw new Error('no adapter registered'); },
    } as unknown as StorageRetentionCleanupAuthority;
    const provider = new StorageRetentionLifecycleRegistration({
      events: events as any,
      cleanup,
      repository,
      adapters: [],
      now: () => new Date(NOW),
      randomId: () => 'startup-run',
      timers,
    });

    const capture: { registered?: { name: string; dependencies: string[]; start: () => Promise<void>; stop: () => Promise<void> } } = {};
    const lifecycle = {
      registerOnce: (name: string, dependencies: string[], start: () => Promise<void>, stop: () => Promise<void>) => {
        capture.registered = { name, dependencies, start, stop };
      },
    } as any;
    provider.register(lifecycle);

    const backend = {
      state: State.STARTED,
      executor: {
        execCommand: async() => 'Filesystem 1K-blocks Used Available Capacity Mounted on\noverlay 100000 50000 50000 50% /mnt/data',
      },
    } as unknown as VMBackend;
    events.emit('k8s-check-state', backend);

    expect(capture.registered?.name).toBe('storage-retention');
    expect(capture.registered?.dependencies).toEqual(['database-manager']);
    await capture.registered?.start();
    await capture.registered?.stop();

    const state = await repository.read();
    expect(intervalMs).toEqual([60 * 60 * 1000, 60 * 1000]);
    expect(clearedIntervals).toHaveLength(2);
    expect(state.lastRun?.trigger).toBe('startup');
    expect(state.lastRun?.disk).toMatchObject({ status: 'measured', usedPercent: 50 });
    provider.dispose();
  });
});
