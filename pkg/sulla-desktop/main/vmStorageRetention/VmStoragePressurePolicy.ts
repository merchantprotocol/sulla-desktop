// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import type { VmStorageMaintenanceSettings } from './VmStorageMaintenanceSettings';

export type VmStoragePressureTier = 'normal' | 'tier80' | 'tier90' | 'tier95';

export interface VmStoragePressureDiskReading {
  status: 'measured' | 'unknown';
  totalBytes: number | null;
  freeBytes: number | null;
  /** Source timestamp; accepted only when fresh, not future-dated, and strictly newer than the last accepted observation. */
  observedAtMs: number;
  absoluteLowDiskMode?: boolean;
}

export interface VmStoragePressureSource {
  read(): Promise<VmStoragePressureDiskReading>;
}

export interface VmStoragePressureAssessment {
  status: 'measured' | 'unknown';
  tier: VmStoragePressureTier;
  totalBytes: number | null;
  freeBytes: number | null;
  usedPercent: number | null;
  observedAtMs: number | null;
  sampledAtMs: number;
  absoluteLowDiskMode?: boolean;
}

/** Stateful hysteresis and recovery policy for measured VM storage pressure. */
export class VmStoragePressurePolicy {
  private tier: VmStoragePressureTier = 'normal';
  private lastSampleAtMs?: number;
  private lastObservedAtMs?: number;
  private recoverySamples = 0;
  private assessment: VmStoragePressureAssessment = {
    status: 'unknown',
    tier: 'normal',
    totalBytes: null,
    freeBytes: null,
    usedPercent: null,
    observedAtMs: null,
    sampledAtMs: 0,
  };

  /** Whether an injected source should be sampled at the supplied clock time. */
  isSampleDue(settings: VmStorageMaintenanceSettings, nowMs: number): boolean {
    return this.lastSampleAtMs === undefined || nowMs >= this.lastSampleAtMs + settings.pressureSampleIntervalMs;
  }

  /** Next sample deadline, or now when the policy has not sampled yet. */
  nextSampleAtMs(settings: VmStorageMaintenanceSettings, nowMs: number): number {
    return this.lastSampleAtMs === undefined ? nowMs : this.lastSampleAtMs + settings.pressureSampleIntervalMs;
  }

  /** A pressure reading is stateful only when it is valid and measured. */
  observe(reading: VmStoragePressureDiskReading, settings: VmStorageMaintenanceSettings, sampledAtMs: number): VmStoragePressureAssessment {
    if (!this.isSampleDue(settings, sampledAtMs)) return this.snapshot();
    this.lastSampleAtMs = sampledAtMs;
    const measured = this.measuredReading(reading, settings, sampledAtMs);
    if (!measured || (this.lastObservedAtMs !== undefined && measured.observedAtMs <= this.lastObservedAtMs)) {
      return this.observeUnknown(reading, sampledAtMs);
    }
    this.lastObservedAtMs = measured.observedAtMs;

    const desiredTier = this.tierForReading(measured, settings);
    if (this.severity(desiredTier) > this.severity(this.tier)) {
      this.tier = desiredTier;
      this.recoverySamples = 0;
    } else if (this.severity(desiredTier) < this.severity(this.tier)) {
      if (this.isBelowHysteresis(this.tier, measured, settings)) {
        this.recoverySamples += 1;
        if (this.recoverySamples >= settings.values.pressureRecoverySamples) {
          this.tier = desiredTier;
          this.recoverySamples = 0;
        }
      } else {
        this.recoverySamples = 0;
      }
    } else {
      this.recoverySamples = 0;
    }

    this.assessment = {
      status: 'measured',
      tier: this.tier,
      totalBytes: measured.totalBytes,
      freeBytes: measured.freeBytes,
      usedPercent: measured.usedPercent,
      observedAtMs: measured.observedAtMs,
      sampledAtMs,
      ...(measured.absoluteLowDiskMode === undefined ? {} : { absoluteLowDiskMode: measured.absoluteLowDiskMode }),
    };
    return this.snapshot();
  }

  /**
   * Low disk = any pressure tier (tier80 or worse: used >= its percent or free
   * <= its GiB floor) or the source's absolute low-disk mode. Heavy cleanup must
   * not wait out the startup grace while this holds.
   */
  isLowDisk(): boolean {
    return this.tier !== 'normal' || this.assessment.absoluteLowDiskMode === true;
  }

