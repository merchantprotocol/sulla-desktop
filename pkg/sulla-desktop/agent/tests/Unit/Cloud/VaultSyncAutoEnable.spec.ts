// SPDX-License-Identifier: GPL-2.0-or-later
import { describe, expect, it, vi } from 'vitest';
import { CloudLifecycleStartCoordinator } from '../../../../main/cloud/CloudLifecycleStartCoordinator';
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

// Story: Jonathon can auto-enable adopted sync without duplicating Cloud service startup.
// Asked: 2027-01-01 · Source: FEATURE-vault-sync-auto-enable-models.md AC5
// Catches: concurrent preference changes booting services twice or losing the latest preference refresh.
it('coalesces startup while refreshing the latest preferences after an in-flight start', async() => {
  const coordinator = new CloudLifecycleStartCoordinator();
  let release!: () => void;
  const blocked = new Promise<void>(resolve => { release = resolve; });
  let initialStarts = 0;
  let preferences = 'old';
  let appliedPreferences = '';
  const operation = async(alreadyStarted: boolean) => {
    if (!alreadyStarted) { initialStarts++; await blocked; }
    appliedPreferences = preferences;
  };
  const first = coordinator.start(operation);
  await Promise.resolve();
  preferences = 'new';
  const second = coordinator.start(operation);
  release();
  await Promise.all([first, second]);
  expect(initialStarts).toBe(1);
  expect(appliedPreferences).toBe('new');
});

// Story: Jonathon's persisted opt-out is respected after bootstrap reads boolean settings as strings.
// Asked: 2027-01-01 · Source: FEATURE-vault-sync-auto-enable-models.md AC5; Opus MF-1
// Catches: serialized 'true' flags being treated as false and re-enabling disabled sync.
it.each(['cloudSyncVaultUserOptedOut', 'cloudSyncEnabledUserOptedOut'])('honors string-encoded %s', async(key) => {
  const h = adoptionHarness();
  h.settings.set(key, '  TrUe  ');
  await h.service.onExistingCloudVaultAdopted('adopted');
  expect(h.preferences).toEqual({ enabled: false, vault: false });
  expect(h.synced).toBe(false);
});

// Story: Jonathon's Cloud startup restarts after a stop even if the prior start is still in flight.
// Asked: 2027-01-01 · Source: FEATURE-vault-sync-auto-enable-models.md AC5; Opus MF-2
// Catches: reset dropping the new start behind the obsolete in-flight promise.
it('runs the new startup request after reset during an older start', async() => {
  const coordinator = new CloudLifecycleStartCoordinator();
  let release!: () => void;
  const blocked = new Promise<void>(resolve => { release = resolve; });
  let newServicesRunning = false;
  const old = coordinator.start(async() => { await blocked; });
  await Promise.resolve();
  coordinator.reset();
  const restarted = coordinator.start(async(alreadyStarted) => {
    expect(alreadyStarted).toBe(false);
    newServicesRunning = true;
  });
  release();
  await Promise.all([old, restarted]);
  expect(newServicesRunning).toBe(true);
});

// Story: Jonathon's deferred adoption restarts Cloud services before retrying a skipped pull.
// Asked: 2027-01-01 · Source: FEATURE-vault-sync-auto-enable-models.md AC5; Opus MF-3
// Catches: retry pulling once without starting ongoing synchronization after services have stopped.
it('starts Cloud services on a deferred adoption retry', async() => {
  const h = adoptionHarness();
  let servicesRunning = false;
  let allowed = false;
  const successfulPull = h.ports.syncNow;
  h.ports.startCloudServices = async() => { servicesRunning = true; };
  h.ports.syncAllowed = async() => allowed;
  h.ports.syncNow = async() => {
    expect(servicesRunning).toBe(true);
    return successfulPull();
  };
  await h.service.onExistingCloudVaultAdopted('adopted');
  servicesRunning = false;
  allowed = true;
  await h.service.onVaultUnlockedOrSessionReady();
  expect(h.synced).toBe(true);
});

// Story: Jonathon's trusted adoption retries an inconclusive local readiness probe rather than abandoning sync.
// Asked: 2027-01-01 · Source: FEATURE-vault-sync-auto-enable-models.md AC5; Opus SF-1
// Catches: a temporary readiness exception permanently discarding a trusted adoption request.
it('retains trusted adoption after an unknown readiness result', async() => {
  const h = adoptionHarness();
  h.ports.syncAllowed = async() => { throw new Error('synthetic readiness unavailable'); };
  await h.service.onExistingCloudVaultAdopted('trusted', { vaultUnlocked: true });
  h.ports.syncAllowed = async() => true;
  await h.service.onVaultUnlockedOrSessionReady();
  expect(h.preferences).toEqual({ enabled: true, vault: true });
  expect(h.synced).toBe(true);
});

// Story: Jonathon's stopped session cannot re-enable sync after sign-out.
// Asked: 2027-01-01 · Source: FEATURE-vault-sync-auto-enable-models.md AC5; Opus SF-1
// Catches: a delayed session flush or deferred readiness event reviving obsolete adoption.
it('discards adoption work across reset while the session flush is pending', async() => {
  const h = adoptionHarness();
  let release!: () => void;
  let entered!: () => void;
  const started = new Promise<void>(resolve => { entered = resolve; });
  h.ports.flushPendingSullaCloudSession = async() => {
    entered();
    await new Promise<void>(resolve => { release = resolve; });
  };
  const adopting = h.service.onExistingCloudVaultAdopted('adopted');
  await started;
  h.service.reset();
  release();
  await adopting;
  await h.service.onVaultUnlockedOrSessionReady();
  expect(h.preferences).toEqual({ enabled: false, vault: false });
  expect(h.effects).toEqual([]);
});

