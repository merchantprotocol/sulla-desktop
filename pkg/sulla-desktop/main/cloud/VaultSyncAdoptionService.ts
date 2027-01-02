// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Praxeic Inc.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

type CloudPreferenceKey = 'enabled' | 'usage' | 'memory' | 'conversations' | 'files' | 'vault' | 'remoteAccess';
export type CloudPreferencePatch = Partial<Record<CloudPreferenceKey, unknown>>;

interface CloudPreferenceState {
  enabled: boolean;
  vault: boolean;
}

interface VaultSyncAdoptionStatus {
  lastSyncAt?: string;
  lastError?: string;
  skipped?: string;
}

export interface VaultSyncAdoptionPorts {
  getSetting(key: string, fallback: unknown): Promise<unknown>;
  setSetting(key: string, value: unknown, cast: 'boolean'): Promise<void>;
  getCloudPreferences(): Promise<CloudPreferenceState>;
  setCloudPreferences(patch: CloudPreferencePatch): Promise<unknown>;
  containerStatus(): Promise<{ configured: boolean }>;
  syncAllowed(): Promise<boolean>;
  flushPendingSullaCloudSession(): Promise<void>;
  startCloudServices(): Promise<void>;
  syncNow(): Promise<VaultSyncAdoptionStatus | undefined>;
  logger: { warn(message: string, error?: unknown): void; log(message: string): void };
}

/** Serializes human/first-run preference transitions and owns deferred vault adoption pulls. */
export class VaultSyncAdoptionService {
  private prefQueue: Promise<void> = Promise.resolve();
  private pendingTrustedCheck = false;
  private pendingAdoptionPull = false;
  private adoptionFlow: Promise<void> | null = null;
  private sessionReadyFlow: Promise<void> | null = null;

  constructor(private readonly ports: VaultSyncAdoptionPorts) {}

  recordExplicitUserPreferencePatchAndApply(patch: CloudPreferencePatch, apply: () => Promise<unknown>): Promise<void> {
    return this.runSerialized(async() => {
      if (typeof patch.vault === 'boolean') {
        await this.ports.setSetting('cloudSyncVaultUserOptedOut', !patch.vault, 'boolean');
      }
      if (typeof patch.enabled === 'boolean') {
        await this.ports.setSetting('cloudSyncEnabledUserOptedOut', !patch.enabled, 'boolean');
      }
      await apply();
    });
  }

  applyFirstRunPreferences(patch: Record<string, unknown>): Promise<void> {
    return this.runSerialized(async() => {
      const [autoEnabled, current, vaultOptedOut, enabledOptedOut] = await Promise.all([
        this.readBoolean('cloudSyncVaultAdoptionAutoEnabled'),
        this.ports.getCloudPreferences(),
        this.readBoolean('cloudSyncVaultUserOptedOut'),
        this.readBoolean('cloudSyncEnabledUserOptedOut'),
      ]);
      const filteredPatch: Record<string, unknown> = { ...patch };
      if ((autoEnabled || current.vault) && !vaultOptedOut && filteredPatch.vault === false) delete filteredPatch.vault;
      if ((autoEnabled || current.enabled) && !enabledOptedOut && filteredPatch.enabled === false) delete filteredPatch.enabled;
      await this.ports.setCloudPreferences(filteredPatch as CloudPreferencePatch);
    });
  }

