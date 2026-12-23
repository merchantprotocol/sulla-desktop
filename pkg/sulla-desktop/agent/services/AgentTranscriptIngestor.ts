// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import { createHash } from 'node:crypto';

import type {
  AgentTranscriptJobTask,
  AgentTranscriptMessageInput,
  AgentTranscriptRepositoryPort,
} from '../database/models/AgentTranscriptRepository';
import type { TranscriptReadBatch, TranscriptReadLimits } from './AgentTranscriptFileReader';
import type { AgentTranscriptDiskSpaceGuard } from './AgentTranscriptDiskSpaceGuard';
import { AgentTranscriptPayloadSanitizer } from './AgentTranscriptPayloadSanitizer';
import { AgentTranscriptStoragePolicy } from './AgentTranscriptStoragePolicy';
import type { TranscriptJobTaskLookup, TranscriptLogger } from './AgentTranscriptJobTaskLookup';
import type { WalletCallIdRegistry } from './WalletCallIdRegistry';
import { WalletProvenanceFilter } from './WalletProvenanceFilter';

export { RepositoryTranscriptJobTaskLookup, type TranscriptJobTaskLookup, type TranscriptLogger } from './AgentTranscriptJobTaskLookup';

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
  pausedForDisk?: boolean;
}

/**
 * Reads an older install's conv_*.jsonl transcript files into Postgres from a
 * byte cursor. Content is stored in full, like the direct writer stores it:
 * only inline media (data: URIs, long raw base64) is replaced by a marker, and
 * a malformed line is kept whole. Used only by LegacyTranscriptImporter; live
 * transcripts are written directly by AgentTranscriptDirectWriter.
 */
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
    private readonly payloadSanitizer = new AgentTranscriptPayloadSanitizer(),
    private readonly diskSpaceGuard: Pick<AgentTranscriptDiskSpaceGuard, 'canIngest'> = { canIngest: async() => true },
    private readonly storagePolicy = new AgentTranscriptStoragePolicy(),
    /** The live seal's registry: wallet ids this import finds are merged in right away. */
    private readonly liveWalletCallIds: Pick<WalletCallIdRegistry, 'merge'> | null = null,
  ) {}

  /**
   * Imports the next batch of `logFile` into Postgres. `endOffset` stops the
   * import at that byte (the size the importer recorded at cutover), so text
   * a training-log export appended later to the same file is never imported.
   */
  async ingestNextBatch(threadId: string, logFile: string, endOffset?: number): Promise<TranscriptDrainSummary> {
    if (!await this.diskSpaceGuard.canIngest()) {
      return { lines: 0, inserted: 0, skipped: 0, malformed: 0, skippedWallet: 0, hasMore: true, pausedForDisk: true };
    }
    const cursor = await this.repository.getCursor(threadId);
    const cursorOffset = cursor?.byte_offset ?? 0;
    const limits = { maxLines: this.batchLines, maxBytes: this.batchBytes, endOffset };
    const firstRead = await this.fileReader.readBatch(logFile, cursorOffset, limits);
    const forceReset = Boolean(cursor && (
      cursor.file_identity !== firstRead.fileIdentity ||
      firstRead.fileSize < cursorOffset ||
      firstRead.startsAtLineBoundary === false
    ));
    const read = forceReset
      ? await this.fileReader.readBatch(logFile, 0, limits)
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
        // Stored whole (as base64 of its exact bytes): full content, nothing cut.
        messages.push(this.toMessage(
          threadId, read.fileIdentity, line.sourceOffset, line.rawLineBase64, line.rawLineBase64,
          { _transcript_storage: { malformed_json: true, original_byte_size: Buffer.byteLength(line.rawLineBase64, 'base64') } },
          'malformed', jobTask, agentId, 'malformed_json',
        ));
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
      if (event?.type === 'graph_started') agentId = this.boundedMetadata(event.agentId) ?? agentId;
      skippedWallet += filtered.excluded;
      const hashSourceLine = filtered.excluded > 0
        ? Buffer.from(JSON.stringify(filtered.event), 'utf8').toString('base64')
        : line.rawLineBase64;
      messages.push(this.toMessage(
        threadId, read.fileIdentity, line.sourceOffset, hashSourceLine, null,
        filtered.event, null, jobTask, agentId,
        filtered.excluded > 0 ? 'wallet_entries_excluded' : null,
      ));
    }

    const walletCallIds = this.walletFilter.getThreadCallIds(threadId);
    let inserted: number;
    try {
      inserted = await this.repository.appendBatch({
        threadId,
        logFile,
        fileIdentity: read.fileIdentity,
        nextOffset: read.nextOffset,
        forceReset,
        skippedWallet,
        walletCallIds,
        jobTask,
        messages,
      });
    } catch (error) {
      await this.repository.recordError(threadId, error).catch(() => undefined);
      const errorName = error instanceof Error ? error.name : 'UnknownError';
      this.logger.error(`[AgentTranscriptIngestor] Postgres transcript batch failed (${ errorName }); cursor retained for retry (${ threadId })`);
      throw error;
    }

    // A resumed legacy thread's live events must be sealed against these ids too.
    this.liveWalletCallIds?.merge(threadId, walletCallIds);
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

  /** Imports `logFile` in bounded batches, up to `endOffset` when given. */
  async drainThread(threadId: string, logFile: string, endOffset?: number): Promise<TranscriptDrainSummary> {
    return this.withThreadDrain(threadId, () => this.drainInBatches(threadId, logFile, endOffset));
  }

  canIngest(): Promise<boolean> {
    return this.diskSpaceGuard.canIngest();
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

  private async drainInBatches(threadId: string, logFile: string, endOffset?: number): Promise<TranscriptDrainSummary> {
    const total: TranscriptDrainSummary = {
      lines: 0, inserted: 0, skipped: 0, malformed: 0, skippedWallet: 0, hasMore: false,
    };
    for (let batchIndex = 0; batchIndex < this.maxBatchesPerDrain; batchIndex += 1) {
      const result = await this.ingestNextBatch(threadId, logFile, endOffset);
      total.lines += result.lines;
      total.inserted += result.inserted;
      total.skipped += result.skipped;
      total.malformed += result.malformed;
      total.skippedWallet += result.skippedWallet;
      total.hasMore = result.hasMore;
      if (result.pausedForDisk) {
        total.pausedForDisk = result.pausedForDisk;
        total.hasMore = true;
        break;
      }
      if (!result.hasMore) break;
    }
    if (total.hasMore && !total.pausedForDisk) {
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
    dedupeLineBase64: string,
    rawLine: string | null,
    rawEvent: unknown,
    malformedType: string | null,
    jobTask: AgentTranscriptJobTask | null,
    currentAgentId: string | null,
    rawEventError: string | null = null,
  ): AgentTranscriptMessageInput {
    const event = rawEvent && typeof rawEvent === 'object' && !Array.isArray(rawEvent)
      ? rawEvent as Record<string, unknown>
      : null;
    // Full content, as the direct writer stores it: only inline media is omitted.
    const sanitized = this.payloadSanitizer.omitMedia(rawEvent);
    const rawEventErrors = [rawEventError, sanitized.omitted ? 'media_omitted' : null].filter(Boolean).join(',') || null;
    const eventType = malformedType ?? this.boundedMetadata(event?.type);
    const timestamp = this.boundedMetadata(event?.ts);
    const eventTimestamp = timestamp && !Number.isNaN(Date.parse(timestamp))
      ? new Date(timestamp).toISOString()
      : null;
    const enrichModel = eventType === 'llm_call' || eventType === 'cli_event'
      || (eventType === 'prompt_snapshot' && event?.snapshotSource === 'cli_event_prompt');

    return {
      thread_id: threadId,
      file_identity: fileIdentity,
      source_offset: sourceOffset,
      line_sha256: createHash('sha256').update(Buffer.from(dedupeLineBase64, 'base64')).digest('hex'),
      raw_line: rawLine,
      event_at: eventTimestamp,
      event_type: eventType,
      role: this.boundedMetadata(event?.role),
      job_id: jobTask?.job_id ?? null,
      task_index: jobTask?.task_index ?? null,
      agent_id: (eventType === 'graph_started' ? this.boundedMetadata(event?.agentId) : null)
        ?? this.boundedMetadata(currentAgentId)
        ?? this.boundedMetadata(jobTask?.agent_id),
      model: enrichModel ? this.boundedMetadata(event?.model) : null,
      provider: enrichModel ? this.boundedMetadata(event?.provider) : null,
      raw_event: sanitized.value,
      raw_event_error: rawEventErrors,
    };
  }

  private boundedMetadata(value: unknown): string | null {
    if (typeof value !== 'string' || Buffer.byteLength(value, 'utf8') > 256) return null;
    return value;
  }
}

export interface TranscriptReadBatchPort {
  readBatch(filePath: string, byteOffset: number, limits: TranscriptReadLimits): Promise<TranscriptReadBatch>;
}