  /** The current pressure state is exposed as a copy for a runner/task context. */
  snapshot(): VmStoragePressureAssessment {
    return { ...this.assessment, tier: this.tier };
  }

  /** Discard stale state when maintenance is disabled or its scheduler stops. */
  reset(): void {
    this.tier = 'normal';
    this.lastSampleAtMs = undefined;
    this.lastObservedAtMs = undefined;
    this.recoverySamples = 0;
    this.assessment = {
      status: 'unknown',
      tier: 'normal',
      totalBytes: null,
      freeBytes: null,
      usedPercent: null,
      observedAtMs: null,
      sampledAtMs: 0,
    };
  }

  private measuredReading(
    reading: VmStoragePressureDiskReading,
    settings: VmStorageMaintenanceSettings,
    sampledAtMs: number,
  ): {
    totalBytes: number;
    freeBytes: number;
    usedPercent: number;
    observedAtMs: number;
    absoluteLowDiskMode?: boolean;
  } | undefined {
    if (!reading || reading.status !== 'measured') return undefined;
    const { totalBytes, freeBytes, observedAtMs } = reading;
    if (typeof totalBytes !== 'number' || typeof freeBytes !== 'number' || typeof observedAtMs !== 'number') return undefined;
    if (!Number.isFinite(totalBytes) || !Number.isFinite(freeBytes) || !Number.isFinite(observedAtMs)) return undefined;
    if (totalBytes === null || freeBytes === null || totalBytes <= 0 || freeBytes < 0 || freeBytes > totalBytes) return undefined;
    if (observedAtMs > sampledAtMs || sampledAtMs - observedAtMs > settings.pressureSampleIntervalMs) return undefined;
    return {
      totalBytes,
      freeBytes,
      usedPercent: ((totalBytes - freeBytes) / totalBytes) * 100,
      observedAtMs,
      ...(reading.absoluteLowDiskMode === undefined ? {} : { absoluteLowDiskMode: reading.absoluteLowDiskMode }),
    };
  }

  private observeUnknown(reading: VmStoragePressureDiskReading, sampledAtMs: number): VmStoragePressureAssessment {
    this.recoverySamples = 0;
    this.assessment = {
      status: 'unknown',
      tier: this.tier,
      totalBytes: null,
      freeBytes: null,
      usedPercent: null,
      observedAtMs: typeof reading?.observedAtMs === 'number' && Number.isFinite(reading.observedAtMs) ? reading.observedAtMs : null,
      sampledAtMs,
      ...(reading?.absoluteLowDiskMode === undefined ? {} : { absoluteLowDiskMode: reading.absoluteLowDiskMode }),
    };
    return this.snapshot();
  }

  private tierForReading(
    reading: { totalBytes: number; freeBytes: number; usedPercent: number; absoluteLowDiskMode?: boolean },
    settings: VmStorageMaintenanceSettings,
  ): VmStoragePressureTier {
    if (reading.absoluteLowDiskMode) return 'tier95';
    for (const tier of ['tier95', 'tier90', 'tier80'] as const) {
      const threshold = settings.pressureThreshold(tier);
      if (reading.usedPercent >= threshold.usedPercent || reading.freeBytes <= threshold.freeBytes) return tier;
    }
    return 'normal';
  }

  private isBelowHysteresis(
    currentTier: VmStoragePressureTier,
    reading: { totalBytes: number; freeBytes: number; usedPercent: number },
    settings: VmStorageMaintenanceSettings,
  ): boolean {
    if (currentTier === 'normal') return true;
    const threshold = settings.pressureThreshold(currentTier);
    const hysteresisBytes = settings.pressureHysteresisBytes;
    const hysteresisPercent = hysteresisBytes / reading.totalBytes * 100;
    return reading.usedPercent < threshold.usedPercent - hysteresisPercent
      && reading.freeBytes > threshold.freeBytes + hysteresisBytes;
  }

  private severity(tier: VmStoragePressureTier): number {
    switch (tier) {
      case 'tier95': return 3;
      case 'tier90': return 2;
      case 'tier80': return 1;
      case 'normal': return 0;
    }
  }
}
