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
  maintenanceIntervalMinutes:      'storage.maintenance.intervalMinutes',
  heavyTaskGraceMinutes:           'storage.maintenance.heavyTaskGraceMinutes',
  dockerPruneEnabled:              'storage.dockerPrune.enabled',
  dockerPruneIntervalHours:        'storage.dockerPrune.intervalHours',
  finishedAgentContainers:         'storage.dockerPrune.finishedAgentContainers',
  agentContainerRetentionHours:    'storage.dockerPrune.agentContainerRetentionHours',
  agentContainerTerminalGraceHours: 'storage.dockerPrune.agentContainerTerminalGraceHours',
  agentContainerLowDiskGraceHours: 'storage.dockerPrune.agentContainerLowDiskGraceHours',
  unusedImages:                    'storage.dockerPrune.unusedImages',
  buildCache:                      'storage.dockerPrune.buildCache',
  buildCacheKeepGb:                'storage.dockerPrune.buildCacheKeepGb',
  danglingVolumes:                 'storage.dockerPrune.danglingVolumes',
  vmTrimEnabled:                   'storage.vmTrim.enabled',
  vmTrimIntervalHours:             'storage.vmTrim.intervalHours',
  logsMaxMb:                       'storage.logs.maxMb',
  diagnosticLogsEnabled:           'storage.diagnosticLogs.enabled',
  diagnosticLogsIntervalHours:     'storage.diagnosticLogs.intervalHours',
  applicationLogsMaxAgeDays:       'storage.diagnosticLogs.applicationMaxAgeDays',
  applicationLogsMaxMb:            'storage.diagnosticLogs.applicationMaxMb',
  vmLeftoversEnabled:              'storage.vmLeftovers.enabled',
  vmLeftoversMinIdleMinutes:       'storage.vmLeftovers.minIdleMinutes',
  homeLeftoversEnabled:            'storage.homeLeftovers.enabled',
  homeLeftoversMinIdleMinutes:     'storage.homeLeftovers.minIdleMinutes',
  pressureSampleIntervalSeconds:   'storage.pressure.sampleIntervalSeconds',
  pressureCooldownMinutes:         'storage.pressure.cooldownMinutes',
  pressureHysteresisGb:            'storage.pressure.hysteresisGb',
  pressureRecoverySamples:         'storage.pressure.recoverySamples',
  pressureTier80UsedPercent:       'storage.pressure.tier80UsedPercent',
  pressureTier90UsedPercent:       'storage.pressure.tier90UsedPercent',
  pressureTier95UsedPercent:       'storage.pressure.tier95UsedPercent',
  pressureTier80FreeGb:            'storage.pressure.tier80FreeGb',
  pressureTier90FreeGb:            'storage.pressure.tier90FreeGb',
  pressureTier95FreeGb:            'storage.pressure.tier95FreeGb',
  pressureTier80RunIntervalMinutes: 'storage.pressure.tier80RunIntervalMinutes',
  pressureTier90RunIntervalMinutes: 'storage.pressure.tier90RunIntervalMinutes',
  pressureTier95RunIntervalMinutes: 'storage.pressure.tier95RunIntervalMinutes',
  pressureBuildCacheKeepGb:        'storage.pressure.buildCacheKeepGb',
  agentLifecycleEnabled:           'storage.agentLifecycle.enabled',
  depsIdleMinutes:                 'storage.agentLifecycle.depsIdleMinutes',
  lowDiskTriggerFreeGb:            'storage.lowDisk.triggerFreeGb',
  lowDiskTargetFreeGb:             'storage.lowDisk.targetFreeGb',
} as const;

export type VmStorageMaintenanceSettingField = keyof typeof VM_STORAGE_MAINTENANCE_SETTING_KEYS;

const PRESSURE_CONFIGURATION_FIELDS: readonly VmStorageMaintenanceSettingField[] = [
  'pressureSampleIntervalSeconds', 'pressureCooldownMinutes', 'pressureHysteresisGb', 'pressureRecoverySamples',
  'pressureTier80UsedPercent', 'pressureTier90UsedPercent', 'pressureTier95UsedPercent',
  'pressureTier80FreeGb', 'pressureTier90FreeGb', 'pressureTier95FreeGb',
  'pressureTier80RunIntervalMinutes', 'pressureTier90RunIntervalMinutes', 'pressureTier95RunIntervalMinutes',
  'pressureBuildCacheKeepGb',
];

