// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import type {
  StorageRetentionDiskSnapshot,
  StorageRetentionPressureTier,
  StorageRetentionRunReceipt,
} from './StorageRetentionContracts';

const PRESSURE_COOLDOWN_MS = 10 * 60 * 1000;
const PRESSURE_HYSTERESIS_BYTES = 2 * 1024 * 1024 * 1024;
const PRESSURE_RECOVERY_SAMPLES = 2;
const GiB = 1024 * 1024 * 1024;

const PRESSURE_THRESHOLDS = [
  { tier: '95' as const, usedPercent: 95, freeBytes: 3 * GiB },
  { tier: '90' as const, usedPercent: 90, freeBytes: 5 * GiB },
  { tier: '80' as const, usedPercent: 80, freeBytes: 10 * GiB },
];

export interface StorageRetentionPressureObservation {
  tier: StorageRetentionPressureTier;
  shouldSweep: boolean;
}

/** Converts guest `/mnt/data` measurements into 80/90/95 disk-pressure tiers with hysteresis. */
export class StorageRetentionPressureController {
  private currentTier: StorageRetentionPressureTier = 'normal';
  private lastSweepAt: number | undefined;
  private recoverySamples = 0;

  constructor(
    private readonly cooldownMs = PRESSURE_COOLDOWN_MS,
    private readonly hysteresisBytes = PRESSURE_HYSTERESIS_BYTES,
    private readonly recoverySamplesRequired = PRESSURE_RECOVERY_SAMPLES,
  ) {}

  restoreCooldown(lastRun: StorageRetentionRunReceipt | null): void {
    if (!lastRun || lastRun.pressureTier === 'normal') return;
    const timestamp = Date.parse(lastRun.finishedAt ?? lastRun.startedAt);
    if (Number.isFinite(timestamp)) this.lastSweepAt = Math.max(this.lastSweepAt ?? 0, timestamp);
  }

  observe(disk: StorageRetentionDiskSnapshot, nowMs: number): StorageRetentionPressureObservation {
    const rawTier = this.rawTier(disk);
    if (!rawTier) return { tier: this.currentTier, shouldSweep: false };

    if (this.level(rawTier) > this.level(this.currentTier)) {
      this.currentTier = rawTier;
      this.recoverySamples = 0;
    } else if (this.level(rawTier) < this.level(this.currentTier)) {
      if (this.hasRecoveryHeadroom(disk)) this.recoverySamples += 1;
      else this.recoverySamples = 0;
      if (this.recoverySamples >= this.recoverySamplesRequired) {
        this.currentTier = rawTier;
        this.recoverySamples = 0;
      }
    } else {
      this.recoverySamples = 0;
    }

    const cooldownComplete = this.lastSweepAt === undefined || nowMs - this.lastSweepAt >= this.cooldownMs;
    return { tier: this.currentTier, shouldSweep: this.currentTier !== 'normal' && cooldownComplete };
  }

  markSweep(nowMs: number): void {
    this.lastSweepAt = nowMs;
  }

  current(): StorageRetentionPressureTier {
    return this.currentTier;
  }

  private rawTier(disk: StorageRetentionDiskSnapshot): StorageRetentionPressureTier | undefined {
    if (disk.status !== 'measured' || disk.totalBytes === null || disk.totalBytes <= 0
      || disk.freeBytes === null || disk.freeBytes < 0 || disk.freeBytes > disk.totalBytes
      || disk.usedPercent === null || !Number.isFinite(disk.usedPercent)) return undefined;

    return PRESSURE_THRESHOLDS.find(threshold => disk.usedPercent! >= threshold.usedPercent || disk.freeBytes! < threshold.freeBytes)?.tier ?? 'normal';
  }

  private hasRecoveryHeadroom(disk: StorageRetentionDiskSnapshot): boolean {
    if (disk.status !== 'measured' || disk.freeBytes === null || disk.usedPercent === null) return false;
    const threshold = PRESSURE_THRESHOLDS.find(item => item.tier === this.currentTier);
    if (!threshold) return true;
    return disk.freeBytes >= threshold.freeBytes + this.hysteresisBytes && disk.usedPercent < threshold.usedPercent;
  }

  private level(tier: StorageRetentionPressureTier): number {
    return tier === '95' ? 3 : tier === '90' ? 2 : tier === '80' ? 1 : 0;
  }
}
