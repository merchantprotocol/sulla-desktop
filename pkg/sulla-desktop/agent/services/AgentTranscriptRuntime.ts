// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import fs from 'node:fs/promises';
import path from 'node:path';

import { AgentTranscriptRepository } from '../database/models/AgentTranscriptRepository';
import { postgresClient } from '../database/PostgresClient';
import { AgentTranscriptBackfillService, type AgentTranscriptBackfillCounts } from './AgentTranscriptBackfillService';
import { AgentTranscriptDiskSpaceGuard, SystemTranscriptFreeSpaceProbe } from './AgentTranscriptDiskSpaceGuard';
import { AgentTranscriptFileReader } from './AgentTranscriptFileReader';
import { AgentTranscriptIngestor, RepositoryTranscriptJobTaskLookup, type TranscriptLogger } from './AgentTranscriptIngestor';
import { AgentTranscriptPayloadSanitizer } from './AgentTranscriptPayloadSanitizer';
import { AgentTranscriptRetentionService } from './AgentTranscriptRetentionService';
import { AgentTranscriptStoragePolicy } from './AgentTranscriptStoragePolicy';
import { AgentTranscriptWakeupQueue } from './AgentTranscriptWakeupQueue';
import { WalletProvenanceFilter } from './WalletProvenanceFilter';

/** Moves incomplete JSONL logs to one stable recovery directory without changing their identity. */
export class AgentTranscriptPendingFileStore {
  constructor(private readonly logsDir: string) {}

  async move(threadId: string, logFile: string, fileIdentity: string): Promise<string> {
    const pendingDir = path.join(this.logsDir, 'transcript-pending');
    const currentDir = path.resolve(path.dirname(logFile));
    if (currentDir === path.resolve(pendingDir)) return logFile;

    await fs.mkdir(pendingDir, { recursive: true });
    const [device = '0', inode = '0'] = fileIdentity.split(':');
    const safeThreadId = Buffer.from(threadId, 'utf8').toString('hex');
    const pendingFile = path.join(pendingDir, `conv_pending-${ safeThreadId }-${ device }-${ inode }-${ Date.now() }.jsonl`);
    await fs.rename(logFile, pendingFile);
    return pendingFile;
  }
}

export interface AgentTranscriptRuntimePort {
  notify(threadId: string, logFile: string): void;
  cancel(threadId: string): void;
  backfill(days?: number): Promise<AgentTranscriptBackfillCounts>;
  drainBeforeDelete(threadId: string, logFile: string, waitMs?: number): Promise<void>;
}

export class AgentTranscriptRuntime implements AgentTranscriptRuntimePort {
  private readonly repository: AgentTranscriptRepository;
  private readonly ingestor: AgentTranscriptIngestor;
  private readonly fileReader: AgentTranscriptFileReader;
  private readonly pendingFileStore: AgentTranscriptPendingFileStore;
  private readonly wakeupQueue: AgentTranscriptWakeupQueue;
  private readonly backfillService: AgentTranscriptBackfillService;
  private readonly retentionService: AgentTranscriptRetentionService;
  private readonly storagePolicy: AgentTranscriptStoragePolicy;
  private readonly diskSpaceGuard: AgentTranscriptDiskSpaceGuard;
  private retentionTimer: ReturnType<typeof setInterval> | null = null;
  private retentionSweepRunning = false;
  private scanPromise: Promise<void> | null = null;
  private scanAgain = false;
  private recoveryRetryTimer: ReturnType<typeof setTimeout> | null = null;
  private recoveryAttempts = 0;
  private readonly removeAvailabilityListener: () => void;

  constructor(
    logsDir: string,
    private readonly logger: TranscriptLogger = console,
    private readonly clock: { now(): Date } = { now: () => new Date() },
  ) {
    this.repository = new AgentTranscriptRepository(postgresClient);
    this.storagePolicy = AgentTranscriptStoragePolicy.fromEnvironment();
    const diskDirectories = [
      process.env.SULLA_DATABASE_DATA_DIR,
      process.env.SULLA_AGENT_TRANSCRIPT_DISK_PATH,
      '/mnt/data',
      logsDir,
    ].filter((directory): directory is string => Boolean(directory));
    this.diskSpaceGuard = new AgentTranscriptDiskSpaceGuard(
      new SystemTranscriptFreeSpaceProbe([...new Set(diskDirectories)]),
      this.storagePolicy,
      this.logger,
    );
    this.fileReader = new AgentTranscriptFileReader();
    this.pendingFileStore = new AgentTranscriptPendingFileStore(logsDir);
    this.ingestor = new AgentTranscriptIngestor(
      this.repository,
      this.fileReader,
      new RepositoryTranscriptJobTaskLookup(this.repository),
      new WalletProvenanceFilter(),
      this.logger,
      this.clock,
      new AgentTranscriptPayloadSanitizer(this.storagePolicy.maxPayloadBytes),
      this.diskSpaceGuard,
      this.storagePolicy,
    );
    this.wakeupQueue = new AgentTranscriptWakeupQueue(this.ingestor, this.logger);
    this.backfillService = new AgentTranscriptBackfillService(logsDir, this.ingestor, this.repository, this.logger, this.clock);
    this.retentionService = new AgentTranscriptRetentionService(this.repository, this.storagePolicy, this.logger, this.clock);
    this.retentionTimer = setInterval(() => { void this.runRetentionSweep(); }, this.storagePolicy.retentionIntervalMs);
    this.retentionTimer.unref?.();
    this.removeAvailabilityListener = postgresClient.onAvailable(() => this.scanAfterDatabaseAvailable());
  }

