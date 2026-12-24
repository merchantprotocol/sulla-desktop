// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import type { ProviderUsageBackfillStateRepository } from '../../Repositories/ProviderUsageBackfillStateRepository';
import type { ProviderUsageLedgerBackfill } from './ProviderUsageLedgerBackfill';

export interface LedgerBackfillLogger {
  info?(message: string): void;
  warn(message: string): void;
}

export interface LedgerBackfillTimers {
  /** Resolves after `ms`; the pause between thread batches. */
  pause(ms: number): Promise<void>;
  /** Schedules one retry; returns a cancel function. Must not keep the process alive. */
  schedule(ms: number, callback: () => void): () => void;
}

export interface LedgerBackfillRunResult {
  batches: number;
  inserted: number;
  completed: boolean;
}

export interface LedgerBackfillOptions {
  retentionDays?: number;
  threadBatchSize?: number;
  pauseMs?: number;
  maxBatches?: number;
  retryMs?: number;
  maxRetries?: number;
}

/**
 * One-time, background, resumable import of usage history into `provider_usage_records`
 * (formerly done inside migration 0211, where a timeout blocked every later migration).
 *
 * Started after migrations. The first run fixes the retention horizon in
 * `provider_usage_backfill_state`; the legacy blobs import once (flagged), then whole-thread
 * batches import in ascending thread id order with the cursor saved after each batch, so a
 * restart resumes after the last committed batch. Ledger dedupe keys make any overlap with a
 * crashed batch or with live recording a no-op. A failure retries a bounded number of times;
 * the next app start resumes from the saved cursor either way.
 */
export class ProviderUsageLedgerBackfillService {
  static readonly defaultRetentionDays = 31;
  static readonly defaultThreadBatchSize = 25;
  static readonly defaultPauseMs = 25;
  static readonly defaultRetryMs = 60_000;
  static readonly defaultMaxRetries = 10;

  private running: Promise<LedgerBackfillRunResult> | null = null;
  private done = false;
  private retries = 0;
  private cancelRetry: (() => void) | null = null;

  constructor(
    private readonly backfill: ProviderUsageLedgerBackfill,
    private readonly state: ProviderUsageBackfillStateRepository,
    private readonly logger: LedgerBackfillLogger,
    private readonly timers: LedgerBackfillTimers,
    private readonly now: () => Date = () => new Date(),
    private readonly options: LedgerBackfillOptions = {},
  ) {}

  /** Fire-and-forget start after migrations; failures retry (bounded) and never throw. */
  start(): void {
    if (this.done || this.cancelRetry) return;
    this.run()
      .then((result) => { if (result.completed) this.done = true })
      .catch((error) => {
        this.logger.warn(`[ProviderUsageLedgerBackfill] Import paused (${ this.errorName(error) }); it resumes from its saved cursor`);
        if (this.retries >= (this.options.maxRetries ?? ProviderUsageLedgerBackfillService.defaultMaxRetries)) return;
        this.retries += 1;
        this.cancelRetry = this.timers.schedule(this.options.retryMs ?? ProviderUsageLedgerBackfillService.defaultRetryMs, () => {
          this.cancelRetry = null;
          this.start();
        });
      });
  }

  /** Runs (or joins) the import until it completes or reaches `maxBatches` thread batches. */
  run(): Promise<LedgerBackfillRunResult> {
    this.running ??= this.runOnce().finally(() => { this.running = null });
    return this.running;
  }

  dispose(): void {
    this.cancelRetry?.();
    this.cancelRetry = null;
  }

  private async runOnce(): Promise<LedgerBackfillRunResult> {
    const retentionDays = this.options.retentionDays ?? ProviderUsageLedgerBackfillService.defaultRetentionDays;
    const batchSize = Math.max(1, Math.floor(this.options.threadBatchSize ?? ProviderUsageLedgerBackfillService.defaultThreadBatchSize));
    const pauseMs = this.options.pauseMs ?? ProviderUsageLedgerBackfillService.defaultPauseMs;
    const maxBatches = this.options.maxBatches ?? Number.POSITIVE_INFINITY;

    const state = await this.state.ensure(new Date(this.now().getTime() - retentionDays * 86_400_000));
    if (state.completed) return { batches: 0, inserted: 0, completed: true };

    let inserted = 0;
    if (!state.legacyDone) {
      const legacy = await this.backfill.importLegacy(state.horizon);
      await this.state.markLegacyDone(legacy.inserted);
      inserted += legacy.inserted;
      this.logger.info?.(`[ProviderUsageLedgerBackfill] Legacy import ${ JSON.stringify(legacy) }`);
    }

    let cursor = state.threadCursor;
    let batches = 0;
    while (batches < maxBatches) {
      const threadIds = await this.backfill.nextThreadBatch(state.horizon, cursor, batchSize);
      if (threadIds.length === 0) {
        await this.state.markCompleted();
        this.logger.info?.(`[ProviderUsageLedgerBackfill] Import complete: ${ state.rowsInserted + inserted } rows over ${ state.threadBatches + batches } thread batches`);
        return { batches, inserted, completed: true };
      }
      const report = await this.backfill.importThreadBatch(threadIds, state.horizon);
      cursor = threadIds[threadIds.length - 1];
      await this.state.advance(cursor, report.inserted);
      inserted += report.inserted;
      batches += 1;
      if (pauseMs > 0) await this.timers.pause(pauseMs);
    }
    return { batches, inserted, completed: false };
  }

  private errorName(error: unknown): string {
    return error instanceof Error ? error.name : 'Error';
  }
}
