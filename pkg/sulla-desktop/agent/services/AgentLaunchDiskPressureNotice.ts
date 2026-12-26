// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import { DATA_DISK_MOUNT_PATH, DataDiskHealthParser } from '@pkg/backend/sullaRuntime/DataDiskHealthService';

const DISK_PROBE_TIMEOUT_MS = 10_000;
const CLEANUP_KICK_COOLDOWN_MS = 10 * 60 * 1_000;

export interface AgentLaunchDiskPressureNoticeOptions {
  execGuest:    (args: string[], signal: AbortSignal) => Promise<string>;
  warn:         (message: string) => void;
  kickCleanup?: () => Promise<unknown>;
  now?:         () => number;
}

/**
 * Notices low VM data-disk space at agent launch without ever holding the
 * launch: the probe runs in the background, logs one warning when the disk is
 * low, and may kick the existing storage-retention pass (rate limited).
 */
export class AgentLaunchDiskPressureNotice {
  private readonly parser = new DataDiskHealthParser();
  private readonly now: () => number;
  private lastCleanupKickAt = Number.NEGATIVE_INFINITY;

  constructor(private readonly options: AgentLaunchDiskPressureNoticeOptions) {
    this.now = options.now ?? Date.now;
  }

  /** Fire-and-forget: returns immediately; the probe never blocks or fails a launch. */
  notice(): void {
    void this.check().catch(() => undefined);
  }

  /** Exposed for callers that want to await the background check (e.g. specs). */
  async check(): Promise<void> {
    let output: string;
    try {
      output = await this.options.execGuest(['df', '-P', '-k', DATA_DISK_MOUNT_PATH], AbortSignal.timeout(DISK_PROBE_TIMEOUT_MS));
    } catch {
      return;
    }
    const status = this.parser.parseDfOutput(output);
    if (status.state !== 'warning' || status.freeBytes === null) return;

    const freeGb = Math.floor(status.freeBytes / 100_000_000) / 10;
    this.options.warn(`Low VM data disk at agent launch (${ freeGb.toFixed(1) } GB free); launching anyway`);
    this.kickCleanup();
  }

  private kickCleanup(): void {
    if (!this.options.kickCleanup) return;
    const nowMs = this.now();
    if (nowMs - this.lastCleanupKickAt < CLEANUP_KICK_COOLDOWN_MS) return;
    this.lastCleanupKickAt = nowMs;
    void this.options.kickCleanup().catch(() => undefined);
  }
}
