// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import { performance } from 'node:perf_hooks';
import { setTimeout as delay } from 'node:timers/promises';

import type { AgentTranscriptRepositoryPort } from '../database/models/AgentTranscriptRepository';
import { AgentTranscriptStoragePolicy } from './AgentTranscriptStoragePolicy';
import type { TranscriptDiskPressureMode } from './AgentTranscriptDiskSpaceGuard';

export interface TranscriptRetentionLogger {
  info?(message: string, ...args: unknown[]): void;
  warn(message: string, ...args: unknown[]): void;
}

export interface TranscriptRetentionRunClock {
  now(): number;
}

/** Drains age-eligible rows in short transactions and yields to concurrent writers. */
export class AgentTranscriptRetentionService {
  private static readonly MAX_RUN_MS = 15_000;
  private static readonly BETWEEN_BATCH_YIELD_MS = 25;
  private static readonly STORAGE_RECONCILIATION_INTERVAL_RUNS = 10;

  private retentionRunCount = 0;

  constructor(
    private readonly repository: Pick<AgentTranscriptRepositoryPort, 'pruneOldest' | 'getStorageStats'>,
    private readonly policy: AgentTranscriptStoragePolicy,
    private readonly logger: TranscriptRetentionLogger,
    private readonly runClock: TranscriptRetentionRunClock = { now: () => performance.now() },
    private readonly yieldBetweenBatches: (milliseconds: number) => Promise<void> = delay,
  ) {}

  async runOnce(pressure: TranscriptDiskPressureMode = 'normal'): Promise<{ deletedRows: number; liveBytes: number; tableBytes: number }> {
    const retentionAgeDays = pressure === 'emergency' || pressure === 'critical'
      ? AgentTranscriptStoragePolicy.EMERGENCY_RETENTION_AGE_DAYS
      : AgentTranscriptStoragePolicy.NORMAL_RETENTION_AGE_DAYS;
    const startedAt = this.runClock.now();
    const deadline = startedAt + AgentTranscriptRetentionService.MAX_RUN_MS;
    let deletedRows = 0;
    let deletedBytes = 0;
    let batchCount = 0;
    let budgetYielded = false;
    let hasMoreEligibleRows = false;
    let reconcileLiveBytes = this.retentionRunCount % AgentTranscriptRetentionService.STORAGE_RECONCILIATION_INTERVAL_RUNS === 0;

    while (this.runClock.now() < deadline) {
      const result = await this.repository.pruneOldest({
        retentionAgeDays,
        limit: this.policy.retentionBatchSize,
        // Reconcile once per sweep, not once per bounded delete batch.
        reconcileLiveBytes,
      });
      reconcileLiveBytes = false;
      batchCount += 1;
      deletedRows += result.deletedRows;
      deletedBytes += result.deletedBytes;
      hasMoreEligibleRows = result.deletedRows === this.policy.retentionBatchSize;
      if (!hasMoreEligibleRows) break;

      if (this.runClock.now() >= deadline) {
        budgetYielded = true;
        break;
      }
      await this.yieldBetweenBatches(AgentTranscriptRetentionService.BETWEEN_BATCH_YIELD_MS);
    }

    if (hasMoreEligibleRows && this.runClock.now() >= deadline) budgetYielded = true;
    const size = await this.repository.getStorageStats();
    this.retentionRunCount += 1;
    this.logger.info?.(
      `[AgentTranscriptStorage] retention_days=${ retentionAgeDays } batches=${ batchCount } table_bytes=${ size.tableBytes } live_bytes=${ size.liveBytes } rows=${ size.rowCount } deleted=${ deletedRows } postgres_reusable_bytes=${ deletedBytes } physical_vm_bytes_returned=0 budget_yielded=${ budgetYielded}`,
    );
    return { deletedRows, liveBytes: size.liveBytes, tableBytes: size.tableBytes };
  }
}
