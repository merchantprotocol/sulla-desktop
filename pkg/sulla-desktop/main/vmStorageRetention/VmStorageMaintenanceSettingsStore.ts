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


/** Reads, validates, writes and announces storage maintenance settings. */
export class VmStorageMaintenanceSettingsStore {
  private readonly listeners = new Set<VmStorageSettingsChangeListener>();
  private updateSerial: Promise<unknown> = Promise.resolve();

  constructor(private readonly backend: VmStorageSettingsBackend) {}

  async read(): Promise<VmStorageMaintenanceSettings> {
    const stored: Partial<Record<VmStorageMaintenanceSettingField, unknown>> = {};
    for (const field of VmStorageMaintenanceSettings.fields()) {
      try {
        stored[field] = await this.backend.get(VM_STORAGE_MAINTENANCE_SETTING_KEYS[field], VM_STORAGE_MAINTENANCE_DEFAULTS[field]);
      } catch {
        if (field === 'maintenanceEnabled') throw new VmStorageMaintenanceMasterReadError();
        stored[field] = undefined; // Unreadable non-master values use defaults; an unreadable master never authorizes work.
      }
    }
    return VmStorageMaintenanceSettings.fromStored(stored);
  }

  /** Validates the whole patch before writing any key, then notifies listeners. Serialized. */
  update(input: unknown): Promise<VmStorageMaintenanceSettings> {
    const operation = this.updateSerial.then(async() => {
      const current = await this.read();
      const patch = VmStorageMaintenanceSettings.validatePatch(input, current);
      for (const [field, value] of Object.entries(patch) as [VmStorageMaintenanceSettingField, boolean | number][]) {
        await this.backend.set(VM_STORAGE_MAINTENANCE_SETTING_KEYS[field], value, typeof value === 'boolean' ? 'boolean' : 'number');
      }
      const settings = await this.read();
      this.notify(settings);
      return settings;
    });
    this.updateSerial = operation.catch(() => undefined);
    return operation;
  }

  onChange(listener: VmStorageSettingsChangeListener): () => void {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener) };
  }

  private notify(settings: VmStorageMaintenanceSettings): void {
    for (const listener of this.listeners) {
      try { listener(settings) } catch { /* A listener failure must not fail the save. */ }
    }
  }
}
