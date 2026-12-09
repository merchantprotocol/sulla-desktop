// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import { AgentTranscriptRepository } from '../database/models/AgentTranscriptRepository';
import { postgresClient } from '../database/PostgresClient';
import { AgentTranscriptBackfillService, type AgentTranscriptBackfillCounts } from './AgentTranscriptBackfillService';
import { AgentTranscriptFileReader } from './AgentTranscriptFileReader';
import { AgentTranscriptIngestor, RepositoryTranscriptJobTaskLookup, type TranscriptLogger } from './AgentTranscriptIngestor';
import { AgentTranscriptWakeupQueue } from './AgentTranscriptWakeupQueue';
import { WalletProvenanceFilter } from './WalletProvenanceFilter';

export interface AgentTranscriptRuntimePort {
  startRecoveryScan(): void;
  notify(threadId: string, logFile: string): void;
  backfill(days?: number): Promise<AgentTranscriptBackfillCounts>;
  drainBeforeDelete(threadId: string, logFile: string, waitMs?: number): Promise<void>;
}

export class AgentTranscriptRuntime implements AgentTranscriptRuntimePort {
  private readonly repository: AgentTranscriptRepository;
  private readonly ingestor: AgentTranscriptIngestor;
  private readonly wakeupQueue: AgentTranscriptWakeupQueue;
  private readonly backfillService: AgentTranscriptBackfillService;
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
    this.ingestor = new AgentTranscriptIngestor(
      this.repository,
      new AgentTranscriptFileReader(),
      new RepositoryTranscriptJobTaskLookup(this.repository),
      new WalletProvenanceFilter(),
      this.logger,
      this.clock,
    );
    this.wakeupQueue = new AgentTranscriptWakeupQueue(this.ingestor, this.logger);
    this.backfillService = new AgentTranscriptBackfillService(logsDir, this.ingestor, this.logger, this.clock);
    this.removeAvailabilityListener = postgresClient.onAvailable(() => this.scanAfterDatabaseAvailable());
  }

  startRecoveryScan(): void {
    this.scanAfterDatabaseAvailable();
  }

  notify(threadId: string, logFile: string): void {
    this.wakeupQueue.notify(threadId, logFile);
  }

  async backfill(days = 30): Promise<AgentTranscriptBackfillCounts> {
    return this.backfillService.backfill(days);
  }

  async drainBeforeDelete(threadId: string, logFile: string, waitMs = 2000): Promise<void> {
    let timer: ReturnType<typeof setTimeout> | null = null;
    let timedOut = false;
    const deadline = this.clock.now().getTime() + waitMs;
    const drain = (async() => {
      let hasMore = true;
      while (hasMore && this.clock.now().getTime() < deadline) {
        const summary = await this.ingestor.drainThread(threadId, logFile);
        hasMore = summary.hasMore;
      }
    })();
    const timeout = new Promise<void>(resolve => {
      timer = setTimeout(() => {
        timedOut = true;
        resolve();
      }, waitMs);
    });
    try {
      await Promise.race([drain, timeout]);
      if (timedOut) this.logger.warn(`[AgentTranscriptRuntime] Transcript drain timed out before history delete (${ threadId })`);
    } catch (error) {
      const name = error instanceof Error ? error.name : 'UnknownError';
      this.logger.warn(`[AgentTranscriptRuntime] Transcript drain failed before history delete (${ name }, ${ threadId })`);
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  dispose(): void {
    this.removeAvailabilityListener();
    if (this.recoveryRetryTimer) clearTimeout(this.recoveryRetryTimer);
    this.recoveryRetryTimer = null;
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
    this.scanPromise = this.backfillService.scanAll()
      .then(counts => {
        if (counts.errors > 0) {
          this.logger.warn(`[AgentTranscriptRuntime] Recovery scan completed with ${ counts.errors } file errors`);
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
}