// Story: Jonathon's newest signed-in session owns Cloud startup after repeated resets.
// Asked: 2027-01-01 · Source: FEATURE-vault-sync-auto-enable-models.md AC5; Opus MF-2
// Catches: obsolete queued startup running or overlapping the previous session's side effects.
it('serializes reset generations and drops the superseded middle startup', async() => {
  const coordinator = new CloudLifecycleStartCoordinator();
  const effects: string[] = [];
  let release!: () => void;
  const first = coordinator.start(async() => {
    effects.push('old-start');
    await new Promise<void>(resolve => { release = resolve; });
    effects.push('old-end');
  });
  coordinator.reset();
  const middle = coordinator.start(async() => { effects.push('obsolete'); });
  coordinator.reset();
  const latest = coordinator.start(async(alreadyStarted) => {
    expect(alreadyStarted).toBe(false);
    effects.push('latest');
  });
  expect(effects).toEqual(['old-start']);
  release();
  await Promise.all([first, middle, latest]);
  expect(effects).toEqual(['old-start', 'old-end', 'latest']);
  await coordinator.start(async(alreadyStarted) => { expect(alreadyStarted).toBe(true); effects.push('refresh'); });
  expect(effects.at(-1)).toBe('refresh');
});

// Story: Jonathon's failed post-pull model refresh recovers on readiness without a busy retry loop.
// Asked: 2027-01-01 · Source: FEATURE-vault-sync-auto-enable-models.md AC4; Opus SF-3
// Catches: immediate endless retries, missing failure subscriptions, or overlapping model reconciliation.
it('defers failed initialized reconciliation until readiness and serializes a concurrent pull', async() => {
  let listeners!: DesktopVaultPullRefreshLifecycleListeners;
  let fail = true;
  let attempts = 0;
  let selected = false;
  let active = 0;
  let maximumActive = 0;
  let release!: () => void;
  let entered!: () => void;
  const blocked = new Promise<void>(resolve => { release = resolve; });
  const started = new Promise<void>(resolve => { entered = resolve; });
  const coordinator = new DesktopVaultPullRefreshCoordinator({
    getIntegrationService: () => ({ invalidateCachesAfterVaultPull: async() => undefined }),
    invalidateAiConnectionStatus: () => undefined,
    getModelProviderService: () => ({
      isInitialized: () => true,
      notifyProviderConnectionChanged: async() => undefined,
      reconcilePrimaryProvider: async() => {
        attempts++;
        if (fail) throw new Error('synthetic transient failure');
        active++;
        maximumActive = Math.max(maximumActive, active);
        entered();
        await blocked;
        selected = true;
        active--;
      },
    }),
    subscribeLifecycleEvents: installed => { listeners = installed; },
    logger: { warn: vi.fn() },
  });
  await coordinator.onRecordsApplied(1);
  expect(attempts).toBe(1);
  expect(selected).toBe(false);
  expect(listeners).toBeDefined();
  fail = false;
  listeners.onServiceReady('model-provider');
  await started;
  const concurrentPull = coordinator.onRecordsApplied(2);
  listeners.onVaultState(true);
  release();
  await concurrentPull;
  expect(selected).toBe(true);
  expect(maximumActive).toBe(1);
  // A new event after completion must not be dropped in a stale in-flight microtask gap.
  selected = false;
  await coordinator.onRecordsApplied(1);
  expect(selected).toBe(true);
});

// Story: Jonathon's readiness signal during a pending pull is retained so credentials appear without another unlock.
// Asked: 2027-01-01 · Source: FEATURE-vault-sync-auto-enable-models.md AC5; Opus MF-3
// Catches: a readiness wakeup lost behind the in-flight adoption pull.
it('retains a readiness event arriving during an adoption pull', async() => {
  const h = adoptionHarness();
  let release!: () => void;
  let entered!: () => void;
  const started = new Promise<void>(resolve => { entered = resolve; });
  const successfulPull = h.ports.syncNow;
  let first = true;
  h.ports.syncNow = async() => {
    if (first) {
      first = false;
      entered();
      await new Promise<void>(resolve => { release = resolve; });
      return { skipped: 'session-not-ready' };
    }
    return successfulPull();
  };
  const adopting = h.service.onExistingCloudVaultAdopted('adopted');
  await started;
  const readiness = h.service.onVaultUnlockedOrSessionReady();
  const duplicateReadiness = h.service.onVaultUnlockedOrSessionReady();
  release();
  await Promise.all([adopting, readiness, duplicateReadiness]);
  expect(h.synced).toBe(true);
});

// Story: Jonathon can retry Cloud startup after a synchronous startup failure.
// Asked: 2027-01-01 · Source: FEATURE-vault-sync-auto-enable-models.md AC5; Opus EPIC-SF-1
// Catches: a synchronously thrown operation permanently poisoning the in-flight startup slot.
it('recovers from a synchronous startup throw with no previous run', async() => {
  const coordinator = new CloudLifecycleStartCoordinator();
  await expect(coordinator.start(() => { throw new Error('synthetic synchronous startup failure'); })).rejects.toThrow('synthetic synchronous startup failure');
  let running = false;
  await coordinator.start(async(alreadyStarted) => {
    expect(alreadyStarted).toBe(false);
    running = true;
  });
  expect(running).toBe(true);
});
