// SPDX-License-Identifier: GPL-2.0-or-later
import { describe, expect, it, vi } from 'vitest';
import { VaultSyncAdoptionService, type VaultSyncAdoptionPorts } from '../../../../main/cloud/VaultSyncAdoptionService';
import { DesktopVaultPullRefreshCoordinator, type DesktopVaultPullRefreshLifecycleListeners } from '../../../../main/cloud/vaultSyncV3/DesktopVaultPullRefreshCoordinator';

function adoptionHarness() {
  const settings = new Map<string, unknown>();
  const preferences = { enabled: false, vault: false };
  const effects: string[] = [];
  let sessionAdopted = false;
  let synced = false;
  const ports: VaultSyncAdoptionPorts = {
    getSetting: async(key, fallback) => settings.get(key) ?? fallback,
    setSetting: async(key, value) => { settings.set(key, value); },
    getCloudPreferences: async() => ({ ...preferences }),
    setCloudPreferences: async patch => {
      if (patch.enabled || patch.vault) expect(sessionAdopted).toBe(true);
      Object.assign(preferences, patch);
      effects.push('preferences');
    },
    containerStatus: async() => ({ configured: true }),
    syncAllowed: async() => true,
    flushPendingSullaCloudSession: async() => { sessionAdopted = true; effects.push('session'); },
    startCloudServices: async() => { effects.push('start'); },
    syncNow: async() => { synced = true; effects.push('pull'); return { lastSyncAt: '2027-01-02T00:00:00Z' }; },
    logger: { warn: vi.fn(), log: vi.fn() },
  };
  return { ports, settings, preferences, effects, get synced() { return synced; }, service: new VaultSyncAdoptionService(ports) };
}

describe('existing Cloud vault adoption', () => {
  // Story: Jonathon can use models from his existing Cloud vault automatically on a new device.
  // Asked: 2027-01-01 · Source: FEATURE-vault-sync-auto-enable-models.md AC5
  // Catches: early pulls before session adoption, or first-run defaults disabling adopted sync.
  it('adopts the session before enabling preferences and preserves adoption through first-run defaults', async() => {
    const h = adoptionHarness();
    await h.service.onExistingCloudVaultAdopted('adopted');
    await h.service.applyFirstRunPreferences({ enabled: false, vault: false, files: false });
    expect(h.preferences).toMatchObject({ enabled: true, vault: true });
    expect(h.effects.indexOf('session')).toBeLessThan(h.effects.indexOf('preferences'));
    expect(h.synced).toBe(true);
  });

  // Story: Jonathon's explicit Settings opt-out survives new-device adoption and restarts.
  // Asked: 2027-01-01 · Source: FEATURE-vault-sync-auto-enable-models.md AC5
  // Catches: adoption overriding either persisted opt-out.
  it.each(['vault', 'enabled'] as const)('respects the persisted %s opt-out across service instances', async(key) => {
    const h = adoptionHarness();
    await h.service.recordExplicitUserPreferencePatchAndApply({ [key]: false }, async() => undefined);
    await new VaultSyncAdoptionService(h.ports).onExistingCloudVaultAdopted('adopted');
    expect(h.preferences).toEqual({ enabled: false, vault: false });
    expect(h.synced).toBe(false);
  });

  // Story: Jonathon's explicit toggle-off during adoption is not lost to an in-flight session flush.
  // Asked: 2027-01-01 · Source: FEATURE-vault-sync-auto-enable-models.md AC5
  // Catches: a stale opt-out check enabling sync after the owner disables it.
  it('rechecks opt-out after session adoption', async() => {
    const h = adoptionHarness();
    h.ports.flushPendingSullaCloudSession = async() => {
      await h.service.recordExplicitUserPreferencePatchAndApply({ vault: false }, async() => undefined);
    };
    await h.service.onExistingCloudVaultAdopted('adopted');
    expect(h.preferences.vault).toBe(false);
    expect(h.synced).toBe(false);
  });

  // Story: Jonathon's new device retries adoption when the first pull cannot run.
  // Asked: 2027-01-01 · Source: FEATURE-vault-sync-auto-enable-models.md AC5
  // Catches: a failed/skipped immediate pull permanently stranding synced credentials.
  it.each(['throw', 'skip'])('retries a %s pull when the session becomes ready', async(mode) => {
    const h = adoptionHarness();
    const successfulPull = h.ports.syncNow;
    h.ports.syncNow = async() => {
      if (mode === 'throw') throw new Error('synthetic unavailable');
      return { skipped: 'locked' };
    };
    await h.service.onExistingCloudVaultAdopted('adopted');
    expect(h.synced).toBe(false);
    h.ports.syncNow = successfulPull;
    await h.service.onVaultUnlockedOrSessionReady();
    expect(h.synced).toBe(true);
  });

  // Story: Jonathon only auto-adopts trusted devices with an unlocked, configured, sync-allowed vault.
  // Asked: 2027-01-01 · Source: FEATURE-vault-sync-auto-enable-models.md AC5
  // Catches: starting a pull before the trusted device's local vault is usable.
  it.each(['locked', 'unconfigured', 'disallowed'])('does not enable trusted adoption while %s', async(state) => {
    const h = adoptionHarness();
    h.ports.containerStatus = async() => ({ configured: state !== 'unconfigured' });
    h.ports.syncAllowed = async() => state !== 'disallowed';
    await h.service.onExistingCloudVaultAdopted('trusted', { vaultUnlocked: state !== 'locked' });
    expect(h.preferences).toEqual({ enabled: false, vault: false });
    expect(h.synced).toBe(false);
  });
});

describe('post-pull refresh', () => {
  // Story: Jonathon can use pulled model accounts without restarting or initializing settings early.
  // Asked: 2027-01-01 · Source: FEATURE-vault-sync-auto-enable-models.md AC4
  // Catches: lost refresh when model readiness races lifecycle listener installation.
  it('rechecks readiness after listener installation and reconciles without priority override', async() => {
    let initialized = false;
    let cacheFresh = false;
    let connectionFresh = false;
    let selectedSyncedProvider = false;
    let aiStatusFresh = false;
    let listeners: DesktopVaultPullRefreshLifecycleListeners | undefined;
    let complete!: () => void;
    const refreshed = new Promise<void>(resolve => { complete = resolve; });
    const modelProvider = {
      isInitialized: () => initialized,
      notifyProviderConnectionChanged: async() => { connectionFresh = true; },
      reconcilePrimaryProvider: async(preferPriority?: boolean) => {
        expect(preferPriority).toBe(false);
        expect(initialized).toBe(true);
        selectedSyncedProvider = true;
        complete();
      },
      initialize: () => { throw new Error('must not initialize before settings ready'); },
    };
    const coordinator = new DesktopVaultPullRefreshCoordinator({
      getIntegrationService: () => ({ invalidateCachesAfterVaultPull: async() => { cacheFresh = true; } }),
      invalidateAiConnectionStatus: () => { aiStatusFresh = true; },
      getModelProviderService: () => modelProvider,
      subscribeLifecycleEvents: installed => { listeners = installed; initialized = true; },
      logger: { warn: vi.fn() },
    });
    await coordinator.onRecordsApplied(1);
    await refreshed;
    expect(listeners).toBeDefined();
    expect({ cacheFresh, connectionFresh, selectedSyncedProvider, aiStatusFresh }).toEqual({ cacheFresh: true, connectionFresh: true, selectedSyncedProvider: true, aiStatusFresh: true });
  });
});
