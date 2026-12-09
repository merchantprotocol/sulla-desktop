// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import { createHash } from 'node:crypto';

import type {
  AgentTranscriptJobTask,
  AgentTranscriptMessageInput,
  AgentTranscriptRepositoryPort,
} from '../database/models/AgentTranscriptRepository';
import type { TranscriptReadBatch } from './AgentTranscriptFileReader';
import { WalletProvenanceFilter } from './WalletProvenanceFilter';

export interface TranscriptJobTaskLookup {
  findByThreadId(threadId: string): Promise<AgentTranscriptJobTask | null>;
}

export interface TranscriptLogger {
  warn(message: string, ...args: unknown[]): void;
  error(message: string, ...args: unknown[]): void;
}

export interface TranscriptClock {
  now(): Date;
}

export interface TranscriptDrainSummary {
  lines: number;
  inserted: number;
  skipped: number;
  malformed: number;
  skippedWallet: number;
  hasMore: boolean;
}

export class AgentTranscriptIngestor {
  private readonly activeDrains = new Map<string, Promise<TranscriptDrainSummary>>();
  private readonly batchLines = 100;
  private readonly batchBytes = 1024 * 1024;
  private readonly maxBatchesPerDrain = 25;

  constructor(
    private readonly repository: AgentTranscriptRepositoryPort,
    private readonly fileReader: TranscriptReadBatchPort,
    private readonly jobTaskLookup: TranscriptJobTaskLookup,
    private readonly walletFilter: WalletProvenanceFilter,
    private readonly logger: TranscriptLogger,
    private readonly clock: TranscriptClock,
  ) {}

  async ingestNextBatch(threadId: string, logFile: string): Promise<TranscriptDrainSummary> {
    const cursor = await this.repository.getCursor(threadId);
    const cursorOffset = cursor?.byte_offset ?? 0;
    const firstRead = await this.fileReader.readBatch(logFile, cursorOffset, {
      maxLines: this.batchLines,
      maxBytes: this.batchBytes,
    });
    const forceReset = Boolean(cursor && (
      cursor.log_file !== logFile ||
      cursor.file_identity !== firstRead.fileIdentity ||
      firstRead.fileSize < cursorOffset
    ));
    const read = forceReset
      ? await this.fileReader.readBatch(logFile, 0, { maxLines: this.batchLines, maxBytes: this.batchBytes })
      : firstRead;

    if (forceReset) {
      this.logger.warn(`[AgentTranscriptIngestor] Transcript file changed or shrank; restarting from byte 0 (${ threadId })`);
    }

    const jobTask = await this.jobTaskLookup.findByThreadId(threadId);
    let agentId = (forceReset ? null : await this.repository.getLatestAgentId(threadId)) ?? jobTask?.agent_id ?? null;
    const messages: AgentTranscriptMessageInput[] = [];
    let malformed = 0;
    let skippedWallet = 0;
    for (const line of read.lines) {
      const parsed = this.parseLine(line.line);
      if (parsed.malformed) {
        if (this.walletFilter.shouldSkipMalformedLine(line.line)) {
          skippedWallet += 1;
          continue;
        }
        malformed += 1;
        this.logger.warn(`[AgentTranscriptIngestor] Stored malformed transcript line at byte ${ line.sourceOffset } (${ threadId })`);
        messages.push(this.toMessage(threadId, line.sourceOffset, line.line, {
          raw_line: line.line,
        }, 'malformed', jobTask, agentId));
        continue;
      }

      if (this.walletFilter.shouldSkip(parsed.event)) {
        skippedWallet += 1;
        continue;
      }
      const event = parsed.event && typeof parsed.event === 'object' && !Array.isArray(parsed.event)
        ? parsed.event as Record<string, unknown>
        : null;
      if (event?.type === 'graph_started' && typeof event.agentId === 'string') agentId = event.agentId;
      messages.push(this.toMessage(threadId, line.sourceOffset, line.line, parsed.event, null, jobTask, agentId));
    }

    let inserted: number;
    try {
      inserted = await this.repository.appendBatch({
        threadId,
        logFile,
        fileIdentity: read.fileIdentity,
        nextOffset: read.nextOffset,
        forceReset,
        skippedWallet,
        messages,
      });
    } catch (error) {
      await this.repository.recordError(threadId, error).catch(() => undefined);
      const errorName = error instanceof Error ? error.name : 'UnknownError';
      this.logger.error(`[AgentTranscriptIngestor] Postgres transcript batch failed (${ errorName }); cursor retained for retry (${ threadId })`);
      throw error;
    }

    if (skippedWallet > 0) {
      this.logger.warn(`[AgentTranscriptIngestor] skipped_wallet=${ skippedWallet } (${ threadId })`);
    }
    const skipped = skippedWallet + Math.max(0, messages.length - inserted);
    return {
      lines: read.lines.length,
      inserted,
      skipped,
      malformed,
      skippedWallet,
      hasMore: read.hasMore,
    };
  }

