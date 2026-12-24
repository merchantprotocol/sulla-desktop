// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import path from 'node:path';

import { AgentTranscriptRepository, type AgentTranscriptRepositoryReadBarrier } from '../database/models/AgentTranscriptRepository';
import { AgentTurnFactsRepository } from '../database/models/AgentTurnFactsRepository';
import { postgresClient } from '../database/PostgresClient';
import { AgentTranscriptDirectWriter, type TranscriptAcceptOutcome, type TranscriptDatabaseAvailability } from './AgentTranscriptDirectWriter';
import { AgentTranscriptDiskSpaceGuard, PostgresVolumeFreeSpaceProbe } from './AgentTranscriptDiskSpaceGuard';
import { AgentTranscriptFileReader } from './AgentTranscriptFileReader';
import { AgentTranscriptIngestor } from './AgentTranscriptIngestor';
import { RepositoryTranscriptJobTaskLookup, type TranscriptLogger } from './AgentTranscriptJobTaskLookup';
import { AgentTranscriptPayloadSanitizer } from './AgentTranscriptPayloadSanitizer';
import { AgentTranscriptRecordEncoder } from './AgentTranscriptRecordEncoder';
import { AgentTranscriptRetentionService } from './AgentTranscriptRetentionService';
import { AgentTranscriptSpool } from './AgentTranscriptSpool';
import { AgentTranscriptStoragePolicy } from './AgentTranscriptStoragePolicy';
import { AgentTurnFactsBackfillService } from './AgentTurnFactsBackfillService';
import { AgentTranscriptWalletSeal, type SealedTranscriptEvent } from './AgentTranscriptWalletSeal';
import { FileWalletCallIdStore } from './FileWalletCallIdStore';
import { FileLegacyTranscriptImportMarkerStore, LegacyTranscriptImporter, type LegacyTranscriptImportCounts } from './LegacyTranscriptImporter';
import { PromptSnapshotDeduplicator } from './PromptSnapshotDeduplicator';
import { WalletCallIdRegistry } from './WalletCallIdRegistry';
import { WalletProvenanceFilter } from './WalletProvenanceFilter';

/** The one crypto-wallet seal every conversation sink receives its events through. */
export interface TranscriptEventSeal {
  /** Removes wallet data from one event (null when it is all wallet data). Synchronous; never touches disk. */
  seal(threadId: string, event: Record<string, unknown>): SealedTranscriptEvent;
}

/** What SullaLogger needs from the Postgres transcript. */
export interface AgentTranscriptRuntimePort extends TranscriptEventSeal {
  /** Queues one event, sealed by seal(), for the thread's Postgres transcript. */
  accept(threadId: string, sealed: SealedTranscriptEvent, tags?: readonly string[]): TranscriptAcceptOutcome;
  /** Waits (bounded) until the thread's rows are saved and its spool is gone. */
  flushThread(threadId: string, timeoutMs?: number): Promise<boolean>;
  /** Waits (bounded) until every active thread's transcript is saved and its spool is gone. */
  flushAll(timeoutMs?: number): Promise<boolean>;
  /** Best-effort read barrier: flushes only the thread's currently buffered batch. */
  flushThreadForRead?(threadId: string): Promise<boolean>;
  /** Best-effort read barrier: flushes only currently buffered batches, not replaying lanes. */
  flushAllForRead?(): Promise<boolean>;
  /** The thread's next model request is stored with a full prompt snapshot. */
  forgetPromptState(threadId: string): void;
  /** One-time import of transcripts written by older installs. */
  backfill(days?: number): Promise<LegacyTranscriptImportCounts>;
}

/**
 * Builds and starts the Postgres transcript: the direct writer with its
 * write-ahead spool, and the one-time importer for older installs' files.
 *
 * Retention (Jonathon, 2026-12-15: "put the seven day history trim back"):
 * a rolling trim keeps the last 7 days by event time (3 days when the VM
 * disk is low) and deletes older rows in short batches on
 * storagePolicy.retentionIntervalMs. There is no byte cap. The trim only
 * deletes committed Postgres rows; it never touches the spool or the
 * training logs, and it never takes the lock that would pause inserts.
 */
