// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

// C7: the terminal container grace periods and low-disk thresholds are user settings
// with the approved defaults, and the getters hand the pruner/reclaimer real
// milliseconds and bytes. A unit slip here (hours read as ms, GiB as GB)
// would remove containers far too early or never reclaim on low disk. There is
// parked/nonterminal jobs are never removed by elapsed-time rules, so the old
// parked-save / stopped-remove timers must be gone.

import { describe, expect, it, vi } from 'vitest';

import { AgentContainerPruneSettingsReader } from '@pkg/main/vmStorageRetention/AgentContainerPruneSettingsReader';
import { VmStorageMaintenanceSettingsStore } from '@pkg/main/vmStorageRetention/VmStorageMaintenanceSettingsStore';
import {
  VM_STORAGE_MAINTENANCE_DEFAULTS,
  VM_STORAGE_MAINTENANCE_SETTING_KEYS,
  VmStorageMaintenanceSettings,
} from '@pkg/main/vmStorageRetention/VmStorageMaintenanceSettings';

const MINUTE_MS = 60_000;
const HOUR_MS = 60 * MINUTE_MS;
const GIB = 1024 ** 3;
const RETENTION_MIGRATION_MARKER_KEY = 'storage.dockerPrune.agentContainerRetentionMigratedTo24h';