  notify(threadId: string, logFile: string): void {
    this.wakeupQueue.notify(threadId, logFile);
  }

  cancel(threadId: string): void {
    this.wakeupQueue.cancel(threadId);
  }

  async backfill(days = 30): Promise<AgentTranscriptBackfillCounts> {
    return this.backfillService.backfill(days);
  }

  async drainBeforeDelete(threadId: string, logFile: string, waitMs = 2000): Promise<void> {
    this.wakeupQueue.cancel(threadId);
    const deadline = this.clock.now().getTime() + waitMs;
    let pendingFile = logFile;
    try {
      const originalInfo = await this.fileReader.inspect(logFile);
      pendingFile = await this.moveToPending(threadId, logFile, originalInfo.fileIdentity, false, false);
    } catch (error) {
      if ((error as NodeJS.ErrnoException)?.code === 'ENOENT') {
        this.wakeupQueue.cancel(threadId);
        return;
      }
      const name = error instanceof Error ? error.name : 'UnknownError';
      this.logger.warn(`[AgentTranscriptRuntime] Could not move transcript to recovery before deletion; keeping original file (${ name }, ${ threadId })`);
      return;
    }

    // Preserve and defer to the availability-triggered recovery scan rather
    // than letting a delete wait through the pool's long outage retry window.
    if (!postgresClient.isConnected()) {
      this.logger.warn(`[AgentTranscriptRuntime] Preserved transcript for recovery while Postgres is unavailable (${ threadId })`);
      return;
    }

    let drainedWithinBudget: boolean;
    try {
      drainedWithinBudget = await this.drainWithinBudget(threadId, pendingFile, deadline);
    } catch (error) {
      const name = error instanceof Error ? error.name : 'UnknownError';
      this.logger.warn(`[AgentTranscriptRuntime] Transcript drain failed before history delete (${ name }, ${ threadId })`);
      drainedWithinBudget = true;
    }
    if (!drainedWithinBudget) {
      this.logger.warn(`[AgentTranscriptRuntime] Deletion drain exceeded its budget; pending file retained (${ threadId })`);
      return;
    }

    if (!postgresClient.isConnected()) {
      this.logger.warn(`[AgentTranscriptRuntime] Preserved transcript for recovery after a Postgres disconnect (${ threadId })`);
      return;
    }

    try {
      const info = await this.fileReader.inspect(pendingFile);
      const cursorResult = info.fileSize === 0
        ? { completed: true as const, value: null }
        : await this.withDeadline(this.repository.getCursor(threadId), deadline);
      if (!cursorResult.completed) {
        if (postgresClient.isConnected()) this.wakeupQueue.notify(threadId, pendingFile);
        this.logger.warn(`[AgentTranscriptRuntime] Could not verify transcript before the delete budget expired (${ threadId })`);
        return;
      }
      const cursor = cursorResult.value;
      const fullyIngested = info.fileSize === 0 || Boolean(
        cursor && cursor.file_identity === info.fileIdentity && cursor.byte_offset === info.fileSize,
      );
      if (fullyIngested) {
        const deletedCursor = await this.withDeadline(this.repository.deleteCursor(threadId, info.fileIdentity), deadline);
        if (!deletedCursor.completed) {
          this.logger.warn(`[AgentTranscriptRuntime] Cursor cleanup exceeded the delete budget; pending file retained (${ threadId })`);
          return;
        }
        await fs.unlink(pendingFile).catch(error => {
          if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
        });
        return;
      }
      await this.moveToPending(threadId, pendingFile, info.fileIdentity, true, true, deadline);
    } catch (error) {
      if ((error as NodeJS.ErrnoException)?.code === 'ENOENT') {
        this.wakeupQueue.cancel(threadId);
        return;
      }
      const name = error instanceof Error ? error.name : 'UnknownError';
      this.logger.warn(`[AgentTranscriptRuntime] Could not verify transcript before history delete; keeping file (${ name }, ${ threadId })`);
      await this.moveToPending(threadId, pendingFile, undefined, true, true, deadline).catch(() => undefined);
    }
  }

  dispose(): void {
    this.removeAvailabilityListener();
    this.wakeupQueue.dispose();
    if (this.recoveryRetryTimer) clearTimeout(this.recoveryRetryTimer);
    this.recoveryRetryTimer = null;
    if (this.retentionTimer) clearInterval(this.retentionTimer);
    this.retentionTimer = null;
  }