  async onExistingCloudVaultAdopted(disposition: 'adopted' | 'trusted', context?: { vaultUnlocked?: boolean }): Promise<void> {
    if (disposition === 'trusted') {
      if (context?.vaultUnlocked !== true) {
        if (!this.pendingTrustedCheck) this.ports.logger.log('[VaultSyncAdoption] Trusted device adoption deferred until the local vault unlocks');
        this.pendingTrustedCheck = true;
        return;
      }
      if (!await this.isConfiguredAndTrusted()) return;
    }

    let mayAdopt: boolean;
    try {
      mayAdopt = await this.runSerialized(async() => {
        const [vaultOptedOut, enabledOptedOut] = await Promise.all([
          this.readBoolean('cloudSyncVaultUserOptedOut'),
          this.readBoolean('cloudSyncEnabledUserOptedOut'),
        ]);
        if (vaultOptedOut || enabledOptedOut) {
          this.pendingTrustedCheck = false;
          this.ports.logger.log('[VaultSyncAdoption] Existing Cloud vault adoption skipped because the owner opted out');
          return false;
        }
        return true;
      });
    } catch (error) {
      this.pendingTrustedCheck = true;
      this.ports.logger.warn('[VaultSyncAdoption] Preference transition failed; adoption will retry when the vault is ready:', error instanceof Error ? error.name : 'unknown error');
      return;
    }
    if (!mayAdopt) return;

    // Preference listeners can start VaultSyncV3 synchronously. Adopt the session before enabling those listeners.
    try {
      await this.ports.flushPendingSullaCloudSession();
    } catch (error) {
      this.ports.logger.warn('[VaultSyncAdoption] Pending Sulla Cloud session could not be flushed before enabling sync:', error);
    }

    let shouldAdopt: boolean;
    try {
      shouldAdopt = await this.runSerialized(async() => {
        const [vaultOptedOut, enabledOptedOut] = await Promise.all([
          this.readBoolean('cloudSyncVaultUserOptedOut'),
          this.readBoolean('cloudSyncEnabledUserOptedOut'),
        ]);
        if (vaultOptedOut || enabledOptedOut) {
          this.pendingTrustedCheck = false;
          this.ports.logger.log('[VaultSyncAdoption] Existing Cloud vault adoption cancelled because the owner opted out during session adoption');
          return false;
        }
        await this.ports.setSetting('cloudSyncVaultAdoptionAutoEnabled', true, 'boolean');
        await this.ports.setCloudPreferences({ enabled: true, vault: true });
        return true;
      });
    } catch (error) {
      this.pendingTrustedCheck = true;
      this.ports.logger.warn('[VaultSyncAdoption] Preference transition failed; adoption will retry when the vault is ready:', error instanceof Error ? error.name : 'unknown error');
      return;
    }
    if (!shouldAdopt) return;
    this.pendingTrustedCheck = false;
    await this.runAdoptionFlow(false);
  }

  onVaultUnlockedOrSessionReady(): Promise<void> {
    if (this.sessionReadyFlow) return this.sessionReadyFlow;
    const work = this.drainDeferredAdoption();
    this.sessionReadyFlow = work.finally(() => { this.sessionReadyFlow = null });
    return this.sessionReadyFlow;
  }

  private async drainDeferredAdoption(): Promise<void> {
    const hadPendingPull = this.pendingAdoptionPull;
    if (this.pendingTrustedCheck && await this.isConfiguredAndTrusted()) {
      this.pendingTrustedCheck = false;
      await this.onExistingCloudVaultAdopted('trusted', { vaultUnlocked: true });
    }
    if (!hadPendingPull || !this.pendingAdoptionPull) return;
    const shouldRetry = await this.runSerialized(async() => {
      const [vaultOptedOut, enabledOptedOut] = await Promise.all([
        this.readBoolean('cloudSyncVaultUserOptedOut'),
        this.readBoolean('cloudSyncEnabledUserOptedOut'),
      ]);
      return !vaultOptedOut && !enabledOptedOut;
    });
    if (!shouldRetry) {
      this.pendingAdoptionPull = false;
      return;
    }
    await this.retryPendingAdoptionPull();
  }

  private async isConfiguredAndTrusted(): Promise<boolean> {
    try {
      const status = await this.ports.containerStatus();
      return status.configured && await this.ports.syncAllowed();
    } catch (error) {
      this.ports.logger.warn('[VaultSyncAdoption] Could not verify configured vault adoption:', error);
      return false;
    }
  }

  private runAdoptionFlow(flushSession = true): Promise<void> {
    if (this.adoptionFlow) return this.adoptionFlow;
    const flow = this.flushStartAndPull(flushSession);
    this.adoptionFlow = flow.finally(() => { this.adoptionFlow = null });
    return this.adoptionFlow;
  }

  private async flushStartAndPull(flushSession = true): Promise<void> {
    if (flushSession) {
      try {
        await this.ports.flushPendingSullaCloudSession();
      } catch (error) {
        this.ports.logger.warn('[VaultSyncAdoption] Pending Sulla Cloud session could not be flushed before the first pull:', error);
      }
    }
    try {
      await this.ports.startCloudServices();
    } catch (error) {
      this.ports.logger.warn('[VaultSyncAdoption] Cloud services did not fully start before the first pull:', error);
    }
    await this.pullAndTrackCompletion();
  }

