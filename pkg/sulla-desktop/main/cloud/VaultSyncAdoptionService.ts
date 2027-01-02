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
  private adoptionFlowRerunRequested = false;
  private sessionReadyFlow: Promise<void> | null = null;
  private sessionReadyRerunRequested = false;
  private stateGeneration = 0;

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
    const generation = this.stateGeneration;
    if (disposition === 'trusted') {
      if (context?.vaultUnlocked !== true) {
        if (!this.pendingTrustedCheck) this.ports.logger.log('[VaultSyncAdoption] Trusted device adoption deferred until the local vault unlocks');
        this.setPendingTrustedCheck(true, generation);
        return;
      }
      if (await this.trustedDisposition(generation) !== 'ready' || !this.isCurrentGeneration(generation)) return;
    }

    let mayAdopt: boolean;
    try {
      mayAdopt = await this.runSerialized(async() => {
        if (!this.isCurrentGeneration(generation)) return false;
        const [vaultOptedOut, enabledOptedOut] = await Promise.all([
          this.readBoolean('cloudSyncVaultUserOptedOut'),
          this.readBoolean('cloudSyncEnabledUserOptedOut'),
        ]);
        if (!this.isCurrentGeneration(generation)) return false;
        if (vaultOptedOut || enabledOptedOut) {
          this.setPendingTrustedCheck(false, generation);
          this.ports.logger.log('[VaultSyncAdoption] Existing Cloud vault adoption skipped because the owner opted out');
          return false;
        }
        return true;
      });
    } catch (error) {
      this.setPendingTrustedCheck(true, generation);
      this.ports.logger.warn('[VaultSyncAdoption] Preference transition failed; adoption will retry when the vault is ready:', error instanceof Error ? error.name : 'unknown error');
      return;
    }
    if (!mayAdopt || !this.isCurrentGeneration(generation)) return;

    // Preference listeners can start VaultSyncV3 synchronously. Adopt the session before enabling those listeners.
    try {
      await this.ports.flushPendingSullaCloudSession();
    } catch (error) {
      this.ports.logger.warn('[VaultSyncAdoption] Pending Sulla Cloud session could not be flushed before enabling sync:', error);
    }
    if (!this.isCurrentGeneration(generation)) return;

    let shouldAdopt: boolean;
    try {
      shouldAdopt = await this.runSerialized(async() => {
        if (!this.isCurrentGeneration(generation)) return false;
        const [vaultOptedOut, enabledOptedOut] = await Promise.all([
          this.readBoolean('cloudSyncVaultUserOptedOut'),
          this.readBoolean('cloudSyncEnabledUserOptedOut'),
        ]);
        if (!this.isCurrentGeneration(generation)) return false;
        if (vaultOptedOut || enabledOptedOut) {
          this.setPendingTrustedCheck(false, generation);
          this.ports.logger.log('[VaultSyncAdoption] Existing Cloud vault adoption cancelled because the owner opted out during session adoption');
          return false;
        }
        await this.ports.setSetting('cloudSyncVaultAdoptionAutoEnabled', true, 'boolean');
        if (!this.isCurrentGeneration(generation)) return false;
        await this.ports.setCloudPreferences({ enabled: true, vault: true });
        return true;
      });
    } catch (error) {
      this.setPendingTrustedCheck(true, generation);
      this.ports.logger.warn('[VaultSyncAdoption] Preference transition failed; adoption will retry when the vault is ready:', error instanceof Error ? error.name : 'unknown error');
      return;
    }
    if (!shouldAdopt || !this.isCurrentGeneration(generation)) return;
    this.setPendingTrustedCheck(false, generation);
    await this.runAdoptionFlow(false);
  }

  onVaultUnlockedOrSessionReady(): Promise<void> {
    if (this.sessionReadyFlow) {
      this.sessionReadyRerunRequested = true;
      return this.sessionReadyFlow;
    }
    const generation = this.stateGeneration;
    let settled = false;
    let flow!: Promise<void>;
    flow = (async() => {
      try {
        do {
          this.sessionReadyRerunRequested = false;
          try {
            await this.drainDeferredAdoption(generation);
          } catch (error) {
            if (!this.sessionReadyRerunRequested || !this.isCurrentGeneration(generation)) throw error;
            this.ports.logger.warn('[VaultSyncAdoption] Readiness follow-up failed; retrying after another readiness signal:', error);
          }
        } while (this.sessionReadyRerunRequested && this.isCurrentGeneration(generation));
      } finally {
        settled = true;
        if (this.sessionReadyFlow === flow) this.sessionReadyFlow = null;
      }
    })();
    if (!settled) this.sessionReadyFlow = flow;
    return flow;
  }

  private async drainDeferredAdoption(generation: number): Promise<void> {
    if (this.pendingTrustedCheck) {
      const disposition = await this.trustedDisposition(generation);
      if (!this.isCurrentGeneration(generation)) return;
      if (disposition === 'ready') await this.onExistingCloudVaultAdopted('trusted', { vaultUnlocked: true });
    }
    if (!this.isCurrentGeneration(generation)) return;
    const adoptionFlow = this.adoptionFlow;
    if (adoptionFlow) {
      await adoptionFlow;
      if (!this.isCurrentGeneration(generation)) return;
    }
    if (!this.pendingAdoptionPull) return;
    const shouldRetry = await this.runSerialized(async() => {
      if (!this.isCurrentGeneration(generation)) return false;
      const [vaultOptedOut, enabledOptedOut] = await Promise.all([
        this.readBoolean('cloudSyncVaultUserOptedOut'),
        this.readBoolean('cloudSyncEnabledUserOptedOut'),
      ]);
      if (!this.isCurrentGeneration(generation)) return false;
      return !vaultOptedOut && !enabledOptedOut;
    });
    if (!this.isCurrentGeneration(generation)) return;
    if (!shouldRetry) {
      this.setPendingAdoptionPull(false, generation);
      return;
    }
    await this.retryPendingAdoptionPull();
  }

  private async trustedDisposition(generation: number): Promise<'ready' | 'not_configured' | 'deferred'> {
    try {
      const status = await this.ports.containerStatus();
      if (!this.isCurrentGeneration(generation)) return 'deferred';
      if (!status.configured) {
        this.setPendingTrustedCheck(false, generation);
        return 'not_configured';
      }
      if (!await this.ports.syncAllowed()) {
        this.setPendingTrustedCheck(true, generation);
        return 'deferred';
      }
      this.setPendingTrustedCheck(false, generation);
      return 'ready';
    } catch (error) {
      this.setPendingTrustedCheck(true, generation);
      this.ports.logger.warn('[VaultSyncAdoption] Could not verify configured vault adoption:', error);
      return 'deferred';
    }
  }

  private runAdoptionFlow(flushSession = true): Promise<void> {
    const generation = this.stateGeneration;
    return this.trackAdoptionFlow(() => this.flushStartAndPull(flushSession, generation), generation);
  }

  private trackAdoptionFlow(operation: () => Promise<void>, generation: number): Promise<void> {
    if (this.adoptionFlow) {
      this.adoptionFlowRerunRequested = true;
      return this.adoptionFlow;
    }
    let settled = false;
    let flow!: Promise<void>;
    flow = (async() => {
      try {
        do {
          this.adoptionFlowRerunRequested = false;
          try {
            await operation();
          } catch (error) {
            if (!this.adoptionFlowRerunRequested || !this.isCurrentGeneration(generation)) throw error;
            this.ports.logger.warn('[VaultSyncAdoption] Adoption flow failed; retrying after another readiness signal:', error);
          }
        } while (this.adoptionFlowRerunRequested && this.isCurrentGeneration(generation));
      } finally {
        settled = true;
        if (this.adoptionFlow === flow) this.adoptionFlow = null;
      }
    })();
    if (!settled) this.adoptionFlow = flow;
    return flow;
  }

  private async flushStartAndPull(flushSession = true, generation = this.stateGeneration): Promise<void> {
    if (flushSession) {
      try {
        await this.ports.flushPendingSullaCloudSession();
      } catch (error) {
        this.ports.logger.warn('[VaultSyncAdoption] Pending Sulla Cloud session could not be flushed before the first pull:', error);
      }
    }
    if (!this.isCurrentGeneration(generation)) return;
    try {
      await this.ports.startCloudServices();
    } catch (error) {
      this.ports.logger.warn('[VaultSyncAdoption] Cloud services did not fully start before the first pull:', error);
    }
    if (!this.isCurrentGeneration(generation)) return;
    await this.pullAndTrackCompletion(generation);
  }

  private retryPendingAdoptionPull(): Promise<void> {
    const generation = this.stateGeneration;
    return this.trackAdoptionFlow(async() => {
      try {
        await this.ports.flushPendingSullaCloudSession();
      } catch (error) {
        this.ports.logger.warn('[VaultSyncAdoption] Pending Sulla Cloud session retry failed before the pull:', error instanceof Error ? error.name : 'unknown error');
      }
      if (!this.isCurrentGeneration(generation)) return;
      try {
        await this.ports.startCloudServices();
      } catch (error) {
        this.ports.logger.warn('[VaultSyncAdoption] Cloud services did not fully start before the retry pull:', error);
      }
      if (!this.isCurrentGeneration(generation)) return;
      await this.pullAndTrackCompletion(generation);
    }, generation);
  }

  private async pullAndTrackCompletion(generation: number): Promise<void> {
    let shouldPull: boolean;
    try {
      shouldPull = await this.runSerialized(async() => {
        if (!this.isCurrentGeneration(generation)) return false;
        const [vaultOptedOut, enabledOptedOut] = await Promise.all([
          this.readBoolean('cloudSyncVaultUserOptedOut'),
          this.readBoolean('cloudSyncEnabledUserOptedOut'),
        ]);
        if (!this.isCurrentGeneration(generation)) return false;
        return !vaultOptedOut && !enabledOptedOut;
      });
    } catch (error) {
      this.setPendingAdoptionPull(true, generation);
      this.ports.logger.warn('[VaultSyncAdoption] Could not confirm Cloud sync preferences before pull:', error instanceof Error ? error.name : 'unknown error');
      return;
    }
    if (!this.isCurrentGeneration(generation)) return;
    if (!shouldPull) {
      this.setPendingAdoptionPull(false, generation);
      return;
    }
    try {
      if (!await this.ports.syncAllowed()) {
        this.setPendingAdoptionPull(true, generation);
        return;
      }
      if (!this.isCurrentGeneration(generation)) return;
      const result = await this.ports.syncNow();
      this.setPendingAdoptionPull(!result || !result.lastSyncAt || Boolean(result.lastError) || Boolean(result.skipped), generation);
    } catch (error) {
      this.setPendingAdoptionPull(true, generation);
      this.ports.logger.warn('[VaultSyncAdoption] Immediate Cloud vault pull failed; it will retry when ready:', error instanceof Error ? error.name : 'unknown error');
    }
  }

  reset(): void {
    this.stateGeneration++;
    this.pendingTrustedCheck = false;
    this.pendingAdoptionPull = false;
    this.adoptionFlowRerunRequested = false;
    this.sessionReadyRerunRequested = false;
    this.adoptionFlow = null;
    this.sessionReadyFlow = null;
  }

  private isCurrentGeneration(generation: number): boolean {
    return generation === this.stateGeneration;
  }

  private setPendingTrustedCheck(pending: boolean, generation: number): void {
    if (this.isCurrentGeneration(generation)) this.pendingTrustedCheck = pending;
  }

  private setPendingAdoptionPull(pending: boolean, generation: number): void {
    if (this.isCurrentGeneration(generation)) this.pendingAdoptionPull = pending;
  }

  private async readBoolean(key: string): Promise<boolean> {
    const value = await this.ports.getSetting(key, false);
    return value === true || (typeof value === 'string' && value.trim().toLowerCase() === 'true');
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
    await startCloudServices({ notifyAdoption: false });
  }

  async syncNow(): Promise<VaultSyncAdoptionStatus | undefined> {
    const { VaultSyncV3 } = await import('./vaultSyncV3');
    return VaultSyncV3.syncNow();
  }
}

export const vaultSyncAdoptionService = new VaultSyncAdoptionService(new LazyVaultSyncAdoptionPorts());
