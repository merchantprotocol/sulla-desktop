// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import type { AgentTranscriptRepositoryPort } from '../database/models/AgentTranscriptRepository';
import type { AgentTranscriptStoragePolicy } from './AgentTranscriptStoragePolicy';

export interface TranscriptRetentionLogger {
  info?(message: string, ...args: unknown[]): void;
}

export interface TranscriptRetentionClock {
  now(): Date;
}

/** Deletes old/over-budget transcript rows in bounded batches and reports physical table growth. */
export class AgentTranscriptRetentionService {
  constructor(
    private readonly repository: Pick<AgentTranscriptRepositoryPort, 'pruneOldest' | 'getStorageStats'>,
    private readonly policy: AgentTranscriptStoragePolicy,
    private readonly logger: TranscriptRetentionLogger,
    private readonly clock: TranscriptRetentionClock,
  ) {}

  async runOnce(): Promise<{ deletedRows: number; liveBytes: number; tableBytes: number }> {
    const cutoff = new Date(this.clock.now().getTime() - this.policy.retentionAgeDays * 24 * 60 * 60 * 1000);
    const result = await this.repository.pruneOldest({
      olderThan: cutoff.toISOString(),
      maxLiveBytes: this.policy.maxStorageBytes,
      limit: this.policy.retentionBatchSize,
    });
    const size = await this.repository.getStorageStats();
    this.logger.info?.(`[AgentTranscriptStorage] table_bytes=${ size.tableBytes } live_bytes=${ size.liveBytes } rows=${ size.rowCount } deleted=${ result.deletedRows }`);
    return { deletedRows: result.deletedRows, liveBytes: size.liveBytes, tableBytes: size.tableBytes };
  }
}
