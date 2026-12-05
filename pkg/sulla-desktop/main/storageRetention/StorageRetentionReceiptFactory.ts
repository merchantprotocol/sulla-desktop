// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import {
  STORAGE_RETENTION_CATEGORIES,
  type StorageRetentionCategory,
  type StorageRetentionCategoryPolicy,
  type StorageRetentionDiskSnapshot,
  type StorageRetentionPressureTier,
  type StorageRetentionRunReceipt,
  type StorageRetentionTrigger,
} from './StorageRetentionContracts';
import { StorageRetentionAdapterRegistry } from './StorageRetentionAdapterRegistry';
import { StorageRetentionPressureController } from './StorageRetentionPressureController';
import { StorageRetentionDiskHealthReader } from './StorageRetentionDiskHealthReader';

/** Creates path-free failure/overlap receipts and makes missing source status explicit. */
export class StorageRetentionReceiptFactory {
  constructor(
    private readonly now: () => Date,
    private readonly randomId: () => string,
    private readonly pressure: StorageRetentionPressureController,
    private readonly adapters: StorageRetentionAdapterRegistry,
    private readonly diskHealth: StorageRetentionDiskHealthReader,
  ) {}

  failed(
    trigger: StorageRetentionTrigger,
    startedAt: string,
    disk: StorageRetentionDiskSnapshot,
    failureCode: string,
    pressureTier: StorageRetentionPressureTier = this.pressure.current(),
  ): StorageRetentionRunReceipt {
    return {
      runId: this.randomId(),
      trigger,
      startedAt,
      finishedAt: this.now().toISOString(),
      status: 'failed',
      pressureTier,
      disk,
      categories: {},
      fairnessCursor: null,
      adapterCursors: {},
      cleanupSummary: [],
      failureCode,
    };
  }

  overlap(trigger: StorageRetentionTrigger): StorageRetentionRunReceipt {
    const now = this.now().toISOString();
    return {
      runId: this.randomId(),
      trigger,
      startedAt: now,
      finishedAt: now,
      status: 'skipped-overlap',
      pressureTier: this.pressure.current(),
      disk: this.diskHealth.unknown(),
      categories: {},
      fairnessCursor: null,
      adapterCursors: {},
      cleanupSummary: [],
    };
  }

  markUnavailableCategories(
    receipt: StorageRetentionRunReceipt,
    policies: Record<StorageRetentionCategory, StorageRetentionCategoryPolicy>,
  ): boolean {
    let incomplete = false;
    for (const category of STORAGE_RETENTION_CATEGORIES) {
      if (this.adapters.has(category)) continue;
      receipt.categories[category] = {
        status: 'unknown',
        blockerCode: category === 'postgres' ? 'postgres-aggregate-usage-unavailable' : 'category-adapter-unavailable',
        cleanupStatus: policies[category].automatic ? 'skipped' : 'not-requested',
      };
      incomplete = true;
    }
    return incomplete;
  }
}
