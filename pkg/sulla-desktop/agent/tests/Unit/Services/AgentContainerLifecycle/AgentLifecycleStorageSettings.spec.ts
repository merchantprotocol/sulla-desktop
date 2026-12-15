// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

// C7: the container-shrink timers and low-disk thresholds are user settings
// with the approved defaults, and the getters hand the pruner/reclaimer real
// milliseconds and bytes. A unit slip here (minutes read as ms, GiB as GB)
// would remove containers far too early or never reclaim on low disk.

import { describe, expect, it } from 'vitest';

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
const RETENTION_MIGRATION_MARKER_KEY = 'storage.dockerPrune.agentContainerRetentionMigratedTo1h';

describe('C7 agent lifecycle storage settings', () => {
  // risk: data accuracy — every new key is stored under the documented dotted name.
  it('stores each lifecycle setting under its storage.agentLifecycle / storage.lowDisk key', () => {
    expect(VM_STORAGE_MAINTENANCE_SETTING_KEYS).toMatchObject({
      agentLifecycleEnabled:        'storage.agentLifecycle.enabled',
      depsIdleMinutes:              'storage.agentLifecycle.depsIdleMinutes',
      parkedSaveAfterMinutes:       'storage.agentLifecycle.parkedSaveAfterMinutes',
      stoppedRemoveMinutes:         'storage.agentLifecycle.stoppedRemoveMinutes',
      lowDiskTriggerFreeGb:         'storage.lowDisk.triggerFreeGb',
      lowDiskTargetFreeGb:          'storage.lowDisk.targetFreeGb',
      agentContainerRetentionHours: 'storage.dockerPrune.agentContainerRetentionHours',
    });
  });

  // risk: business rule — approved defaults (15 min, parked 60 min, finished 1 h, stopped 5 min, 10 GB, 15 GB).
  it('defaults to deps 15 min, parked 60 min, finished 1 h, stopped 5 min, low disk 10 GB -> 15 GB', () => {
    expect(VM_STORAGE_MAINTENANCE_DEFAULTS).toMatchObject({
      agentLifecycleEnabled:        true,
      depsIdleMinutes:              15,
      parkedSaveAfterMinutes:       60,
      agentContainerRetentionHours: 1,
      stoppedRemoveMinutes:         5,
      lowDiskTriggerFreeGb:         10,
      lowDiskTargetFreeGb:          15,
    });
  });

  // risk: data accuracy — getters convert to the units the pruner and reclaimer use.
  it('converts the defaults to milliseconds and bytes', () => {
    const settings = VmStorageMaintenanceSettings.defaults();

    expect(settings.agentLifecycleEnabled).toBe(true);
    expect(settings.depsIdleMs).toBe(15 * MINUTE_MS);
    expect(settings.parkedSaveAfterMs).toBe(60 * MINUTE_MS);
    expect(settings.agentContainerRetentionMs).toBe(HOUR_MS);
    expect(settings.stoppedRemoveMs).toBe(5 * MINUTE_MS);
    expect(settings.lowDiskTriggerFreeBytes).toBe(10 * GIB);
    expect(settings.lowDiskTargetFreeBytes).toBe(15 * GIB);
  });

  // risk: data accuracy — 1 hour remains a valid user-selected retention after changing the default.
  it('accepts 1 hour as a valid finished-container retention', () => {
    expect(VmStorageMaintenanceSettings.validatePatch({ agentContainerRetentionHours: 1 }))
      .toEqual({ agentContainerRetentionHours: 1 });
  });

  // risk: data loss — old defaults migrate, but the marker prevents repeat writes on subsequent reads.
  it.each([2, 24])('migrates a stored %s-hour legacy default to 1 hour exactly once', async(legacyHours) => {
    const retentionKey = VM_STORAGE_MAINTENANCE_SETTING_KEYS.agentContainerRetentionHours;
    const values = new Map<string, unknown>([[retentionKey, legacyHours]]);
    const writes: Array<{ property: string; value: unknown; cast: 'boolean' | 'number' }> = [];
    const store = new VmStorageMaintenanceSettingsStore({
      get: async(property, defaultValue) => values.has(property) ? values.get(property) : defaultValue,
      set: async(property, value, cast) => { writes.push({ property, value, cast }); values.set(property, value); },
    });

    expect((await store.read()).agentContainerRetentionMs).toBe(HOUR_MS);
    expect(values.get(retentionKey)).toBe(1);
    expect(values.get(RETENTION_MIGRATION_MARKER_KEY)).toBe(true);
    expect(writes).toEqual([
      { property: retentionKey, value: 1, cast: 'number' },
      { property: RETENTION_MIGRATION_MARKER_KEY, value: true, cast: 'boolean' },
    ]);

    expect((await store.read()).agentContainerRetentionMs).toBe(HOUR_MS);
    expect(writes).toHaveLength(2);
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

  // risk: data accuracy — stored dotted values (strings from the settings table) are honoured and converted.
  it('reads user values from the dotted keys and converts them', () => {
    const settings = VmStorageMaintenanceSettings.fromStored({
      depsIdleMinutes:              '30',
      parkedSaveAfterMinutes:       90,
      stoppedRemoveMinutes:         0,
      agentContainerRetentionHours: 0.5,
      lowDiskTriggerFreeGb:         '20',
      lowDiskTargetFreeGb:          25.5,
    });

    expect(settings.depsIdleMs).toBe(30 * MINUTE_MS);
    expect(settings.parkedSaveAfterMs).toBe(90 * MINUTE_MS);
    expect(settings.stoppedRemoveMs).toBe(0);
    expect(settings.agentContainerRetentionMs).toBe(30 * MINUTE_MS);
    expect(settings.lowDiskTriggerFreeBytes).toBe(20 * GIB);
    expect(settings.lowDiskTargetFreeBytes).toBe(Math.round(25.5 * GIB));
  });

  // risk: policy — a corrupt stored value must not shrink a timer to zero; it falls back to the default.
  it('falls back to the default for out-of-range or junk stored values', () => {
    const settings = VmStorageMaintenanceSettings.fromStored({
      depsIdleMinutes:        0,
      parkedSaveAfterMinutes: 1,
      stoppedRemoveMinutes:   -5,
      lowDiskTriggerFreeGb:   'lots',
      lowDiskTargetFreeGb:    0,
      agentLifecycleEnabled:  'maybe',
    });

    expect(settings.depsIdleMs).toBe(15 * MINUTE_MS);
    expect(settings.parkedSaveAfterMs).toBe(60 * MINUTE_MS);
    expect(settings.stoppedRemoveMs).toBe(5 * MINUTE_MS);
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

  // risk: data accuracy — the pruner receives the converted lifecycle timers, with finished = retention.
  it('hands the pruner the lifecycle timers in ms and bytes', async() => {
    const reader = new AgentContainerPruneSettingsReader({
      read: async() => VmStorageMaintenanceSettings.fromStored({ parkedSaveAfterMinutes: 45, agentContainerRetentionHours: 3 }),
    });

    const view = await reader.read();

    expect(view.retentionMs).toBe(3 * HOUR_MS);
    expect(view.lifecycle).toEqual({
      enabled:                 true,
      parkedSaveAfterMs:       45 * MINUTE_MS,
      finishedRetentionMs:     3 * HOUR_MS,
      stoppedRemoveMs:         5 * MINUTE_MS,
      lowDiskTriggerFreeBytes: 10 * GIB,
      lowDiskTargetFreeBytes:  15 * GIB,
    });
  });
});
