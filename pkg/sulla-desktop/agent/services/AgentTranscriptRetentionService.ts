// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import type { AgentTranscriptRepositoryPort } from '../database/models/AgentTranscriptRepository';
import type { AgentTranscriptStoragePolicy } from './AgentTranscriptStoragePolicy';

export interface TranscriptRetentionLogger {
  info?(message: string, ...args: unknown[]): void;
  warn(message: string, ...args: unknown[]): void;
}

export interface TranscriptRetentionClock {
  now(): Date;
}

/** Deletes old/over-budget transcript rows in bounded batches and reports physical table growth. */
export class AgentTranscriptRetentionService {
  private retentionRunCount = 0;
  private protectedRowsOverCapWarned = false;

  private static readonly STORAGE_RECONCILIATION_INTERVAL_RUNS = 10;

  constructor(
    private readonly repository: Pick<AgentTranscriptRepositoryPort, 'pruneOldest' | 'getStorageStats'>,
    private readonly policy: AgentTranscriptStoragePolicy,
    private readonly logger: TranscriptRetentionLogger,
    private readonly clock: TranscriptRetentionClock,
  ) {}

  async runOnce(): Promise<{ deletedRows: number; liveBytes: number; tableBytes: number }> {
    const now = this.clock.now();
    const cutoff = new Date(now.getTime() - this.policy.retentionAgeDays * 24 * 60 * 60 * 1000);
    const result = await this.repository.pruneOldest({
      olderThan: cutoff.toISOString(),
      maxLiveBytes: this.policy.maxStorageBytes,
      limit: this.policy.retentionBatchSize,
      // The first sweep after startup, then every tenth sweep thereafter, correct out-of-band changes
      // without forcing a full table aggregate on every one-minute retention batch.
      reconcileLiveBytes: this.retentionRunCount % AgentTranscriptRetentionService.STORAGE_RECONCILIATION_INTERVAL_RUNS === 0,
    });
    const size = await this.repository.getStorageStats();
    this.retentionRunCount += 1;
    if (size.liveBytes > this.policy.maxStorageBytes && result.deletedRows === 0) {
      if (!this.protectedRowsOverCapWarned) {
        this.logger.warn(`[AgentTranscriptStorage] live storage remains above the ${ this.policy.maxStorageBytes } byte cap; rows from the most recent 7 days are protected`);
        this.protectedRowsOverCapWarned = true;
      }
    } else if (size.liveBytes <= this.policy.maxStorageBytes) {
      this.protectedRowsOverCapWarned = false;
    }
    this.logger.info?.(`[AgentTranscriptStorage] table_bytes=${ size.tableBytes } live_bytes=${ size.liveBytes } rows=${ size.rowCount } deleted=${ result.deletedRows }`);
    return { deletedRows: result.deletedRows, liveBytes: size.liveBytes, tableBytes: size.tableBytes };
  }
}
