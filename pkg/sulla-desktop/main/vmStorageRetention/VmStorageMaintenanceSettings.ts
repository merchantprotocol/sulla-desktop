// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

/**
 * App settings for scheduled VM storage maintenance (Docker prune, VM trim,
 * log caps). Each key is one row in the Sulla settings table so a later
 * Files-preferences UI can bind to them directly.
 */
export const VM_STORAGE_MAINTENANCE_SETTING_KEYS = {
  maintenanceEnabled:              'storage.maintenance.enabled',
  dockerPruneEnabled:              'storage.dockerPrune.enabled',
  dockerPruneIntervalHours:        'storage.dockerPrune.intervalHours',
  finishedAgentContainers:         'storage.dockerPrune.finishedAgentContainers',
  agentContainerRetentionHours:    'storage.dockerPrune.agentContainerRetentionHours',
  unusedImages:                    'storage.dockerPrune.unusedImages',
  buildCache:                      'storage.dockerPrune.buildCache',
  buildCacheKeepGb:                'storage.dockerPrune.buildCacheKeepGb',
  danglingVolumes:                 'storage.dockerPrune.danglingVolumes',
  vmTrimEnabled:                   'storage.vmTrim.enabled',
  vmTrimIntervalHours:             'storage.vmTrim.intervalHours',
  logsMaxMb:                       'storage.logs.maxMb',
  agentLifecycleEnabled:           'storage.agentLifecycle.enabled',
  depsIdleMinutes:                 'storage.agentLifecycle.depsIdleMinutes',
  parkedSaveAfterMinutes:          'storage.agentLifecycle.parkedSaveAfterMinutes',
  stoppedRemoveMinutes:            'storage.agentLifecycle.stoppedRemoveMinutes',
  lowDiskTriggerFreeGb:            'storage.lowDisk.triggerFreeGb',
  lowDiskTargetFreeGb:             'storage.lowDisk.targetFreeGb',
} as const;

export type VmStorageMaintenanceSettingField = keyof typeof VM_STORAGE_MAINTENANCE_SETTING_KEYS;

export interface VmStorageMaintenanceSettingValues {
  maintenanceEnabled: boolean;
  dockerPruneEnabled: boolean;
  dockerPruneIntervalHours: number;
  finishedAgentContainers: boolean;
  agentContainerRetentionHours: number;
  unusedImages: boolean;
  buildCache: boolean;
  buildCacheKeepGb: number;
  danglingVolumes: boolean;
  vmTrimEnabled: boolean;
  vmTrimIntervalHours: number;
  logsMaxMb: number;
  /** Master switch for the agent container shrink lifecycle (C1–C6). */
  agentLifecycleEnabled: boolean;
  /** C1: delete deps/build output this long after the last test/install/build. */
  depsIdleMinutes: number;
  /** C2: save (push WIP) and remove a parked agent's container after this long parked. */
  parkedSaveAfterMinutes: number;
  /** C5: remove a stopped/failed task's container within this long. */
  stoppedRemoveMinutes: number;
  /** C6: under this much VM free space, timers are overridden. */
  lowDiskTriggerFreeGb: number;
  /** C6: low-disk reclaim stops once free space is back over this. */
  lowDiskTargetFreeGb: number;
}

interface NumberRule { min: number; max: number; integer: boolean }

const NUMBER_RULES: Partial<Record<VmStorageMaintenanceSettingField, NumberRule>> = {
  dockerPruneIntervalHours:     { min: 1, max: 24 * 30, integer: false },
  agentContainerRetentionHours: { min: 0.25, max: 24 * 90, integer: false },
  buildCacheKeepGb:             { min: 0, max: 1024, integer: false },
  vmTrimIntervalHours:          { min: 1, max: 24 * 30, integer: false },
  logsMaxMb:                    { min: 10, max: 10 * 1024, integer: true },
  depsIdleMinutes:              { min: 1, max: 24 * 60, integer: false },
  parkedSaveAfterMinutes:       { min: 5, max: 24 * 60 * 7, integer: false },
  stoppedRemoveMinutes:         { min: 0, max: 24 * 60, integer: false },
  lowDiskTriggerFreeGb:         { min: 1, max: 1024, integer: false },
  lowDiskTargetFreeGb:          { min: 1, max: 1024, integer: false },
};

