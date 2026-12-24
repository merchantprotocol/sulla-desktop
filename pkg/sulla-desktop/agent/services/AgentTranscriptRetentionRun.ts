// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import type { AgentTranscriptStorageSessionPort, TranscriptPartition } from '../database/models/AgentTranscriptPartitionRepository';
import { AgentTranscriptPartitionPlanner, type PartitionDropRule } from './AgentTranscriptPartitionPlanner';

export interface TranscriptRetentionRunInput {
  capBytes:      number | null;
  maxAgeDays:    number;
  horizonDays:   number;
  pressure:      'normal' | 'emergency' | 'critical';
  rowBatchSize:  number;
  now:           () => Date;
  /** Monotonic milliseconds for the run budget. */
  elapsedNow:    () => number;
  deadline:      number;
  yieldBetween:  () => Promise<void>;
}

/** Where a run reports failures that must never stay quiet (inserts depend on them). */
export interface TranscriptRetentionRunLogger {
  warn(message: string, ...args: unknown[]): void;
  error?(message: string, ...args: unknown[]): void;
}

export interface TranscriptRetentionRunOutcome {
  rules:             Array<PartitionDropRule | 'legacy'>;
  rowsRemoved:       number;
  bytesBefore:       number;
  bytesAfter:        number;
  returnedBytes:     number;
  partitionsDropped: number;
  partitionsCreated: number;
  liveRowsMoved:     number;
  legacyRowsCopied:  number;
  legacyDropped:     boolean;
  budgetYielded:     boolean;
  /** Set when a step stopped early (lock wait, timeout, rows still locked); the next run retries. */
  deferredReason:    string | null;
  /** Set when partitions ahead could not be created; inserts fail once the lookahead runs out. */
  partitionsAheadError: string | null;
}

/**
 * One retention pass on a session that already holds the run lock:
 * keep partitions created ahead (first, isolated from every later step),
 * finish interrupted detaches, drain the
 * pre-partitioning table, drop whole old partitions for the age and cap
 * rules, then trim rows past the age horizon by event time. Every step is
 * bounded by the run deadline and is safe to repeat after a crash.
 */
export class AgentTranscriptRetentionRun {
  static readonly LEGACY_BATCH_ROWS = 500;
  static readonly LEGACY_MEASURE_EVERY = 10;
  static readonly MOVE_BATCH_ROWS = 2_000;
  private static readonly RETRYABLE_CODES = new Set(['55P03', '57014', '40P01', '40001']);

  private readonly outcome: TranscriptRetentionRunOutcome = {
    rules:             [],
    rowsRemoved:       0,
    bytesBefore:       0,
    bytesAfter:        0,
    returnedBytes:     0,
    partitionsDropped: 0,
    partitionsCreated: 0,
    liveRowsMoved:     0,
    legacyRowsCopied:  0,
    legacyDropped:     false,
    budgetYielded:     false,
    deferredReason:    null,
    partitionsAheadError: null,
  };

  constructor(
    private readonly session: AgentTranscriptStorageSessionPort,
    private readonly planner: AgentTranscriptPartitionPlanner,
    private readonly input: TranscriptRetentionRunInput,
    private readonly logger: TranscriptRetentionRunLogger = console,
  ) {}

  async execute(): Promise<TranscriptRetentionRunOutcome> {
    // First and on its own: there is no DEFAULT partition, so once the
    // lookahead runs out every insert fails. No detach/drop problem may skip it.
    await this.ensurePartitionsAheadGuarded();
    this.outcome.bytesBefore = await this.measureTotal();
    try {
      this.outcome.returnedBytes += await this.session.finalizePendingDetaches();
      this.outcome.returnedBytes += await this.session.dropOrphanPartitions();
      await this.drainLegacy();
      await this.dropWholePartitions();
      await this.trimRowsPastHorizon();
    } catch (error) {
      if (!this.isRetryable(error)) throw error;
      this.outcome.deferredReason = `db_${ (error as { code?: string }).code }`;
    }
    this.outcome.bytesAfter = await this.measureTotal();
    if (this.outcome.rowsRemoved > 0 || this.outcome.returnedBytes > 0) {
      await this.session.recordPruneOutcome(this.ruleLabel(), this.outcome.returnedBytes);
    }
    return this.outcome;
  }

