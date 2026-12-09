// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import fs from 'node:fs/promises';
import path from 'node:path';

import type { AgentTranscriptIngestor, TranscriptLogger } from './AgentTranscriptIngestor';

export interface AgentTranscriptBackfillCounts {
  files: number;
  lines: number;
  inserted: number;
  skipped: number;
  malformed: number;
  errors: number;
}

export class AgentTranscriptBackfillService {
  constructor(
    private readonly logsDir: string,
    private readonly ingestor: AgentTranscriptIngestor,
    private readonly logger: TranscriptLogger,
    private readonly clock: { now(): Date },
  ) {}

  async backfill(days = 30): Promise<AgentTranscriptBackfillCounts> {
    const windowDays = Number.isFinite(days) && days > 0 ? Math.floor(days) : 30;
    const cutoffMs = this.clock.now().getTime() - windowDays * 24 * 60 * 60 * 1000;
    return this.scan(cutoffMs);
  }

  async scanAll(): Promise<AgentTranscriptBackfillCounts> {
    return this.scan(Number.NEGATIVE_INFINITY);
  }

  private async scan(cutoffMs: number): Promise<AgentTranscriptBackfillCounts> {
    const counts: AgentTranscriptBackfillCounts = {
      files: 0, lines: 0, inserted: 0, skipped: 0, malformed: 0, errors: 0,
    };
    let entries: import('node:fs').Dirent[];
    try {
      entries = await fs.readdir(this.logsDir, { withFileTypes: true });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return counts;
      throw error;
    }

    const transcriptFiles = entries
      .filter(entry => entry.isFile() && /^conv_.+\.jsonl$/.test(entry.name))
      .map(entry => path.join(this.logsDir, entry.name))
      .sort((left, right) => left.localeCompare(right));

    for (const logFile of transcriptFiles) {
      try {
        const stat = await fs.stat(logFile);
        if (stat.mtimeMs < cutoffMs) continue;
        counts.files += 1;
        const threadId = path.basename(logFile).slice('conv_'.length, -'.jsonl'.length);
        let hasMore: boolean;
        do {
          const drained = await this.ingestor.drainThread(threadId, logFile);
          counts.lines += drained.lines;
          counts.inserted += drained.inserted;
          counts.skipped += drained.skipped;
          counts.malformed += drained.malformed;
          hasMore = drained.hasMore;
        } while (hasMore);
      } catch (error) {
        counts.errors += 1;
        const errorName = error instanceof Error ? error.name : 'UnknownError';
        this.logger.error(`[AgentTranscriptBackfill] Failed to drain transcript file (${ errorName })`);
      }
    }
    return counts;
  }
}
