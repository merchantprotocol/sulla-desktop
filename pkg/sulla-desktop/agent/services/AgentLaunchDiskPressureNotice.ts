// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import { DATA_DISK_MOUNT_PATH, DataDiskHealthParser } from '@pkg/backend/sullaRuntime/DataDiskHealthService';

const DISK_PROBE_TIMEOUT_MS = 10_000;
const CLEANUP_KICK_COOLDOWN_MS = 10 * 60 * 1_000;
export const AGENT_CONTAINER_START_MIN_FREE_BYTES = 3 * 1024 ** 3;

export class AgentContainerDiskAdmissionError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'AgentContainerDiskAdmissionError';
  }
}

export interface AgentLaunchDiskPressureNoticeOptions {
  execGuest:    (args: string[], signal: AbortSignal) => Promise<string>;
  warn:         (message: string) => void;
  kickCleanup?: () => Promise<unknown>;
  now?:         () => number;
  startMinFreeBytes?: number;
}

/**
 * Uses the existing VM data-disk health/retention path to warn at launch and
 * refuse new container creation below a hard free-space floor.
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
    const belowAdmissionFloor = status.freeBytes < (this.options.startMinFreeBytes ?? AGENT_CONTAINER_START_MIN_FREE_BYTES);
    this.options.warn(belowAdmissionFloor
      ? `Low VM data disk at agent launch (${ freeGb.toFixed(1) } GB free); new agent container creation is blocked below ${(this.options.startMinFreeBytes ?? AGENT_CONTAINER_START_MIN_FREE_BYTES) / (1024 ** 3)} GiB.`
      : `Low VM data disk at agent launch (${ freeGb.toFixed(1) } GB free); existing storage cleanup was kicked.`);
    this.kickCleanup();
  }

  /** Awaited immediately before creating a new container; retained-container wakes remain allowed. */
  async assertNewContainerAllowed(): Promise<void> {
    let output: string;
    try {
      output = await this.options.execGuest(['df', '-P', '-k', DATA_DISK_MOUNT_PATH], AbortSignal.timeout(DISK_PROBE_TIMEOUT_MS));
    } catch (error) {
      const message = 'Cannot verify VM data-disk free space; refusing new agent container creation.';
      this.options.warn(message);
      this.kickCleanup();
      throw new AgentContainerDiskAdmissionError(`${ message } ${ (error as Error)?.message ?? String(error) }`);
    }
    const status = this.parser.parseDfOutput(output);
    if (status.freeBytes === null) {
      const message = 'VM data-disk free-space probe returned unknown; refusing new agent container creation.';
      this.options.warn(message);
      this.kickCleanup();
      throw new AgentContainerDiskAdmissionError(message);
    }
    const minimum = this.options.startMinFreeBytes ?? AGENT_CONTAINER_START_MIN_FREE_BYTES;
    if (status.freeBytes >= minimum) return;

    const freeGiB = (status.freeBytes / (1024 ** 3)).toFixed(2);
    const minimumGiB = (minimum / (1024 ** 3)).toFixed(2);
    const message = `Refused new agent container: VM data disk has ${ freeGiB } GiB free, below the ${ minimumGiB } GiB admission floor.`;
    this.options.warn(message);
    this.kickCleanup();
    throw new AgentContainerDiskAdmissionError(message);
  }

  private kickCleanup(): void {
    if (!this.options.kickCleanup) return;
    const nowMs = this.now();
    if (nowMs - this.lastCleanupKickAt < CLEANUP_KICK_COOLDOWN_MS) return;
    this.lastCleanupKickAt = nowMs;
    void this.options.kickCleanup().catch(() => undefined);
  }
}
