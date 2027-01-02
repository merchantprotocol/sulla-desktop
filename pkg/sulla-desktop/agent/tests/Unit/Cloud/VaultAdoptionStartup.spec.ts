// SPDX-License-Identifier: GPL-2.0-or-later
import { expect, it, vi } from 'vitest';
import type { VaultSyncAdoptionPorts } from '../../../../main/cloud/VaultSyncAdoptionService';

const edge = vi.hoisted(() => ({
  starts: 0, options: [] as Array<{ notifyAdoption?: boolean } | undefined>,
  wakeups: [] as Promise<void>[], onSelfNotify: null as null | (() => Promise<void>),
}));
vi.mock('../../../../main/cloud/cloudLifecycle', () => ({
  startCloudServices: async(options?: { notifyAdoption?: boolean }) => {
    edge.starts++;
    edge.options.push(options);
    // Bound regressions so self-notification cannot starve CI.
    if (options?.notifyAdoption !== false && edge.starts <= 3 && edge.onSelfNotify) {
      edge.wakeups.push(edge.onSelfNotify());
    }
  },
}));

// Story: Jonathon's vault adoption starts and pulls once without self-reentrant retries while deferred.
// Asked: 2027-01-01 · Source: FEATURE-vault-sync-auto-enable-models.md AC5; Opus EPIC-MF-1
// Catches: the real lazy adapter allowing startup to notify its own adoption flow.
it.each([false, true])('avoids startup self-notification with deferred=%s', async(deferred) => {
  const { VaultSyncAdoptionService, vaultSyncAdoptionService } = await import('../../../../main/cloud/VaultSyncAdoptionService');
  const lazyPorts = (vaultSyncAdoptionService as unknown as { ports: VaultSyncAdoptionPorts }).ports;
  const settings = new Map<string, unknown>();
  const preferences = { enabled: false, vault: false };
  const warns: unknown[][] = [];
  let pulls = 0;
  let isDeferred = deferred;
  edge.starts = 0; edge.options = []; edge.wakeups = [];
  const service = new VaultSyncAdoptionService({
    getSetting: async(key, fallback) => settings.get(key) ?? fallback,
    setSetting: async(key, value) => { settings.set(key, value); },
    getCloudPreferences: async() => ({ ...preferences }),
    setCloudPreferences: async(patch) => { Object.assign(preferences, patch); },
    containerStatus: async() => ({ configured: true }),
    syncAllowed: async() => true,
    flushPendingSullaCloudSession: async() => undefined,
    startCloudServices: () => lazyPorts.startCloudServices(),
    syncNow: async() => { pulls++; return isDeferred ? { skipped: 'locked' } : { lastSyncAt: '2027-01-02T00:00:00Z' }; },
    logger: { warn: (...args) => { warns.push(args); }, log: () => undefined },
  });
  edge.onSelfNotify = () => service.onVaultUnlockedOrSessionReady();
  try {
    await service.onExistingCloudVaultAdopted('adopted');
    await Promise.all(edge.wakeups);
    expect(warns).toEqual([]);
    expect(settings.get('cloudSyncVaultAdoptionAutoEnabled')).toBe(true);
    expect(preferences).toEqual({ enabled: true, vault: true });
    expect(edge.options).toEqual([{ notifyAdoption: false }]);
    expect({ starts: edge.starts, pulls }).toEqual({ starts: 1, pulls: 1 });
    if (deferred) {
      isDeferred = false;
      await service.onVaultUnlockedOrSessionReady();
      await Promise.all(edge.wakeups);
      expect(edge.options).toEqual([{ notifyAdoption: false }, { notifyAdoption: false }]);
      expect({ starts: edge.starts, pulls }).toEqual({ starts: 2, pulls: 2 });
    }
  } finally {
    edge.onSelfNotify = null;
  }
});