  ruleLabel(): string {
    return this.outcome.rules.length > 0 ? [...new Set(this.outcome.rules)].join('+') : 'none';
  }

  private async ensurePartitionsAheadGuarded(): Promise<void> {
    try {
      await this.ensurePartitionsAhead();
    } catch (error) {
      const code = (error as { code?: string } | null)?.code ?? (error instanceof Error ? error.name : 'unknown');
      this.outcome.partitionsAheadError = code;
      this.outcome.deferredReason ??= `partitions_ahead_${ code }`;
      const report = this.logger.error ?? this.logger.warn;
      report.call(this.logger, `[AgentTranscriptStorage] Could not create transcript partitions ahead (${ code }); transcript inserts fail once the ${ AgentTranscriptPartitionPlanner.LOOKAHEAD_HOURS } h lookahead runs out. Retrying next run; writers create a covering partition on demand.`);
    }
  }

  private async ensurePartitionsAhead(): Promise<void> {
    const partitions = await this.session.listPartitions();
    const width = this.planner.widthHours(this.input.capBytes, this.input.maxAgeDays);
    for (const range of this.planner.rangesToCreate(partitions, this.input.now(), width)) {
      if (await this.session.createPartition(range.lowerAt, range.upperAt)) this.outcome.partitionsCreated += 1;
    }
  }

  /**
   * Copies rows of live jobs first (kept until 2x the cap, T2), then only the
   * newest legacy rows that fit the copy budget (90% of the cap, less when the
   * disk is low; see legacyCopyBudgetBytes), then drops the legacy table so
   * its files return to the disk at once.
   */
  private async drainLegacy(): Promise<void> {
    const state = await this.session.readLegacyDrain();
    if (!state.legacyExists) return;
    const first = (await this.session.listPartitions())[0];
    if (!first) return;
    let partitionedBytes = await this.partitionedBytes();
    const live = await this.copyLiveJobRows(first.lowerAt, partitionedBytes);
    if (live === null) return;
    partitionedBytes = live;

    const target = this.planner.legacyCopyBudgetBytes(this.input.capBytes, this.input.pressure);
    let finished = target === 0;
    let batches = 0;
    while (!finished) {
      if (this.outOfTime()) return;
      if (target !== null && partitionedBytes >= target) break;
      const batch = await this.session.copyLegacyBatch({
        horizonDays:    this.input.horizonDays,
        limit:          AgentTranscriptRetentionRun.LEGACY_BATCH_ROWS,
        minRetentionAt: first.lowerAt,
      });
      this.outcome.legacyRowsCopied += batch.copiedRows;
      batches += 1;
      if (batch.scannedRows === 0) finished = true;
      else if (batches % AgentTranscriptRetentionRun.LEGACY_MEASURE_EVERY === 0) partitionedBytes = await this.partitionedBytes();
      else partitionedBytes += batch.copiedBytes;
      await this.input.yieldBetween();
    }

    this.outcome.returnedBytes += await this.session.dropLegacy();
    this.outcome.legacyDropped = true;
    this.outcome.rules.push('legacy');
  }

