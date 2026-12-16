// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import type { AgentTranscriptJobTask, AgentTranscriptRepositoryPort } from '../database/models/AgentTranscriptRepository';

export interface TranscriptJobTaskLookup {
  findByThreadId(threadId: string): Promise<AgentTranscriptJobTask | null>;
}

export interface TranscriptLogger {
  warn(message: string, ...args: unknown[]): void;
  error(message: string, ...args: unknown[]): void;
  info?(message: string, ...args: unknown[]): void;
}

/** Finds the agent_job_tasks row a transcript thread belongs to; found rows are cached. */
export class RepositoryTranscriptJobTaskLookup implements TranscriptJobTaskLookup {
  private readonly cache = new Map<string, AgentTranscriptJobTask>();
  private readonly maxCacheEntries = 1000;

  constructor(private readonly repository: Pick<AgentTranscriptRepositoryPort, 'getJobTask'>) {}

  async findByThreadId(threadId: string): Promise<AgentTranscriptJobTask | null> {
    const cached = this.cache.get(threadId);
    if (cached) return cached;
    const result = await this.repository.getJobTask(threadId);
    // Nulls are intentionally not cached; a later-created agent_job_tasks row
    // must be picked up on the next transcript batch.
    if (result) {
      if (this.cache.size >= this.maxCacheEntries) {
        const oldestKey = this.cache.keys().next().value;
        if (oldestKey) this.cache.delete(oldestKey);
      }
      this.cache.set(threadId, result);
    }
    return result;
  }
}
