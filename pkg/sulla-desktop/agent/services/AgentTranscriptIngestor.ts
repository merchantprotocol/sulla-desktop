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
      cursor.file_identity !== firstRead.fileIdentity ||
      firstRead.fileSize < cursorOffset
    ));
    const read = forceReset
      ? await this.fileReader.readBatch(logFile, 0, { maxLines: this.batchLines, maxBytes: this.batchBytes })
      : firstRead;
    // Wallet call ids are thread-scoped rather than file-generation-scoped:
    // a result can arrive after a file replacement or a cursor reset.
    this.walletFilter.restoreThreadCallIds(threadId, cursor?.wallet_call_ids ?? []);

    if (forceReset) {
      this.logger.warn(`[AgentTranscriptIngestor] Transcript file changed or shrank; restarting from byte 0 (${ threadId })`);
    }

    if (read.lines.length === 0 && !forceReset) {
      if (!cursor && read.fileSize === 0) await this.repository.initializeCursor(threadId, logFile, read.fileIdentity);
      return { lines: 0, inserted: 0, skipped: 0, malformed: 0, skippedWallet: 0, hasMore: read.hasMore };
    }

    const jobTask = await this.jobTaskLookup.findByThreadId(threadId);
    let agentId = (forceReset ? null : await this.repository.getLatestAgentId(threadId)) ?? jobTask?.agent_id ?? null;
    const messages: AgentTranscriptMessageInput[] = [];
    let malformed = 0;
    let skippedWallet = 0;
    for (const line of read.lines) {
      const parsed = this.parseLine(line.line);
      if (parsed.malformed) {
        if (this.walletFilter.shouldSkipMalformedLine(threadId, line.line)) {
          skippedWallet += 1;
          continue;
        }
        malformed += 1;
        this.logger.warn(`[AgentTranscriptIngestor] Stored malformed transcript line at byte ${ line.sourceOffset } (${ threadId })`);
        messages.push(this.toMessage(threadId, read.fileIdentity, line.sourceOffset, line.rawLineBase64, {
          raw_line: line.line,
        }, 'malformed', jobTask, agentId));
        continue;
      }

      const filtered = this.walletFilter.filter(threadId, parsed.event);
      if (filtered.skip) {
        skippedWallet += Math.max(1, filtered.excluded);
        continue;
      }
      const event = filtered.event && typeof filtered.event === 'object' && !Array.isArray(filtered.event)
        ? filtered.event as Record<string, unknown>
        : null;
      if (event?.type === 'graph_started' && typeof event.agentId === 'string') agentId = event.agentId;
      skippedWallet += filtered.excluded;
      const safeRawLineBase64 = filtered.excluded > 0
        ? Buffer.from(JSON.stringify(filtered.event), 'utf8').toString('base64')
        : line.rawLineBase64;
      messages.push(this.toMessage(
        threadId, read.fileIdentity, line.sourceOffset, safeRawLineBase64,
        filtered.event, null, jobTask, agentId,
        filtered.excluded > 0 ? 'wallet_entries_excluded' : null,
      ));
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
        walletCallIds: this.walletFilter.getThreadCallIds(threadId),
        jobTask,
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
    return this.withThreadDrain(threadId, () => this.drainInBatches(threadId, logFile));
  }

  async drainThreadUntil(threadId: string, logFile: string, deadlineMs: number): Promise<TranscriptDrainSummary> {
    return this.withThreadDrain(threadId, async() => {
      const total: TranscriptDrainSummary = {
        lines: 0, inserted: 0, skipped: 0, malformed: 0, skippedWallet: 0, hasMore: false,
      };
      let batchIndex = 0;
      while (this.clock.now().getTime() < deadlineMs && batchIndex < this.maxBatchesPerDrain) {
        const result = await this.ingestNextBatch(threadId, logFile);
        total.lines += result.lines;
        total.inserted += result.inserted;
        total.skipped += result.skipped;
        total.malformed += result.malformed;
        total.skippedWallet += result.skippedWallet;
        total.hasMore = result.hasMore;
        batchIndex += 1;
        if (!result.hasMore) return total;
      }
      total.hasMore = true;
      this.logger.warn(`[AgentTranscriptIngestor] Deletion drain yielded to pending recovery (${ threadId }, ${ this.clock.now().toISOString() })`);
      return total;
    });
  }

  private async withThreadDrain(
    threadId: string,
    createDrain: () => Promise<TranscriptDrainSummary>,
  ): Promise<TranscriptDrainSummary> {
    const active = this.activeDrains.get(threadId);
    if (active) {
      await active;
      return this.withThreadDrain(threadId, createDrain);
    }

    const drain = createDrain();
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
    fileIdentity: string,
    sourceOffset: number,
    rawLineBase64: string,
    rawEvent: unknown,
    malformedType: string | null,
    jobTask: AgentTranscriptJobTask | null,
    currentAgentId: string | null,
    rawEventError: string | null = null,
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
      file_identity: fileIdentity,
      source_offset: sourceOffset,
      line_sha256: createHash('sha256').update(Buffer.from(rawLineBase64, 'base64')).digest('hex'),
      raw_line: rawLineBase64,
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
      raw_event_error: rawEventError,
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