export class AgentTranscriptRuntime implements AgentTranscriptRuntimePort {
  /** File holding wallet tool-call ids (ids only) so the seal holds across restarts. */
  static readonly walletCallIdFileName = 'wallet-call-ids.json';

  /**
   * Wallet tool-call ids behind the live seal. Loaded once, synchronously, in
   * the constructor, before any event can be sealed.
   */
  readonly walletCallIds: WalletCallIdRegistry;
  /**
   * Settles once the legacy import cutover is recorded (or could not be).
   * The training export waits for it before its first append, so the
   * importer's record of older-install files is taken before the export can
   * add to any conv_<id>.jsonl.
   */
  legacyCutover: Promise<void> = Promise.resolve();
  /** The one seal for the live path: SullaLogger seals each event here once for every sink. */
  private readonly walletSeal: AgentTranscriptWalletSeal;
  private readonly writer: AgentTranscriptDirectWriter;
  private readonly importer: LegacyTranscriptImporter;
  private readonly diskSpaceGuard: AgentTranscriptDiskSpaceGuard;
  private readonly retention: AgentTranscriptRetentionService;
  private readonly retentionIntervalMs: number;
  private retentionTimer: ReturnType<typeof setInterval> | null = null;
  private retentionRunning = false;
  private removeAvailabilityListener: (() => void) | null = null;
  private importRunning = false;
  private readonly turnFactsBackfill: AgentTurnFactsBackfillService;
  private turnFactsBackfillDone = false;
  private turnFactsBackfillRetries = 0;
  private turnFactsBackfillTimer: ReturnType<typeof setTimeout> | null = null;
  private static readonly turnFactsBackfillRetryMs = 60_000;
  private static readonly turnFactsBackfillMaxRetries = 10;