export interface VmStorageMaintenanceSettingValues {
  maintenanceEnabled: boolean;
  /** Normal (no-pressure) scheduler cadence. */
  maintenanceIntervalMinutes: number;
  /** Heavy tasks wait this long after the scheduler starts. */
  heavyTaskGraceMinutes: number;
  dockerPruneEnabled: boolean;
  dockerPruneIntervalHours: number;
  finishedAgentContainers: boolean;
  agentContainerRetentionHours: number;
  /** How long an exited terminal agent container is retained before cleanup. */
  agentContainerTerminalGraceHours: number;
  /** Terminal-container grace while the VM data disk is under pressure. */
  agentContainerLowDiskGraceHours: number;
  unusedImages: boolean;
  buildCache: boolean;
  buildCacheKeepGb: number;
  danglingVolumes: boolean;
  vmTrimEnabled: boolean;
  vmTrimIntervalHours: number;
  logsMaxMb: number;
  diagnosticLogsEnabled: boolean;
  diagnosticLogsIntervalHours: number;
  applicationLogsMaxAgeDays: number;
  applicationLogsMaxMb: number;
  /** Hourly sweep of idle VM worktrees, clones and scratch folders. */
  vmLeftoversEnabled: boolean;
  /** A leftover folder is idle only when nothing inside changed for this long. */
  vmLeftoversMinIdleMinutes: number;
  /** Sulla-owned leftovers in the Mac home directory (~/Sites/sulla/.mdm-preview.*, ~/agent-job-*-download). */
  homeLeftoversEnabled: boolean;
  homeLeftoversMinIdleMinutes: number;
  pressureSampleIntervalSeconds: number;
  pressureCooldownMinutes: number;
  pressureHysteresisGb: number;
  pressureRecoverySamples: number;
  pressureTier80UsedPercent: number;
  pressureTier90UsedPercent: number;
  pressureTier95UsedPercent: number;
  pressureTier80FreeGb: number;
  pressureTier90FreeGb: number;
  pressureTier95FreeGb: number;
  pressureTier80RunIntervalMinutes: number;
  pressureTier90RunIntervalMinutes: number;
  pressureTier95RunIntervalMinutes: number;
  /** Build-cache bytes kept at the 90% and 95% tiers (never more than buildCacheKeepGb). */
  pressureBuildCacheKeepGb: number;
  /** Master switch for the agent container shrink lifecycle (C1–C6). */
  agentLifecycleEnabled: boolean;
  /** C1: delete deps/build output this long after the last test/install/build. */
  depsIdleMinutes: number;
  /** C6: under this much VM free space, timers are overridden. */
  lowDiskTriggerFreeGb: number;
  /** C6: low-disk reclaim stops once free space is back over this. */
  lowDiskTargetFreeGb: number;
}

interface NumberRule { min: number; max: number; integer: boolean }