  private retryPendingAdoptionPull(): Promise<void> {
    if (this.adoptionFlow) return this.adoptionFlow;
    const flow = (async() => {
      try {
        await this.ports.flushPendingSullaCloudSession();
      } catch (error) {
        this.ports.logger.warn('[VaultSyncAdoption] Pending Sulla Cloud session retry failed before the pull:', error instanceof Error ? error.name : 'unknown error');
      }
      await this.pullAndTrackCompletion();
    })();
    this.adoptionFlow = flow.finally(() => { this.adoptionFlow = null });
    return this.adoptionFlow;
  }

  private async pullAndTrackCompletion(): Promise<void> {
    let shouldPull: boolean;
    try {
      shouldPull = await this.runSerialized(async() => {
        const [vaultOptedOut, enabledOptedOut] = await Promise.all([
          this.readBoolean('cloudSyncVaultUserOptedOut'),
          this.readBoolean('cloudSyncEnabledUserOptedOut'),
        ]);
        return !vaultOptedOut && !enabledOptedOut;
      });
    } catch (error) {
      this.pendingAdoptionPull = true;
      this.ports.logger.warn('[VaultSyncAdoption] Could not confirm Cloud sync preferences before pull:', error instanceof Error ? error.name : 'unknown error');
      return;
    }
    if (!shouldPull) {
      this.pendingAdoptionPull = false;
      return;
    }
    try {
      if (!await this.ports.syncAllowed()) {
        this.pendingAdoptionPull = true;
        return;
      }
      const result = await this.ports.syncNow();
      this.pendingAdoptionPull = !result || !result.lastSyncAt || Boolean(result.lastError) || Boolean(result.skipped);
    } catch (error) {
      this.pendingAdoptionPull = true;
      this.ports.logger.warn('[VaultSyncAdoption] Immediate Cloud vault pull failed; it will retry when ready:', error instanceof Error ? error.name : 'unknown error');
    }
  }

  private async readBoolean(key: string): Promise<boolean> {
    return (await this.ports.getSetting(key, false)) === true;
  }

  private runSerialized<T>(fn: () => Promise<T>): Promise<T> {
    const result = this.prefQueue.then(fn, fn);
    this.prefQueue = result.then(() => undefined, () => undefined);
    return result;
  }
}

/** Lazy adapter: importing this service never initializes Cloud, the vault, settings, or lifecycle modules. */
class LazyVaultSyncAdoptionPorts implements VaultSyncAdoptionPorts {
  readonly logger = console;

  async getSetting(key: string, fallback: unknown): Promise<unknown> {
    const { SullaSettingsModel } = await import('@pkg/agent/database/models/SullaSettingsModel');
    return SullaSettingsModel.get(key, fallback);
  }

  async setSetting(key: string, value: unknown, cast: 'boolean'): Promise<void> {
    const { SullaSettingsModel } = await import('@pkg/agent/database/models/SullaSettingsModel');
    await SullaSettingsModel.set(key, value, cast);
  }

  async getCloudPreferences(): Promise<CloudPreferenceState> {
    const { getCloudPreferences } = await import('./cloudSettings');
    return getCloudPreferences();
  }

  async setCloudPreferences(patch: CloudPreferencePatch): Promise<unknown> {
    const { setCloudPreferences } = await import('./cloudSettings');
    return setCloudPreferences(patch);
  }

  async containerStatus(): Promise<{ configured: boolean }> {
    const { VaultSyncContainer } = await import('./vaultSyncV3/containerClient');
    return VaultSyncContainer.status();
  }

  async syncAllowed(): Promise<boolean> {
    const [{ DevicesCloudApi }, { DeviceSyncGate }] = await Promise.all([
      import('../devicesCloudApi'),
      import('./device/DeviceSyncGate'),
    ]);
    const noOpService = { start: () => undefined, stop: () => undefined };
    const gate = new DeviceSyncGate({ channel: noOpService, vault: noOpService, files: noOpService }, async() => false);
    return gate.allowsSync(DevicesCloudApi.getState());
  }

  async flushPendingSullaCloudSession(): Promise<void> {
    const { pendingSullaCloudSessionFlusher } = await import('@pkg/main/firstRun/pendingCredentials');
    await pendingSullaCloudSessionFlusher.flushPendingSullaCloudSession();
  }

  async startCloudServices(): Promise<void> {
    const { startCloudServices } = await import('./cloudLifecycle');
    await startCloudServices();
  }

  async syncNow(): Promise<VaultSyncAdoptionStatus | undefined> {
    const { VaultSyncV3 } = await import('./vaultSyncV3');
    return VaultSyncV3.syncNow();
  }
}

export const vaultSyncAdoptionService = new VaultSyncAdoptionService(new LazyVaultSyncAdoptionPorts());
