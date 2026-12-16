// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import path from 'node:path';

import { AgentTranscriptRepository } from '../database/models/AgentTranscriptRepository';
import { postgresClient } from '../database/PostgresClient';
import { AgentTranscriptDirectWriter, type TranscriptDatabaseAvailability } from './AgentTranscriptDirectWriter';
import { AgentTranscriptDiskSpaceGuard, PostgresVolumeFreeSpaceProbe } from './AgentTranscriptDiskSpaceGuard';
import { AgentTranscriptFileReader } from './AgentTranscriptFileReader';
import { AgentTranscriptIngestor } from './AgentTranscriptIngestor';
import { RepositoryTranscriptJobTaskLookup, type TranscriptLogger } from './AgentTranscriptJobTaskLookup';
import { AgentTranscriptPayloadSanitizer } from './AgentTranscriptPayloadSanitizer';
import { AgentTranscriptRecordEncoder } from './AgentTranscriptRecordEncoder';
import { AgentTranscriptSpool } from './AgentTranscriptSpool';
import { AgentTranscriptStoragePolicy } from './AgentTranscriptStoragePolicy';
import { AgentTranscriptWalletSeal } from './AgentTranscriptWalletSeal';
import { FileLegacyTranscriptImportMarkerStore, LegacyTranscriptImporter, type LegacyTranscriptImportCounts } from './LegacyTranscriptImporter';
import { PromptSnapshotDeduplicator } from './PromptSnapshotDeduplicator';
import { WalletProvenanceFilter } from './WalletProvenanceFilter';

/** What SullaLogger needs from the Postgres transcript. */
export interface AgentTranscriptRuntimePort {
  /** Queues one event for the thread's Postgres transcript. True when it was handled. */
  accept(threadId: string, event: Record<string, unknown>): boolean;
  /** Waits (bounded) until the thread's rows are saved and its spool is gone. */
  flushThread(threadId: string, timeoutMs?: number): Promise<boolean>;
  /** The thread's next model request is stored with a full prompt snapshot. */
  forgetPromptState(threadId: string): void;
  /** One-time import of transcripts written by older installs. */
  backfill(days?: number): Promise<LegacyTranscriptImportCounts>;
}

/**
 * Builds and starts the Postgres transcript: the direct writer with its
 * write-ahead spool, and the one-time importer for older installs' files.
 *
 * Retention: rows are no longer aged out (decided by the epic manager,
 * 2026-12-15, because Postgres is now the only conversation history and the
 * prompt is stored once per change). The disk-critical guard still pauses
 * inserts; paused rows wait in the spool. Undo: construct
 * AgentTranscriptRetentionService here and run it on
 * storagePolicy.retentionIntervalMs, as before.
 */
export class AgentTranscriptRuntime implements AgentTranscriptRuntimePort {
  private readonly writer: AgentTranscriptDirectWriter;
  private readonly importer: LegacyTranscriptImporter;
  private removeAvailabilityListener: (() => void) | null = null;
  private importRunning = false;

  constructor(
    logsDir: string,
    private readonly logger: TranscriptLogger = console,
    private readonly availability: TranscriptDatabaseAvailability = postgresClient,
    clock: { now(): Date } = { now: () => new Date() },
  ) {
    const repository = new AgentTranscriptRepository(postgresClient);
    const storagePolicy = AgentTranscriptStoragePolicy.fromEnvironment();
    const diskSpaceGuard = new AgentTranscriptDiskSpaceGuard(new PostgresVolumeFreeSpaceProbe(), storagePolicy, logger, clock);
    const spool = new AgentTranscriptSpool(logsDir);
    this.writer = new AgentTranscriptDirectWriter(
      new AgentTranscriptRecordEncoder(
        new AgentTranscriptWalletSeal(new WalletProvenanceFilter()),
        new PromptSnapshotDeduplicator(),
        new AgentTranscriptPayloadSanitizer(),
        clock,
      ),
      spool,
      repository,
      new RepositoryTranscriptJobTaskLookup(repository),
      availability,
      diskSpaceGuard,
      logger,
    );
    const ingestor = new AgentTranscriptIngestor(
      repository,
      new AgentTranscriptFileReader(),
      new RepositoryTranscriptJobTaskLookup(repository),
      new WalletProvenanceFilter(),
      logger,
      clock,
      new AgentTranscriptPayloadSanitizer(storagePolicy.maxPayloadBytes),
      diskSpaceGuard,
      storagePolicy,
    );
    this.importer = new LegacyTranscriptImporter(
      logsDir,
      ingestor,
      repository,
      new FileLegacyTranscriptImportMarkerStore(path.join(logsDir, AgentTranscriptSpool.folderName, 'legacy-import.json')),
      logger,
      clock,
    );
  }

  /** Starts spool recovery and the one-time legacy import. Call once per process. */
  start(): void {
    this.writer.start();
    // Record the cutover before any training-log export can touch conv_*.jsonl.
    this.importer.cutover().catch(error => this.logger.warn(`[AgentTranscriptRuntime] Could not record the legacy import cutover (${ this.errorName(error) })`));
    this.removeAvailabilityListener = this.availability.onAvailable(() => this.importLegacyOnce());
  }

  accept(threadId: string, event: Record<string, unknown>): boolean {
    return this.writer.accept(threadId, event);
  }

  flushThread(threadId: string, timeoutMs = 2000): Promise<boolean> {
    return this.writer.flushThread(threadId, timeoutMs);
  }

  forgetPromptState(threadId: string): void {
    this.writer.forgetPromptState(threadId);
  }

  backfill(days = 30): Promise<LegacyTranscriptImportCounts> {
    return this.importer.backfill(days);
  }

  dispose(): void {
    this.removeAvailabilityListener?.();
    this.removeAvailabilityListener = null;
    this.writer.dispose();
  }

  private importLegacyOnce(): void {
    if (this.importRunning) return;
    this.importRunning = true;
    this.importer.importOnce()
      .then(counts => {
        if (counts && (counts.errors > 0 || counts.pausedForDisk)) {
          this.logger.warn(`[AgentTranscriptRuntime] Legacy transcript import incomplete (errors=${ counts.errors }); it runs again when Postgres next becomes available`);
        }
      })
      .catch(error => this.logger.error(`[AgentTranscriptRuntime] Legacy transcript import failed (${ this.errorName(error) })`))
      .finally(() => { this.importRunning = false });
  }

  private errorName(error: unknown): string {
    return error instanceof Error ? error.name : 'UnknownError';
  }
}
