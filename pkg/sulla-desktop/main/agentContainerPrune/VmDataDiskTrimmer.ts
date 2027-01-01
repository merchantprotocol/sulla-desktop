// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Praxeic Inc.
// SPDX-License-Identifier: GPL-2.0-or-later

import { DATA_DISK_MOUNT_PATH } from '@pkg/backend/sullaRuntime/DataDiskHealthService';

import type { GuestRuntimeCommandPort } from './AgentContainerPruneDiskUsageProbe';

export const DEFAULT_VM_DATA_DISK_TRIM_INTERVAL_MS = 15 * 60 * 1_000;
export const VM_DATA_DISK_TRIM_PRESSURE_COOLDOWN_MS = 2 * 60 * 1_000;
export const VM_DATA_DISK_TRIM_TIMEOUT_MS = 30 * 1_000;

export interface VmDataDiskTrimOptions {
  dryRun?: boolean;
  lowDisk?: boolean;
  force?: boolean;
}

export interface VmDataDiskTrimResult {
  attempted: boolean;
  ran: boolean;
  skippedReason?: string;
  durationMs?: number;
  error?: string;
}

export interface VmDataDiskTrimmerPort {
  trim(options?: VmDataDiskTrimOptions): Promise<VmDataDiskTrimResult>;
}

export interface VmDataDiskTrimmerLogger {
  warn(message: string): void;
}

export interface VmDataDiskTrimmerConfig {
  minIntervalMs?: number;
  pressureCooldownMs?: number;
  timeoutMs?: number;
  now?: () => number;
}

/** Best-effort trim of the one Sulla VM data disk, guarded against overlap and excessive repeats. */
export class VmDataDiskTrimmer implements VmDataDiskTrimmerPort {
  private readonly minIntervalMs: number;
  private readonly pressureCooldownMs: number;
  private readonly timeoutMs: number;
  private readonly now: () => number;
  private lastAttemptAt: number | undefined;
  private inFlight = false;

  constructor(
    private readonly guest: GuestRuntimeCommandPort,
    private readonly logger: VmDataDiskTrimmerLogger,
    config: VmDataDiskTrimmerConfig = {},
  ) {
    this.minIntervalMs = this.nonNegativeInterval(config.minIntervalMs, DEFAULT_VM_DATA_DISK_TRIM_INTERVAL_MS);
    this.pressureCooldownMs = this.nonNegativeInterval(config.pressureCooldownMs, VM_DATA_DISK_TRIM_PRESSURE_COOLDOWN_MS);
    this.timeoutMs = this.nonNegativeInterval(config.timeoutMs, VM_DATA_DISK_TRIM_TIMEOUT_MS);
    this.now = config.now ?? Date.now;
  }

  async trim(options: VmDataDiskTrimOptions = {}): Promise<VmDataDiskTrimResult> {
    if (options.dryRun) return { attempted: false, ran: false, skippedReason: 'dry-run' };
    if (this.inFlight) return { attempted: false, ran: false, skippedReason: 'in-flight' };

    let startedAt: number;
    try {
      startedAt = this.now();
    } catch (error) {
      return this.failedBeforeAttempt(error);
    }

    const cooldownMs = options.lowDisk
      ? Math.min(this.pressureCooldownMs, this.minIntervalMs)
      : this.minIntervalMs;
    if (!options.force && this.lastAttemptAt !== undefined && startedAt - this.lastAttemptAt < cooldownMs) {
      return { attempted: false, ran: false, skippedReason: 'throttled' };
    }

    this.inFlight = true;
    this.lastAttemptAt = startedAt;
    try {
      // The path is deliberately not an argument: it can only ever target the fixed VM data mount.
      await this.guest.run(['fstrim', DATA_DISK_MOUNT_PATH], this.timeoutMs);
      return { attempted: true, ran: true, durationMs: this.durationSince(startedAt) };
    } catch (error) {
      const message = this.errorText(error);
      this.warn(`VM data-disk fstrim failed: ${ message }`);
      return { attempted: true, ran: false, durationMs: this.durationSince(startedAt), error: message };
    } finally {
      this.inFlight = false;
    }
  }

  private nonNegativeInterval(value: number | undefined, fallback: number): number {
    return value !== undefined && Number.isFinite(value) && value >= 0 ? value : fallback;
  }

  private durationSince(startedAt: number): number | undefined {
    try {
      return Math.max(0, this.now() - startedAt);
    } catch {
      return undefined;
    }
  }

  private failedBeforeAttempt(error: unknown): VmDataDiskTrimResult {
    const message = this.errorText(error);
    this.warn(`VM data-disk fstrim could not read the clock: ${ message }`);
    return { attempted: false, ran: false, error: message };
  }

  private errorText(error: unknown): string {
    return String(error).replace(/[\r\n\t]/g, ' ').slice(0, 300);
  }

  private warn(message: string): void {
    try {
      this.logger.warn(message);
    } catch {
      // Logging must never turn this best-effort maintenance step into a prune failure.
    }
  }
}