export const VM_STORAGE_MAINTENANCE_DEFAULTS: Readonly<VmStorageMaintenanceSettingValues> = Object.freeze({
  maintenanceEnabled:           true,
  dockerPruneEnabled:           true,
  dockerPruneIntervalHours:     24,
  finishedAgentContainers:      true,
  agentContainerRetentionHours: 1,
  unusedImages:                 true,
  buildCache:                   true,
  buildCacheKeepGb:             2,
  danglingVolumes:              true,
  vmTrimEnabled:                true,
  vmTrimIntervalHours:          6,
  logsMaxMb:                    100,
  agentLifecycleEnabled:        true,
  depsIdleMinutes:              15,
  parkedSaveAfterMinutes:       60,
  stoppedRemoveMinutes:         5,
  lowDiskTriggerFreeGb:         10,
  lowDiskTargetFreeGb:          15,
});

const HOUR_MS = 60 * 60 * 1_000;
const MINUTE_MS = 60 * 1_000;
const GB = 1024 * 1024 * 1024;

/** Immutable, validated settings snapshot. Invalid stored values fall back to the default. */
export class VmStorageMaintenanceSettings {
  private constructor(readonly values: Readonly<VmStorageMaintenanceSettingValues>) {}

  static defaults(): VmStorageMaintenanceSettings {
    return new VmStorageMaintenanceSettings({ ...VM_STORAGE_MAINTENANCE_DEFAULTS });
  }

  /** Lenient read: anything stored that fails validation uses its default. */
  static fromStored(stored: Partial<Record<VmStorageMaintenanceSettingField, unknown>>): VmStorageMaintenanceSettings {
    const values = { ...VM_STORAGE_MAINTENANCE_DEFAULTS } as VmStorageMaintenanceSettingValues;
    for (const field of VmStorageMaintenanceSettings.fields()) {
      const parsed = VmStorageMaintenanceSettings.parseField(field, stored[field]);
      if (parsed !== undefined) (values as unknown as Record<string, unknown>)[field] = parsed;
    }
    return new VmStorageMaintenanceSettings(values);
  }

  /** Strict patch validation for writes. Throws on unknown keys or invalid values. */
  static validatePatch(
    input: unknown,
    current: Partial<VmStorageMaintenanceSettingValues> = VM_STORAGE_MAINTENANCE_DEFAULTS,
  ): Partial<VmStorageMaintenanceSettingValues> {
    if (!input || typeof input !== 'object' || Array.isArray(input)) throw new Error('Storage maintenance settings must be an object.');
    const patch: Partial<VmStorageMaintenanceSettingValues> = {};
    const entries = Object.entries(input as Record<string, unknown>);
    if (!entries.length) throw new Error('Storage maintenance settings patch is empty.');
    for (const [key, raw] of entries) {
      const field = VmStorageMaintenanceSettings.fieldFor(key);
      if (!field) throw new Error(`Unknown storage maintenance setting: ${ key }`);
      const parsed = VmStorageMaintenanceSettings.parseField(field, raw);
      if (parsed === undefined) throw new Error(`Invalid value for ${ VM_STORAGE_MAINTENANCE_SETTING_KEYS[field] }`);
      (patch as Record<string, unknown>)[field] = parsed;
    }
    if (Object.prototype.hasOwnProperty.call(patch, 'lowDiskTriggerFreeGb') || Object.prototype.hasOwnProperty.call(patch, 'lowDiskTargetFreeGb')) {
      const trigger = patch.lowDiskTriggerFreeGb ?? current.lowDiskTriggerFreeGb ?? VM_STORAGE_MAINTENANCE_DEFAULTS.lowDiskTriggerFreeGb;
      const target = patch.lowDiskTargetFreeGb ?? current.lowDiskTargetFreeGb ?? VM_STORAGE_MAINTENANCE_DEFAULTS.lowDiskTargetFreeGb;
      if (target <= trigger) {
        throw new Error('Invalid value for storage.lowDisk.targetFreeGb: must be greater than storage.lowDisk.triggerFreeGb.');
      }
    }
    return patch;
  }