describe('C7 agent lifecycle storage settings', () => {
  // risk: data accuracy — every new key is stored under the documented dotted name.
  it('stores each lifecycle setting under its storage.agentLifecycle / storage.lowDisk key', () => {
    expect(VM_STORAGE_MAINTENANCE_SETTING_KEYS).toMatchObject({
      agentLifecycleEnabled:        'storage.agentLifecycle.enabled',
      depsIdleMinutes:              'storage.agentLifecycle.depsIdleMinutes',
      lowDiskTriggerFreeGb:         'storage.lowDisk.triggerFreeGb',
      lowDiskTargetFreeGb:          'storage.lowDisk.targetFreeGb',
      agentContainerRetentionHours: 'storage.dockerPrune.agentContainerRetentionHours',
    });
  });

  // risk: irreversible side effect — the removed save-step timers must not linger as settings that look live.
  it('no longer has parkedSaveAfterMinutes or stoppedRemoveMinutes settings', () => {
    const fields: readonly string[] = VmStorageMaintenanceSettings.fields();

    expect(fields).not.toContain('parkedSaveAfterMinutes');
    expect(fields).not.toContain('stoppedRemoveMinutes');
    expect(Object.keys(VM_STORAGE_MAINTENANCE_SETTING_KEYS)).not.toContain('parkedSaveAfterMinutes');
    expect(Object.keys(VM_STORAGE_MAINTENANCE_SETTING_KEYS)).not.toContain('stoppedRemoveMinutes');
    expect(Object.keys(VM_STORAGE_MAINTENANCE_DEFAULTS)).not.toContain('parkedSaveAfterMinutes');
    expect(Object.keys(VM_STORAGE_MAINTENANCE_DEFAULTS)).not.toContain('stoppedRemoveMinutes');
    expect(Object.values(VM_STORAGE_MAINTENANCE_SETTING_KEYS)).not.toContain('storage.agentLifecycle.parkedSaveAfterMinutes');
    expect(Object.values(VM_STORAGE_MAINTENANCE_SETTING_KEYS)).not.toContain('storage.agentLifecycle.stoppedRemoveMinutes');
  });

  // risk: business rule — safe terminal cleanup defaults to 6 h, pressure to 1 h, and disk trigger to 8 GB.
  it('defaults to deps 15 min, 6 h terminal grace, 1 h low-disk grace, and 8 GB -> 15 GB', () => {
    expect(VM_STORAGE_MAINTENANCE_DEFAULTS).toMatchObject({
      agentLifecycleEnabled:        true,
      depsIdleMinutes:              15,
      agentContainerRetentionHours: 24,
      agentContainerTerminalGraceHours: 6,
      agentContainerLowDiskGraceHours: 1,
      lowDiskTriggerFreeGb:         8,
      lowDiskTargetFreeGb:          15,
    });
  });

  // risk: data accuracy — getters convert to the units the pruner and reclaimer use.
  it('converts the defaults to milliseconds and bytes', () => {
    const settings = VmStorageMaintenanceSettings.defaults();

    expect(settings.agentLifecycleEnabled).toBe(true);
    expect(settings.depsIdleMs).toBe(15 * MINUTE_MS);
    expect(settings.agentContainerRetentionMs).toBe(24 * HOUR_MS);
    expect(settings.lowDiskTriggerFreeBytes).toBe(8 * GIB);
    expect(settings.lowDiskTargetFreeBytes).toBe(15 * GIB);
  });

  // risk: data accuracy — 1 hour remains a valid user-selected retention after changing the default.
  it('accepts 1 hour as a valid finished-container retention', () => {
    expect(VmStorageMaintenanceSettings.validatePatch({ agentContainerRetentionHours: 1 }))
      .toEqual({ agentContainerRetentionHours: 1 });
  });

  // risk: data loss — old defaults migrate, but the marker prevents repeat writes on subsequent reads.
  it.each([1, 2, '1', '2'])('migrates a stored %s-hour superseded default to 24 hours exactly once', async(legacyHours) => {
    const retentionKey = VM_STORAGE_MAINTENANCE_SETTING_KEYS.agentContainerRetentionHours;
    const values = new Map<string, unknown>([[retentionKey, legacyHours]]);
    const writes: Array<{ property: string; value: unknown; cast: 'boolean' | 'number' }> = [];
    const store = new VmStorageMaintenanceSettingsStore({
      get: async(property, defaultValue) => values.has(property) ? values.get(property) : defaultValue,
      set: async(property, value, cast) => { writes.push({ property, value, cast }); values.set(property, value); },
    });

    expect((await store.read()).agentContainerRetentionMs).toBe(24 * HOUR_MS);
    expect(values.get(retentionKey)).toBe(24);
    expect(values.get(RETENTION_MIGRATION_MARKER_KEY)).toBe(true);
    expect(writes).toEqual([
      { property: retentionKey, value: 24, cast: 'number' },
      { property: RETENTION_MIGRATION_MARKER_KEY, value: true, cast: 'boolean' },
    ]);

    expect((await store.read()).agentContainerRetentionMs).toBe(24 * HOUR_MS);
    expect(writes).toHaveLength(2);
  });

  // risk: data loss — installs that already ran the earlier 1 h migration still move to 24 h (new marker).
  it('moves a stored 1 h to 24 h even when the old 1 h migration marker is already set', async() => {
    const retentionKey = VM_STORAGE_MAINTENANCE_SETTING_KEYS.agentContainerRetentionHours;
    const values = new Map<string, unknown>([
      [retentionKey, 1],
      ['storage.dockerPrune.agentContainerRetentionMigratedTo1h', true],
    ]);
    const store = new VmStorageMaintenanceSettingsStore({
      get: async(property, defaultValue) => values.has(property) ? values.get(property) : defaultValue,
      set: async(property, value) => { values.set(property, value); },
    });

    expect((await store.read()).agentContainerRetentionMs).toBe(24 * HOUR_MS);
    expect(values.get(retentionKey)).toBe(24);
    expect(values.get(RETENTION_MIGRATION_MARKER_KEY)).toBe(true);
  });

  // risk: user intent — once the 24 h marker is set, a later deliberate 1 h choice is not overwritten.
  it('leaves a stored 1 h alone once the 24 h migration marker is set', async() => {
    const retentionKey = VM_STORAGE_MAINTENANCE_SETTING_KEYS.agentContainerRetentionHours;
    const values = new Map<string, unknown>([[retentionKey, 1], [RETENTION_MIGRATION_MARKER_KEY, true]]);
    const writes: string[] = [];
    const store = new VmStorageMaintenanceSettingsStore({
      get: async(property, defaultValue) => values.has(property) ? values.get(property) : defaultValue,
      set: async(property, value) => { writes.push(`${ property }=${ String(value) }`); values.set(property, value); },
    });

    expect((await store.read()).agentContainerRetentionMs).toBe(HOUR_MS);
    expect(writes).toEqual([]);
  });

  // risk: user intent — a non-default stored retention is deliberate and must not be rewritten.
  it('leaves a stored 6-hour retention unchanged while recording migration completion', async() => {
    const retentionKey = VM_STORAGE_MAINTENANCE_SETTING_KEYS.agentContainerRetentionHours;
    const values = new Map<string, unknown>([[retentionKey, 6]]);
    const writes: Array<{ property: string; value: unknown; cast: 'boolean' | 'number' }> = [];
    const store = new VmStorageMaintenanceSettingsStore({
      get: async(property, defaultValue) => values.has(property) ? values.get(property) : defaultValue,
      set: async(property, value, cast) => { writes.push({ property, value, cast }); values.set(property, value); },
    });

    expect((await store.read()).agentContainerRetentionMs).toBe(6 * HOUR_MS);
    expect(values.get(retentionKey)).toBe(6);
    expect(values.get(RETENTION_MIGRATION_MARKER_KEY)).toBe(true);
    expect(writes).toEqual([{ property: RETENTION_MIGRATION_MARKER_KEY, value: true, cast: 'boolean' }]);
  });

  // risk: irreversible side effect — a read-only consumer ({ migrate: false }) never writes on read, even for a stored 1 h.
  it('never calls backend.set on read when migrate is false', async() => {
    const retentionKey = VM_STORAGE_MAINTENANCE_SETTING_KEYS.agentContainerRetentionHours;
    const values = new Map<string, unknown>([[retentionKey, 1]]);
    const set = vi.fn(async() => { throw new Error('read-only backend') });
    const store = new VmStorageMaintenanceSettingsStore({
      get: async(property, defaultValue) => values.has(property) ? values.get(property) : defaultValue,
      set,
    }, { migrate: false });

    expect((await store.read()).agentContainerRetentionMs).toBe(HOUR_MS);
    expect((await store.read()).agentContainerRetentionMs).toBe(HOUR_MS);
    expect(set).not.toHaveBeenCalled();
    expect(values.has(RETENTION_MIGRATION_MARKER_KEY)).toBe(false);
  });

  // risk: data accuracy — stored dotted values (strings from the settings table) are honoured and converted.
  it('reads user values from the dotted keys and converts them', () => {
    const settings = VmStorageMaintenanceSettings.fromStored({
      depsIdleMinutes:              '30',
      agentContainerRetentionHours: 0.5,
      lowDiskTriggerFreeGb:         '20',
      lowDiskTargetFreeGb:          25.5,
    });

    expect(settings.depsIdleMs).toBe(30 * MINUTE_MS);
    expect(settings.agentContainerRetentionMs).toBe(30 * MINUTE_MS);
    expect(settings.lowDiskTriggerFreeBytes).toBe(20 * GIB);
    expect(settings.lowDiskTargetFreeBytes).toBe(Math.round(25.5 * GIB));
  });

  // risk: policy — a corrupt stored value must not shrink a timer to zero; it falls back to the default.
  it('falls back to the default for out-of-range or junk stored values', () => {
    const settings = VmStorageMaintenanceSettings.fromStored({
      depsIdleMinutes:              0,
      agentContainerRetentionHours: -5,
      lowDiskTriggerFreeGb:         'lots',
      lowDiskTargetFreeGb:          0,
      agentLifecycleEnabled:        'maybe',
    });

    expect(settings.depsIdleMs).toBe(15 * MINUTE_MS);
    expect(settings.agentContainerRetentionMs).toBe(24 * HOUR_MS);
    expect(settings.lowDiskTriggerFreeBytes).toBe(10 * GIB);
    expect(settings.lowDiskTargetFreeBytes).toBe(15 * GIB);
    expect(settings.agentLifecycleEnabled).toBe(true);
  });

  // risk: policy — strict writes refuse invalid values instead of silently storing them.
  it('rejects an invalid lifecycle patch and accepts a valid one by dotted key', () => {
    expect(() => VmStorageMaintenanceSettings.validatePatch({ 'storage.agentLifecycle.depsIdleMinutes': 0 })).toThrow(/depsIdleMinutes/);
    expect(VmStorageMaintenanceSettings.validatePatch({ 'storage.lowDisk.targetFreeGb': 40 })).toEqual({ lowDiskTargetFreeGb: 40 });
  });

  // risk: data loss — a reclaim target at or below its trigger can end pruning before space is recovered.
  it('rejects target-at-or-below-trigger writes before persisting any setting', async() => {
    expect(() => VmStorageMaintenanceSettings.validatePatch({ lowDiskTriggerFreeGb: 20, lowDiskTargetFreeGb: 20 })).toThrow(/targetFreeGb.*greater than.*triggerFreeGb/);
    expect(() => VmStorageMaintenanceSettings.validatePatch({ lowDiskTriggerFreeGb: 20, lowDiskTargetFreeGb: 19 })).toThrow(/targetFreeGb.*greater than.*triggerFreeGb/);

    const values = new Map<string, unknown>([
      [VM_STORAGE_MAINTENANCE_SETTING_KEYS.lowDiskTriggerFreeGb, 20],
      [VM_STORAGE_MAINTENANCE_SETTING_KEYS.lowDiskTargetFreeGb, 25],
    ]);
    const writes: string[] = [];
    const store = new VmStorageMaintenanceSettingsStore({
      get: async(property, defaultValue) => values.get(property) ?? defaultValue,
      set: async(property, value) => { writes.push(`${ property }=${ value }`); values.set(property, value); },
    });

    await expect(store.update({ lowDiskTargetFreeGb: 20 })).rejects.toThrow(/targetFreeGb.*greater than.*triggerFreeGb/);
    expect(writes).toEqual([]);
  });

  // risk: business rule — a target below the trigger would stop low-disk reclaim before it starts.
  it('never lets the low-disk target fall below the trigger', () => {
    const settings = VmStorageMaintenanceSettings.fromStored({ lowDiskTriggerFreeGb: 20, lowDiskTargetFreeGb: 12 });

    expect(settings.lowDiskTriggerFreeBytes).toBe(20 * GIB);
    expect(settings.lowDiskTargetFreeBytes).toBe(20 * GIB);
  });

  // risk: policy — the maintenance master switch also turns the lifecycle off.
  it('reports the lifecycle disabled when storage maintenance or the lifecycle toggle is off', () => {
    expect(VmStorageMaintenanceSettings.fromStored({ maintenanceEnabled: false }).agentLifecycleEnabled).toBe(false);
    expect(VmStorageMaintenanceSettings.fromStored({ agentLifecycleEnabled: false }).agentLifecycleEnabled).toBe(false);
  });

  // risk: data accuracy — the pruner receives one idle retention (= the retention hours) in ms, thresholds in bytes.
  it('hands the pruner the single idle retention in ms and thresholds in bytes', async() => {
    const reader = new AgentContainerPruneSettingsReader({
      read: async() => VmStorageMaintenanceSettings.fromStored({ agentContainerRetentionHours: 3 }),
    });

    const view = await reader.read();

    expect(view.retentionMs).toBe(3 * HOUR_MS);
    expect(view.lifecycle).toEqual({
      enabled:                 true,
      idleRetentionMs:         3 * HOUR_MS,
      lowDiskTriggerFreeBytes: 8 * GIB,
      lowDiskTargetFreeBytes:  15 * GIB,
      terminalGraceMs:         6 * HOUR_MS,
      recoveryGraceMs:         6 * HOUR_MS,
      lowDiskGraceMs:           HOUR_MS,
      supersededGraceMs:        6 * HOUR_MS,
      lowDiskTriggerUsedPercent: 85,
    });
  });
});