const NUMBER_RULES: Partial<Record<VmStorageMaintenanceSettingField, NumberRule>> = {
  maintenanceIntervalMinutes:   { min: 5, max: 24 * 60, integer: true },
  heavyTaskGraceMinutes:        { min: 0, max: 24 * 60, integer: true },
  dockerPruneIntervalHours:     { min: 1, max: 24 * 30, integer: false },
  agentContainerRetentionHours: { min: 0.25, max: 24 * 90, integer: false },
  agentContainerTerminalGraceHours: { min: 0.25, max: 24 * 90, integer: false },
  agentContainerLowDiskGraceHours: { min: 0.25, max: 24 * 90, integer: false },
  buildCacheKeepGb:             { min: 0, max: 1024, integer: false },
  vmTrimIntervalHours:          { min: 1, max: 24 * 30, integer: false },
  logsMaxMb:                    { min: 10, max: 10 * 1024, integer: true },
  diagnosticLogsIntervalHours:  { min: 1, max: 24 * 7, integer: false },
  applicationLogsMaxAgeDays:    { min: 1, max: 365, integer: false },
  applicationLogsMaxMb:         { min: 16, max: 100 * 1024, integer: true },
  vmLeftoversMinIdleMinutes:    { min: 10, max: 30 * 24 * 60, integer: true },
  homeLeftoversMinIdleMinutes:  { min: 5, max: 30 * 24 * 60, integer: true },
  pressureSampleIntervalSeconds: { min: 1, max: 60 * 60 - 1, integer: true },
  pressureCooldownMinutes:      { min: 1, max: 60 - 1, integer: true },
  pressureHysteresisGb:         { min: 0, max: 1024, integer: false },
  pressureRecoverySamples:      { min: 1, max: 24, integer: true },
  pressureTier80UsedPercent:    { min: 1, max: 99, integer: true },
  pressureTier90UsedPercent:    { min: 1, max: 99, integer: true },
  pressureTier95UsedPercent:    { min: 1, max: 99, integer: true },
  pressureTier80FreeGb:         { min: 0, max: 1024, integer: false },
  pressureTier90FreeGb:         { min: 0, max: 1024, integer: false },
  pressureTier95FreeGb:         { min: 0, max: 1024, integer: false },
  pressureTier80RunIntervalMinutes: { min: 1, max: 60, integer: true },
  pressureTier90RunIntervalMinutes: { min: 1, max: 60, integer: true },
  pressureTier95RunIntervalMinutes: { min: 1, max: 60, integer: true },
  pressureBuildCacheKeepGb:     { min: 0, max: 1024, integer: false },
  depsIdleMinutes:              { min: 1, max: 24 * 60, integer: false },
  lowDiskTriggerFreeGb:         { min: 1, max: 1024, integer: false },
  lowDiskTargetFreeGb:          { min: 1, max: 1024, integer: false },
};

export const VM_STORAGE_MAINTENANCE_DEFAULTS: Readonly<VmStorageMaintenanceSettingValues> = Object.freeze({
  maintenanceEnabled:           true,
  maintenanceIntervalMinutes:   60,
  heavyTaskGraceMinutes:        30,
  dockerPruneEnabled:           true,
  dockerPruneIntervalHours:     24,
  finishedAgentContainers:      true,
  agentContainerRetentionHours: 24,
  agentContainerTerminalGraceHours: 6,
  agentContainerLowDiskGraceHours: 1,
  unusedImages:                 true,
  buildCache:                   true,
  buildCacheKeepGb:             2,
  danglingVolumes:              true,
  vmTrimEnabled:                true,
  vmTrimIntervalHours:          6,
  logsMaxMb:                    100,
  diagnosticLogsEnabled:        true,
  diagnosticLogsIntervalHours:  1,
  applicationLogsMaxAgeDays:    14,
  applicationLogsMaxMb:         512,
  vmLeftoversEnabled:           true,
  vmLeftoversMinIdleMinutes:    60,
  homeLeftoversEnabled:         true,
  homeLeftoversMinIdleMinutes:  60,
  pressureSampleIntervalSeconds: 300,
  pressureCooldownMinutes:      15,
  pressureHysteresisGb:         2,
  pressureRecoverySamples:      3,
  pressureTier80UsedPercent:    80,
  pressureTier90UsedPercent:    90,
  pressureTier95UsedPercent:    95,
  pressureTier80FreeGb:         10,
  pressureTier90FreeGb:         5,
  pressureTier95FreeGb:         3,
  // Below the hourly normal cadence so the first tier actually runs sooner.
  pressureTier80RunIntervalMinutes: 45,
  pressureTier90RunIntervalMinutes: 30,
  pressureTier95RunIntervalMinutes: 15,
  pressureBuildCacheKeepGb:     0,
  agentLifecycleEnabled:        true,
  depsIdleMinutes:              15,
  lowDiskTriggerFreeGb:         8,
  lowDiskTargetFreeGb:          15,
});

const HOUR_MS = 60 * 60 * 1_000;
const MINUTE_MS = 60 * 1_000;
const GIB_BYTES = 1024 * 1024 * 1024;
const DAY_MS = 24 * HOUR_MS;
const MIB_BYTES = 1024 * 1024;