  private scanAfterDatabaseAvailable(): void {
    if (this.recoveryRetryTimer) {
      clearTimeout(this.recoveryRetryTimer);
      this.recoveryRetryTimer = null;
    }
    if (this.scanPromise) {
      this.scanAgain = true;
      return;
    }
    this.scanPromise = this.backfillService.scanRecovery()
      .then(counts => {
        if (counts.errors > 0 || counts.pausedForDisk || counts.pausedForCapacity) {
          if (counts.errors > 0) this.logger.warn(`[AgentTranscriptRuntime] Recovery scan completed with ${ counts.errors } file errors`);
          this.scheduleRecoveryRetry();
        } else {
          this.recoveryAttempts = 0;
        }
      })
      .catch(error => {
        const name = error instanceof Error ? error.name : 'UnknownError';
        this.logger.error(`[AgentTranscriptRuntime] Recovery scan failed (${ name })`);
        this.scheduleRecoveryRetry();
      })
      .finally(() => {
        this.scanPromise = null;
        if (this.scanAgain) {
          this.scanAgain = false;
          queueMicrotask(() => this.scanAfterDatabaseAvailable());
        }
      });
  }

  private async moveToPending(
    threadId: string,
    logFile: string,
    fileIdentity?: string,
    notify = true,
    updateCursor = true,
    deadlineMs?: number,
  ): Promise<string> {
    const identity = fileIdentity ?? (await this.fileReader.inspect(logFile)).fileIdentity;
    const pendingFile = await this.pendingFileStore.move(threadId, logFile, identity);
    if (updateCursor && postgresClient.isConnected()) {
      try {
        const update = this.repository.updateCursorLogFile(threadId, pendingFile);
        if (deadlineMs === undefined) await update;
        else await this.withDeadline(update, deadlineMs);
      } catch {
        // If Postgres is down, the pending filename contains the exact thread id
        // so the recovery scan can resolve it after the database returns.
      }
    }
    if (notify) {
      if (postgresClient.isConnected()) this.wakeupQueue.notify(threadId, pendingFile);
      this.logger.warn(`[AgentTranscriptRuntime] Preserved incomplete transcript in pending recovery storage (${ threadId })`);
    }
    return pendingFile;
  }

  private async drainWithinBudget(threadId: string, logFile: string, deadlineMs: number): Promise<boolean> {
    if (deadlineMs <= this.clock.now().getTime()) {
      if (postgresClient.isConnected()) this.wakeupQueue.notify(threadId, logFile);
      return false;
    }

    const drain = this.ingestor.drainThreadUntil(threadId, logFile, deadlineMs);
    const outcome = await this.withDeadline(drain, deadlineMs);
    const completed = outcome.completed;
    if (!completed) {
      void drain.then(() => {
        if (postgresClient.isConnected()) this.wakeupQueue.notify(threadId, logFile);
      }).catch(() => undefined);
    }
    return completed;
  }

  private async withDeadline<T>(
    operation: Promise<T>,
    deadlineMs: number,
  ): Promise<{ completed: true; value: T } | { completed: false }> {
    const remainingMs = Math.max(0, deadlineMs - this.clock.now().getTime());
    if (remainingMs === 0) {
      void operation.catch(() => undefined);
      return { completed: false };
    }
    let timer: ReturnType<typeof setTimeout> | null = null;
    try {
      return await Promise.race([
        operation.then(value => ({ completed: true as const, value })),
        new Promise<{ completed: false }>(resolve => {
          timer = setTimeout(() => resolve({ completed: false }), remainingMs);
        }),
      ]);
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  private scheduleRecoveryRetry(): void {
    if (this.recoveryRetryTimer) return;
    this.recoveryAttempts += 1;
    const delayMs = Math.min(30_000, 500 * (2 ** Math.min(this.recoveryAttempts, 6)));
    this.recoveryRetryTimer = setTimeout(() => {
      this.recoveryRetryTimer = null;
      this.scanAfterDatabaseAvailable();
    }, delayMs);
    (this.recoveryRetryTimer as NodeJS.Timeout).unref?.();
  }

  private async runRetentionSweep(): Promise<void> {
    if (!postgresClient.isConnected() || this.retentionSweepRunning) return;
    this.retentionSweepRunning = true;
    try {
      const wasPaused = this.diskSpaceGuard.isPaused();
      const canIngest = await this.diskSpaceGuard.canIngest();
      if (wasPaused && canIngest) this.scanAfterDatabaseAvailable();
      await this.retentionService.runOnce();
    } catch (error) {
      const name = error instanceof Error ? error.name : 'UnknownError';
      this.logger.error(`[AgentTranscriptRuntime] Transcript retention sweep failed (${ name })`);
    } finally {
      this.retentionSweepRunning = false;
    }
  }
}
