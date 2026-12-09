// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import type { DataDiskHealthStatus } from '@pkg/backend/sullaRuntime/DataDiskHealthService';
import type { StorageRetentionDiskSnapshot } from './StorageRetentionContracts';

/** Converts only validated guest data-disk telemetry into the engine's pressure snapshot. */
export class StorageRetentionDiskHealthReader {
  constructor(private readonly readHealth: () => Promise<DataDiskHealthStatus>) {}

  async read(): Promise<StorageRetentionDiskSnapshot> {
    try {
      const status = await this.readHealth();
      if ((status.state !== 'ok' && status.state !== 'warning')
        || !this.nonNegativeSafeInteger(status.totalBytes) || status.totalBytes === 0
        || !this.nonNegativeSafeInteger(status.freeBytes) || status.freeBytes > status.totalBytes) return this.unknown();
      return {
        status: 'measured',
        totalBytes: status.totalBytes,
        freeBytes: status.freeBytes,
        usedPercent: (status.totalBytes - status.freeBytes) / status.totalBytes * 100,
      };
    } catch {
      return this.unknown();
    }
  }

  unknown(): StorageRetentionDiskSnapshot {
    return { status: 'unknown', totalBytes: null, freeBytes: null, usedPercent: null };
  }

  private nonNegativeSafeInteger(value: unknown): value is number {
    return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
  }
}