  async drainThread(threadId: string, logFile: string): Promise<TranscriptDrainSummary> {
    const active = this.activeDrains.get(threadId);
    if (active) {
      await active;
      return this.drainThread(threadId, logFile);
    }

    const drain = this.drainInBatches(threadId, logFile);
    this.activeDrains.set(threadId, drain);
    try {
      return await drain;
    } finally {
      if (this.activeDrains.get(threadId) === drain) this.activeDrains.delete(threadId);
    }
  }

  private async drainInBatches(threadId: string, logFile: string): Promise<TranscriptDrainSummary> {
    const total: TranscriptDrainSummary = {
      lines: 0, inserted: 0, skipped: 0, malformed: 0, skippedWallet: 0, hasMore: false,
    };
    for (let batchIndex = 0; batchIndex < this.maxBatchesPerDrain; batchIndex += 1) {
      const result = await this.ingestNextBatch(threadId, logFile);
      total.lines += result.lines;
      total.inserted += result.inserted;
      total.skipped += result.skipped;
      total.malformed += result.malformed;
      total.skippedWallet += result.skippedWallet;
      total.hasMore = result.hasMore;
      if (!result.hasMore) break;
    }
    if (total.hasMore) {
      this.logger.warn(`[AgentTranscriptIngestor] Bounded drain yielded for retry (${ threadId }, ${ this.clock.now().toISOString() })`);
    }
    return total;
  }

  private parseLine(line: string): { event: unknown; malformed: boolean } {
    try {
      return { event: JSON.parse(line), malformed: false };
    } catch {
      return { event: null, malformed: true };
    }
  }

  private toMessage(
    threadId: string,
    sourceOffset: number,
    line: string,
    rawEvent: unknown,
    malformedType: string | null,
    jobTask: AgentTranscriptJobTask | null,
    currentAgentId: string | null,
  ): AgentTranscriptMessageInput {
    const event = rawEvent && typeof rawEvent === 'object' && !Array.isArray(rawEvent)
      ? rawEvent as Record<string, unknown>
      : null;
    const eventType = malformedType ?? (typeof event?.type === 'string' ? event.type : null);
    const eventTimestamp = typeof event?.ts === 'string' && !Number.isNaN(Date.parse(event.ts))
      ? new Date(event.ts).toISOString()
      : null;
    const enrichModel = eventType === 'llm_call' || eventType === 'cli_event';

    return {
      thread_id: threadId,
      source_offset: sourceOffset,
      line_sha256: createHash('sha256').update(line, 'utf8').digest('hex'),
      event_at: eventTimestamp,
      event_type: eventType,
      role: typeof event?.role === 'string' ? event.role : null,
      job_id: jobTask?.job_id ?? null,
      task_index: jobTask?.task_index ?? null,
      agent_id: (eventType === 'graph_started' && typeof event?.agentId === 'string' ? event.agentId : null)
        ?? currentAgentId ?? jobTask?.agent_id ?? null,
      model: enrichModel && typeof event?.model === 'string' ? event.model : null,
      provider: enrichModel && typeof event?.provider === 'string' ? event.provider : null,
      raw_event: rawEvent,
    };
  }
}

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

export interface TranscriptReadBatchPort {
  readBatch(filePath: string, byteOffset: number, limits: { maxLines: number; maxBytes: number }): Promise<TranscriptReadBatch>;
}