  constructor(
    logsDir: string,
    private readonly logger: TranscriptLogger = console,
    private readonly availability: TranscriptDatabaseAvailability = postgresClient,
    clock: { now(): Date } = { now: () => new Date() },
  ) {
    let writer: AgentTranscriptDirectWriter | null = null;
    const readBarrier: AgentTranscriptRepositoryReadBarrier = {
      flushThread: threadId => writer?.flushThreadForRead(threadId) ?? Promise.resolve(true),
      flushAll: () => writer?.flushAllForRead() ?? Promise.resolve(true),
    };
    const turnFacts = new AgentTurnFactsRepository();
    const repository = new AgentTranscriptRepository(postgresClient, readBarrier, undefined, turnFacts);
    this.turnFactsBackfill = new AgentTurnFactsBackfillService(postgresClient, turnFacts, logger, clock);
    const storagePolicy = AgentTranscriptStoragePolicy.fromEnvironment();
    const diskSpaceGuard = new AgentTranscriptDiskSpaceGuard(new PostgresVolumeFreeSpaceProbe(), storagePolicy, logger, clock);
    this.diskSpaceGuard = diskSpaceGuard;
    this.retention = new AgentTranscriptRetentionService(repository, storagePolicy, logger);
    this.retentionIntervalMs = storagePolicy.retentionIntervalMs;
    const spool = new AgentTranscriptSpool(logsDir);
    this.walletCallIds = new WalletCallIdRegistry(
      new FileWalletCallIdStore(path.join(logsDir, AgentTranscriptSpool.folderName, AgentTranscriptRuntime.walletCallIdFileName)),
      logger,
    );
    this.walletCallIds.load();
    this.walletSeal = new AgentTranscriptWalletSeal(new WalletProvenanceFilter(this.walletCallIds));
    writer = new AgentTranscriptDirectWriter(
      new AgentTranscriptRecordEncoder(
        this.walletSeal,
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
    this.writer = writer;
    const ingestor = new AgentTranscriptIngestor(
      repository,
      new AgentTranscriptFileReader(),
      new RepositoryTranscriptJobTaskLookup(repository),
      // Its own registry: the importer resets a thread's ids per file from Postgres.
      new WalletProvenanceFilter(),
      logger,
      clock,
      // Same as the direct path: full content, only inline media omitted.
      new AgentTranscriptPayloadSanitizer(),
      diskSpaceGuard,
      storagePolicy,
      // Ids the import finds also teach the live seal, right away.
      this.walletCallIds,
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
    process.once('exit', () => this.walletCallIds.flushSyncOnExit());
    this.writer.start();
    // Record the cutover before any training-log export can touch conv_*.jsonl
    // (the export waits on legacyCutover before its first append).
    this.legacyCutover = this.importer.cutover().then(
      () => undefined,
      error => this.logger.warn(`[AgentTranscriptRuntime] Could not record the legacy import cutover (${ this.errorName(error) })`),
    );
    // Retention also runs as soon as Postgres is reachable, not a full interval later:
    // its first step creates the partitions ahead that every transcript insert needs.
    this.removeAvailabilityListener = this.availability.onAvailable(() => {
      this.importLegacyOnce();
      this.backfillTurnFactsOnce();
      void this.runRetentionSweep();
    });
    if (!this.retentionTimer) {
      this.retentionTimer = setInterval(() => { void this.runRetentionSweep() }, this.retentionIntervalMs);
      this.retentionTimer.unref?.();
      void this.runRetentionSweep();
    }
  }

  seal(threadId: string, event: Record<string, unknown>): SealedTranscriptEvent {
    return this.walletSeal.seal(threadId, event);
  }

  accept(threadId: string, sealed: SealedTranscriptEvent, tags: readonly string[] = []): TranscriptAcceptOutcome {
    return this.writer.accept(threadId, sealed, tags);
  }

  flushThread(threadId: string, timeoutMs = 2000): Promise<boolean> {
    return this.writer.flushThreadDurably(threadId, timeoutMs);
  }

  flushAll(timeoutMs = 2000): Promise<boolean> {
    return this.writer.flushAllDurably(timeoutMs);
  }

  flushThreadForRead(threadId: string): Promise<boolean> {
    return this.writer.flushThreadForRead(threadId);
  }

  flushAllForRead(): Promise<boolean> {
    return this.writer.flushAllForRead();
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
    if (this.retentionTimer) clearInterval(this.retentionTimer);
    this.retentionTimer = null;
    if (this.turnFactsBackfillTimer) clearTimeout(this.turnFactsBackfillTimer);
    this.turnFactsBackfillTimer = null;
    this.writer.dispose();
  }

  /** One rolling-trim pass: 7 days by event time, 3 days when the VM disk is low. */
  private async runRetentionSweep(): Promise<void> {
    if (this.retentionRunning || !this.availability.isConnected()) return;
    this.retentionRunning = true;
    try {
      await this.retention.runOnce(await this.diskSpaceGuard.observe());
    } catch (error) {
      this.logger.error(`[AgentTranscriptRuntime] Transcript retention sweep failed (${ this.errorName(error) })`);
    } finally {
      this.retentionRunning = false;
    }
  }

  /** Fills agent_turn_facts for rows stored before turn facts were recorded live; resumes after a restart. */
  private backfillTurnFactsOnce(): void {
    if (this.turnFactsBackfillDone || this.turnFactsBackfillTimer) return;
    this.turnFactsBackfill.run()
      .then((result) => { if (result.completed) this.turnFactsBackfillDone = true })
      .catch((error) => {
        // The first availability signal can precede the migrations that create agent_turn_facts.
        this.logger.warn(`[AgentTranscriptRuntime] Turn facts backfill paused (${ this.errorName(error) }); it resumes from its saved cursor`);
        if (this.turnFactsBackfillRetries >= AgentTranscriptRuntime.turnFactsBackfillMaxRetries) return;
        this.turnFactsBackfillRetries += 1;
        this.turnFactsBackfillTimer = setTimeout(() => {
          this.turnFactsBackfillTimer = null;
          this.backfillTurnFactsOnce();
        }, AgentTranscriptRuntime.turnFactsBackfillRetryMs);
        this.turnFactsBackfillTimer.unref?.();
      });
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