  static fields(): VmStorageMaintenanceSettingField[] {
    return Object.keys(VM_STORAGE_MAINTENANCE_SETTING_KEYS) as VmStorageMaintenanceSettingField[];
  }

  /** Accepts either the field name or the dotted settings key. */
  static fieldFor(key: string): VmStorageMaintenanceSettingField | undefined {
    if (Object.prototype.hasOwnProperty.call(VM_STORAGE_MAINTENANCE_SETTING_KEYS, key)) return key as VmStorageMaintenanceSettingField;
    return VmStorageMaintenanceSettings.fields().find(field => VM_STORAGE_MAINTENANCE_SETTING_KEYS[field] === key);
  }

  private static parseField(field: VmStorageMaintenanceSettingField, raw: unknown): boolean | number | undefined {
    const rule = NUMBER_RULES[field];
    if (!rule) {
      if (typeof raw === 'boolean') return raw;
      if (raw === 'true' || raw === '1') return true;
      if (raw === 'false' || raw === '0') return false;
      return undefined;
    }
    const value = typeof raw === 'number' ? raw : typeof raw === 'string' && raw.trim() !== '' ? Number(raw) : NaN;
    if (!Number.isFinite(value) || value < rule.min || value > rule.max) return undefined;
    if (rule.integer && !Number.isInteger(value)) return undefined;
    return value;
  }

  /** Dotted-key view for the settings UI. */
  toKeyedRecord(): Record<string, boolean | number> {
    return Object.fromEntries(VmStorageMaintenanceSettings.fields().map(field => [VM_STORAGE_MAINTENANCE_SETTING_KEYS[field], this.values[field]]));
  }

  get enabled(): boolean { return this.values.maintenanceEnabled }
  get dockerPruneIntervalMs(): number { return this.values.dockerPruneIntervalHours * HOUR_MS }
  get vmTrimIntervalMs(): number { return this.values.vmTrimIntervalHours * HOUR_MS }
  get logsMaxBytes(): number { return this.values.logsMaxMb * 1024 * 1024 }
  get buildCacheKeepBytes(): number { return Math.round(this.values.buildCacheKeepGb * 1024 * 1024 * 1024) }
  get agentContainerRetentionMs(): number { return this.values.agentContainerRetentionHours * HOUR_MS }
  get agentLifecycleEnabled(): boolean { return this.values.maintenanceEnabled && this.values.agentLifecycleEnabled }
  get depsIdleMs(): number { return this.values.depsIdleMinutes * MINUTE_MS }
  get parkedSaveAfterMs(): number { return this.values.parkedSaveAfterMinutes * MINUTE_MS }
  get stoppedRemoveMs(): number { return this.values.stoppedRemoveMinutes * MINUTE_MS }
  get lowDiskTriggerFreeBytes(): number { return Math.round(this.values.lowDiskTriggerFreeGb * GB) }
  /** Never below the trigger, so a bad pair of values cannot make reclaim stop before it starts. */
  get lowDiskTargetFreeBytes(): number { return Math.round(Math.max(this.values.lowDiskTargetFreeGb, this.values.lowDiskTriggerFreeGb) * GB) }

  dockerTaskEnabled(toggle: 'unusedImages' | 'buildCache' | 'danglingVolumes'): boolean {
    return this.values.maintenanceEnabled && this.values.dockerPruneEnabled && this.values[toggle];
  }
}