/** Age and size budget for one diagnostic-log category (S5). */
export interface VmDiagnosticLogCategoryBudget {
  maxAgeMs: number;
  maxBytes: number;
}

/**
 * Only application logs are budgeted. Conversation transcripts and
 * per-conversation logs have no retention; the user chooses where they live.
 */
export interface VmDiagnosticLogBudgets {
  application: VmDiagnosticLogCategoryBudget;
}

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
    if (!VmStorageMaintenanceSettings.hasValidPressureConfiguration(values)) {
      VmStorageMaintenanceSettings.resetPressureConfiguration(values);
    }
    return new VmStorageMaintenanceSettings(values);
  }

  /**
   * Strict patch validation for writes. Pass the current effective settings for
   * partial patches so tier relationships are checked after the merge.
   */
  static validatePatch(
    input: unknown,
    effectiveBase?: VmStorageMaintenanceSettings | Partial<VmStorageMaintenanceSettingValues>,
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
    const base = effectiveBase instanceof VmStorageMaintenanceSettings
      ? effectiveBase.values
      : effectiveBase
        ? VmStorageMaintenanceSettings.fromStored(effectiveBase).values
        : VM_STORAGE_MAINTENANCE_DEFAULTS;
    const effectiveValues = { ...base, ...patch } as VmStorageMaintenanceSettingValues;
    if (!VmStorageMaintenanceSettings.hasValidPressureConfiguration(effectiveValues)) {
      throw new Error('Storage pressure tiers must be ordered, sampled faster than hourly, and run no slower than hourly.');
    }
    if (Object.prototype.hasOwnProperty.call(patch, 'lowDiskTriggerFreeGb') || Object.prototype.hasOwnProperty.call(patch, 'lowDiskTargetFreeGb')) {
      if (effectiveValues.lowDiskTargetFreeGb <= effectiveValues.lowDiskTriggerFreeGb) {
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

  private static hasValidPressureConfiguration(values: Readonly<VmStorageMaintenanceSettingValues>): boolean {
    return values.pressureSampleIntervalSeconds < 60 * 60
      && values.pressureCooldownMinutes < 60
      && values.pressureTier80UsedPercent < values.pressureTier90UsedPercent
      && values.pressureTier90UsedPercent < values.pressureTier95UsedPercent
      && values.pressureTier80FreeGb > values.pressureTier90FreeGb
      && values.pressureTier90FreeGb > values.pressureTier95FreeGb
      && values.pressureTier80RunIntervalMinutes > values.pressureTier90RunIntervalMinutes
      && values.pressureTier90RunIntervalMinutes > values.pressureTier95RunIntervalMinutes;
  }

  private static resetPressureConfiguration(values: VmStorageMaintenanceSettingValues): void {
    for (const field of PRESSURE_CONFIGURATION_FIELDS) {
      (values as unknown as Record<string, unknown>)[field] = VM_STORAGE_MAINTENANCE_DEFAULTS[field];
    }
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
  get maintenanceIntervalMs(): number { return this.values.maintenanceIntervalMinutes * MINUTE_MS }
  get heavyTaskGraceMs(): number { return this.values.heavyTaskGraceMinutes * MINUTE_MS }
  get dockerPruneIntervalMs(): number { return this.values.dockerPruneIntervalHours * HOUR_MS }
  get vmTrimIntervalMs(): number { return this.values.vmTrimIntervalHours * HOUR_MS }
  get logsMaxBytes(): number { return this.values.logsMaxMb * 1024 * 1024 }
  get buildCacheKeepBytes(): number { return Math.round(this.values.buildCacheKeepGb * 1024 * 1024 * 1024) }
  get agentContainerRetentionMs(): number { return this.values.agentContainerRetentionHours * HOUR_MS }
  get pressureSampleIntervalMs(): number { return this.values.pressureSampleIntervalSeconds * 1_000 }
  get pressureCooldownMs(): number { return this.values.pressureCooldownMinutes * MINUTE_MS }
  get pressureHysteresisBytes(): number { return Math.round(this.values.pressureHysteresisGb * GIB_BYTES) }
  /** App-log expiry runs only while the master maintenance switch is on too. */
  get diagnosticLogsEnabled(): boolean { return this.values.maintenanceEnabled && this.values.diagnosticLogsEnabled }
  /** Home-folder leftover cleanup runs only while the master maintenance switch is on too. */
  get homeLeftoversEnabled(): boolean { return this.values.maintenanceEnabled && this.values.homeLeftoversEnabled }
  get homeLeftoversMinIdleMs(): number { return this.values.homeLeftoversMinIdleMinutes * MINUTE_MS }
  get diagnosticLogsIntervalMs(): number { return Math.round(this.values.diagnosticLogsIntervalHours * HOUR_MS) }
  /** The VM leftover sweep runs only while the master maintenance switch is on too. */
  get vmLeftoversEnabled(): boolean { return this.values.maintenanceEnabled && this.values.vmLeftoversEnabled }
  get vmLeftoversMinIdleMs(): number { return this.values.vmLeftoversMinIdleMinutes * MINUTE_MS }

  diagnosticLogBudgets(): VmDiagnosticLogBudgets {
    return {
      application: {
        maxAgeMs: Math.round(this.values.applicationLogsMaxAgeDays * DAY_MS),
        maxBytes: this.values.applicationLogsMaxMb * MIB_BYTES,
      },
    };
  }

  pressureThreshold(tier: 'tier80' | 'tier90' | 'tier95'): { usedPercent: number; freeBytes: number; runIntervalMs: number } {
    switch (tier) {
      case 'tier80':
        return {
          usedPercent: this.values.pressureTier80UsedPercent,
          freeBytes: Math.round(this.values.pressureTier80FreeGb * GIB_BYTES),
          runIntervalMs: this.values.pressureTier80RunIntervalMinutes * MINUTE_MS,
        };
      case 'tier90':
        return {
          usedPercent: this.values.pressureTier90UsedPercent,
          freeBytes: Math.round(this.values.pressureTier90FreeGb * GIB_BYTES),
          runIntervalMs: this.values.pressureTier90RunIntervalMinutes * MINUTE_MS,
        };
      case 'tier95':
        return {
          usedPercent: this.values.pressureTier95UsedPercent,
          freeBytes: Math.round(this.values.pressureTier95FreeGb * GIB_BYTES),
          runIntervalMs: this.values.pressureTier95RunIntervalMinutes * MINUTE_MS,
        };
    }
  }

  /**
   * How often a task may run under the given tier: its own interval, or the
   * tier's run interval when that is sooner. Normal pressure never shortens it.
   */
  pressureAdjustedIntervalMs(intervalMs: number, tier: 'normal' | 'tier80' | 'tier90' | 'tier95' | undefined): number {
    if (!tier || tier === 'normal') return intervalMs;
    return Math.min(intervalMs, this.pressureThreshold(tier).runIntervalMs);
  }

  /** Build-cache bytes to keep: the pressure floor applies at the 90% and 95% tiers. */
  buildCacheKeepBytesFor(tier: 'normal' | 'tier80' | 'tier90' | 'tier95' | undefined): number {
    if (tier !== 'tier90' && tier !== 'tier95') return this.buildCacheKeepBytes;
    return Math.min(this.buildCacheKeepBytes, Math.round(this.values.pressureBuildCacheKeepGb * GIB_BYTES));
  }
  get agentLifecycleEnabled(): boolean { return this.values.maintenanceEnabled && this.values.agentLifecycleEnabled }
  get depsIdleMs(): number { return this.values.depsIdleMinutes * MINUTE_MS }
  get lowDiskTriggerFreeBytes(): number { return Math.round(this.values.lowDiskTriggerFreeGb * GIB_BYTES) }
  /** Never below the trigger, so a bad pair of values cannot make reclaim stop before it starts. */
  get lowDiskTargetFreeBytes(): number { return Math.round(Math.max(this.values.lowDiskTargetFreeGb, this.values.lowDiskTriggerFreeGb) * GIB_BYTES) }

  dockerTaskEnabled(toggle: 'unusedImages' | 'buildCache' | 'danglingVolumes'): boolean {
    return this.values.maintenanceEnabled && this.values.dockerPruneEnabled && this.values[toggle];
  }
}
