// SPDX-License-Identifier: GPL-2.0-or-later
import { expect, it, vi } from 'vitest';

const edge = vi.hoisted(() => ({
  settings: new Map<string, unknown>(), preferences: { enabled: false, vault: false },
  pulls: 0, starts: 0, deferred: false, wakeups: [] as Promise<void>[],
}));
vi.mock('../../../database/models/SullaSettingsModel', () => ({ SullaSettingsModel: {
  get: async(key: string, fallback: unknown) => edge.settings.get(key) ?? fallback,
  set: async(key: string, value: unknown) => { edge.settings.set(key, value); },
} }));
vi.mock('../../../../main/cloud/cloudSettings', () => ({
  getCloudPreferences: async() => ({ ...edge.preferences }),
  setCloudPreferences: async(patch: object) => { Object.assign(edge.preferences, patch); },
}));
vi.mock('../../../../main/cloud/vaultSyncV3/containerClient', () => ({ VaultSyncContainer: { status: async() => ({ configured: true }) } }));
vi.mock('../../../../main/devicesCloudApi', () => ({ DevicesCloudApi: { getState: () => ({ registered: true }) } }));
vi.mock('../../../../main/cloud/device/DeviceSyncGate', () => ({ DeviceSyncGate: class { allowsSync = () => true; } }));
vi.mock('../../../../main/firstRun/pendingCredentials', () => ({ pendingSullaCloudSessionFlusher: { flushPendingSullaCloudSession: async() => undefined } }));
vi.mock('../../../../main/cloud/vaultSyncV3', () => ({ VaultSyncV3: {
  syncNow: async() => { edge.pulls++; return edge.deferred ? { skipped: 'locked' } : { lastSyncAt: '2027-01-02T00:00:00Z' }; },
} }));
vi.mock('../../../../main/cloud/cloudLifecycle', () => ({
  startCloudServices: async(options?: { notifyAdoption?: boolean }) => {
    edge.starts++;
    // Bound the old self-notification behavior so a regression cannot starve CI.
    if (options?.notifyAdoption !== false && edge.starts <= 3) {
      const { vaultSyncAdoptionService } = await import('../../../../main/cloud/VaultSyncAdoptionService');
      edge.wakeups.push(vaultSyncAdoptionService.onVaultUnlockedOrSessionReady());
    }
  },
}));
vi.mock('electron', () => ({ app: { getPath: () => '/tmp', getVersion: () => '0.0.0-test', isPackaged: false }, BrowserWindow: { getAllWindows: () => [] } }));

// Story: Jonathon's vault adoption starts and pulls once without self-reentrant retries while deferred.
// Asked: 2027-01-01 · Source: FEATURE-vault-sync-auto-enable-models.md AC5; Opus EPIC-MF-1
// Catches: the real lazy adapter allowing startup to notify its own adoption flow.
it.each([false, true])('avoids startup self-notification with deferred=%s', async(deferred) => {
  const { vaultSyncAdoptionService } = await import('../../../../main/cloud/VaultSyncAdoptionService');
  const { SullaSettingsModel } = await import('@pkg/agent/database/models/SullaSettingsModel');
  const get = vi.spyOn(SullaSettingsModel, 'get').mockImplementation(async(key, fallback) => edge.settings.get(key) ?? fallback);
  const set = vi.spyOn(SullaSettingsModel, 'set').mockImplementation(async(key, value) => { edge.settings.set(key, value); });
  const warns: unknown[][] = [];
  const warn = vi.spyOn(console, 'warn').mockImplementation((...args) => { warns.push(args); });
  try {
    vaultSyncAdoptionService.reset();
    edge.settings.clear();
    edge.preferences = { enabled: false, vault: false };
    edge.pulls = 0; edge.starts = 0; edge.wakeups = []; edge.deferred = deferred;
    await vaultSyncAdoptionService.onExistingCloudVaultAdopted('adopted');
    await Promise.all(edge.wakeups);
    expect(warns).toEqual([]);
    expect(edge.settings.get('cloudSyncVaultAdoptionAutoEnabled')).toBe(true);
    expect(edge.preferences).toEqual({ enabled: true, vault: true });
    expect({ starts: edge.starts, pulls: edge.pulls }).toEqual({ starts: 1, pulls: 1 });
    if (deferred) {
      edge.deferred = false;
      await vaultSyncAdoptionService.onVaultUnlockedOrSessionReady();
      expect({ starts: edge.starts, pulls: edge.pulls }).toEqual({ starts: 2, pulls: 2 });
    }
  } finally {
    get.mockRestore();
    set.mockRestore();
    warn.mockRestore();
  }
});
