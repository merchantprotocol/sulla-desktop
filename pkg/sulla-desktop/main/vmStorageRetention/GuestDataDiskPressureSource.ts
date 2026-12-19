// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import { DATA_DISK_MOUNT_PATH, DataDiskHealthParser } from '@pkg/backend/sullaRuntime/DataDiskHealthService';

import type { VmStoragePressureDiskReading, VmStoragePressureSource } from './VmStoragePressurePolicy';
import type { VmGuestCommandPort } from './VmStorageRetentionTypes';

/**
 * Measures the VM data disk (agents, Docker, worktrees) for the maintenance
 * scheduler's pressure tiers. Any failure is reported as `unknown`, which never
 * escalates a tier and never invents a healthy reading.
 */
export class GuestDataDiskPressureSource implements VmStoragePressureSource {
  static readonly COMMAND_TIMEOUT_MS = 15_000;

  constructor(
    private readonly guest: VmGuestCommandPort,
    private readonly now: () => number = Date.now,
    private readonly parser: Pick<DataDiskHealthParser, 'parseDfOutput'> = new DataDiskHealthParser(),
    private readonly mountPath: string = DATA_DISK_MOUNT_PATH,
  ) {}

  async read(): Promise<VmStoragePressureDiskReading> {
    try {
      const output = await this.guest.run(['df', '-P', '-k', this.mountPath], { timeoutMs: GuestDataDiskPressureSource.COMMAND_TIMEOUT_MS });
      const status = this.parser.parseDfOutput(output, this.mountPath);
      if (status.state === 'unknown' || status.totalBytes === null || status.freeBytes === null) return this.unknown();
      return { status: 'measured', totalBytes: status.totalBytes, freeBytes: status.freeBytes, observedAtMs: this.now() };
    } catch {
      return this.unknown();
    }
  }

  private unknown(): VmStoragePressureDiskReading {
    return { status: 'unknown', totalBytes: null, freeBytes: null, observedAtMs: this.now() };
  }
}