  /**
   * Copies legacy rows of queued/running/parked jobs, up to the live-job
   * ceiling (2x the cap). Returns the partitioned size afterwards, or null
   * when the run ran out of time (the legacy table must not be dropped yet).
   */
  private async copyLiveJobRows(minRetentionAt: Date, startBytes: number): Promise<number | null> {
    const ceiling = this.planner.liveJobCopyCeilingBytes(this.input.capBytes, this.input.pressure);
    if (ceiling === 0) return startBytes;
    const jobIds = await this.session.listLiveJobIds();
    let partitionedBytes = startBytes;
    while (jobIds.length > 0) {
      if (this.outOfTime()) return null;
      if (ceiling !== null && partitionedBytes >= ceiling) break;
      const batch = await this.session.copyLegacyLiveJobBatch({
        jobIds, limit: AgentTranscriptRetentionRun.LEGACY_BATCH_ROWS, minRetentionAt,
      });
      this.outcome.legacyRowsCopied += batch.copiedRows;
      partitionedBytes += batch.copiedBytes;
      // Selected rows are copied or were stored meanwhile by a writer; either way the next select skips them.
      if (batch.scannedRows === 0) break;
      await this.input.yieldBetween();
    }
    return partitionedBytes;
  }

  private async dropWholePartitions(): Promise<void> {
    let trimming = false;
    for (;;) {
      if (this.outOfTime()) return;
      const partitions = (await this.session.listPartitions()).filter(partition => !partition.detachPending);
      const decision = this.planner.nextDrop({
        partitions,
        totalBytes:  partitions.reduce((sum, partition) => sum + partition.totalBytes, 0),
        capBytes:    this.input.capBytes,
        horizonDays: this.input.horizonDays,
        now:         this.input.now(),
        trimming,
      });
      if (!decision) return;
      if (decision.rule === 'cap') trimming = true;
      const partition = partitions.find(item => item.name === decision.partition.name) as TranscriptPartition;

      if (!decision.includeLiveJobs && !await this.evacuateLiveJobs(partition)) return;
      const dropped = await this.session.dropPartition(partition);
      this.outcome.rowsRemoved += dropped.rows;
      this.outcome.returnedBytes += dropped.bytes;
      this.outcome.partitionsDropped += 1;
      this.outcome.rules.push(decision.rule);
    }
  }

  /** Moves rows of live jobs out of a partition before it is dropped. False means try again next run. */
  private async evacuateLiveJobs(partition: TranscriptPartition): Promise<boolean> {
    for (;;) {
      if (this.outOfTime()) return false;
      const moved = await this.session.moveLiveJobRowsForward(partition, AgentTranscriptRetentionRun.MOVE_BATCH_ROWS);
      this.outcome.liveRowsMoved += moved;
      if (moved === 0) break;
      await this.input.yieldBetween();
    }
    if (await this.session.hasLiveJobRows(partition)) {
      // A writer holds some of those rows right now (job link update); never wait on it.
      this.outcome.deferredReason = 'live_rows_locked';
      return false;
    }
    return true;
  }

  private async trimRowsPastHorizon(): Promise<void> {
    for (;;) {
      if (this.outOfTime()) return;
      const deleted = await this.session.deleteRowsOlderThan(this.input.horizonDays, this.input.rowBatchSize);
      this.outcome.rowsRemoved += deleted;
      if (deleted > 0) this.outcome.rules.push('age');
      if (deleted < this.input.rowBatchSize) return;
      await this.input.yieldBetween();
    }
  }

  private async partitionedBytes(): Promise<number> {
    return (await this.session.listPartitions()).reduce((sum, partition) => sum + partition.totalBytes, 0);
  }

  private async measureTotal(): Promise<number> {
    const legacy = await this.session.readLegacyDrain();
    return await this.partitionedBytes() + (legacy.legacyExists ? legacy.legacyBytes : 0);
  }

  private outOfTime(): boolean {
    if (this.input.elapsedNow() < this.input.deadline) return false;
    this.outcome.budgetYielded = true;
    return true;
  }

  private isRetryable(error: unknown): boolean {
    const code = (error as { code?: string } | null)?.code;
    return typeof code === 'string' && AgentTranscriptRetentionRun.RETRYABLE_CODES.has(code);
  }
}
