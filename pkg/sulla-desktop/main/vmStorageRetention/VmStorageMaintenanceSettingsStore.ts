// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import {
  VM_STORAGE_MAINTENANCE_SETTING_KEYS,
  VM_STORAGE_MAINTENANCE_DEFAULTS,
  VmStorageMaintenanceSettings,
  type VmStorageMaintenanceSettingField,
} from './VmStorageMaintenanceSettings';

/** The narrow part of SullaSettingsModel this store needs; tests inject a map. */
export interface VmStorageSettingsBackend {
  get(property: string, defaultValue: unknown): Promise<unknown>;
  set(property: string, value: unknown, cast: 'boolean' | 'number'): Promise<void>;
}

export type VmStorageSettingsChangeListener = (settings: VmStorageMaintenanceSettings) => void;

export class VmStorageMaintenanceMasterReadError extends Error {
  constructor() {
    super('Unable to read the storage maintenance master setting.');
    this.name = 'VmStorageMaintenanceMasterReadError';
  }
}

/** Any other storage setting that cannot be read: no pass may run on guessed values. */
export class VmStorageMaintenanceSettingReadError extends Error {
  constructor(readonly setting: string) {
    super(`Unable to read the storage maintenance setting ${ setting }.`);
    this.name = 'VmStorageMaintenanceSettingReadError';
  }
}

export interface VmStorageMaintenanceSettingsStoreOptions {
  /**
   * Run the one-time 24 h retention migration on read/update (default true). Read-only
   * consumers whose backend cannot write pass false, so a read never attempts a write.
   */
  migrate?: boolean;
}

/** Reads, validates, writes and announces storage maintenance settings. */
export class VmStorageMaintenanceSettingsStore {
  /**
   * New marker so installs that already ran the earlier 1 h migration
   * (storage.dockerPrune.agentContainerRetentionMigratedTo1h) also move to 24 h.
   */
  private static readonly AGENT_CONTAINER_RETENTION_MIGRATION_MARKER = 'storage.dockerPrune.agentContainerRetentionMigratedTo24h';
  /** Retention values only ever written as defaults (1 h by the earlier migration, 2 h by the epic's first default). */
  private static readonly SUPERSEDED_RETENTION_DEFAULT_HOURS: ReadonlySet<number> = new Set([1, 2]);

  private readonly listeners = new Set<VmStorageSettingsChangeListener>();
  private updateSerial: Promise<unknown> = Promise.resolve();

  private readonly migrate: boolean;

  constructor(private readonly backend: VmStorageSettingsBackend, options: VmStorageMaintenanceSettingsStoreOptions = {}) {
    this.migrate = options.migrate ?? true;
  }

  read(): Promise<VmStorageMaintenanceSettings> {
    return this.serialize(async() => {
      await this.migrateAgentContainerRetentionDefault();
      return this.readSettings();
    });
  }

  /** Validates the whole patch before writing any key, then notifies listeners. Serialized. */
  update(input: unknown): Promise<VmStorageMaintenanceSettings> {
    return this.serialize(async() => {
      const current = await this.readSettings();
      const patch = VmStorageMaintenanceSettings.validatePatch(input, current.values);
      await this.migrateAgentContainerRetentionDefault();
      for (const [field, value] of Object.entries(patch) as [VmStorageMaintenanceSettingField, boolean | number][]) {
        await this.backend.set(VM_STORAGE_MAINTENANCE_SETTING_KEYS[field], value, typeof value === 'boolean' ? 'boolean' : 'number');
      }
      const settings = await this.readSettings();
      this.notify(settings);
      return settings;
    });
  }

  onChange(listener: VmStorageSettingsChangeListener): () => void {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener) };
  }

  private serialize<T>(operation: () => Promise<T>): Promise<T> {
    const queuedOperation = this.updateSerial.then(operation);
    this.updateSerial = queuedOperation.catch(() => undefined);
    return queuedOperation;
  }

  private async readSettings(): Promise<VmStorageMaintenanceSettings> {
    const stored: Partial<Record<VmStorageMaintenanceSettingField, unknown>> = {};
    for (const field of VmStorageMaintenanceSettings.fields()) {
      try {
        stored[field] = await this.backend.get(VM_STORAGE_MAINTENANCE_SETTING_KEYS[field], VM_STORAGE_MAINTENANCE_DEFAULTS[field]);
      } catch {
        // Fail closed: a read error never falls back to defaults, which could re-enable
        // a task the user turned off. Stored values that are merely invalid still use defaults.
        if (field === 'maintenanceEnabled') throw new VmStorageMaintenanceMasterReadError();
        throw new VmStorageMaintenanceSettingReadError(VM_STORAGE_MAINTENANCE_SETTING_KEYS[field]);
      }
    }
    return VmStorageMaintenanceSettings.fromStored(stored);
  }

  private async migrateAgentContainerRetentionDefault(): Promise<void> {
    if (!this.migrate) return;
    try {
      const marker = await this.backend.get(VmStorageMaintenanceSettingsStore.AGENT_CONTAINER_RETENTION_MIGRATION_MARKER, false);
      if (marker === true || marker === 'true' || marker === 1 || marker === '1') return;

      const retentionKey = VM_STORAGE_MAINTENANCE_SETTING_KEYS.agentContainerRetentionHours;
      const stored = await this.backend.get(retentionKey, VM_STORAGE_MAINTENANCE_DEFAULTS.agentContainerRetentionHours);
      const hours = typeof stored === 'number' ? stored : typeof stored === 'string' && stored.trim() !== '' ? Number(stored) : Number.NaN;
      if (VmStorageMaintenanceSettingsStore.SUPERSEDED_RETENTION_DEFAULT_HOURS.has(hours)) {
        await this.backend.set(retentionKey, VM_STORAGE_MAINTENANCE_DEFAULTS.agentContainerRetentionHours, 'number');
      }

      await this.backend.set(VmStorageMaintenanceSettingsStore.AGENT_CONTAINER_RETENTION_MIGRATION_MARKER, true, 'boolean');
    } catch {
      // Leave the marker unset after any storage failure so the next read can retry.
    }
  }

  private notify(settings: VmStorageMaintenanceSettings): void {
    for (const listener of this.listeners) {
      try { listener(settings) } catch { /* A listener failure must not fail the save. */ }
    }
  }
}
