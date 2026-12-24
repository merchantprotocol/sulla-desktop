// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import { performance } from 'node:perf_hooks';
import { setTimeout as delay } from 'node:timers/promises';

import { AgentTranscriptPartitionRepository } from '../database/models/AgentTranscriptPartitionRepository';
import type { AgentTranscriptRepositoryPort } from '../database/models/AgentTranscriptRepository';
import { AgentTranscriptPartitionPlanner } from './AgentTranscriptPartitionPlanner';
import { AgentTranscriptRetentionRun, type TranscriptRetentionRunOutcome } from './AgentTranscriptRetentionRun';
import { AgentTranscriptStoragePolicy } from './AgentTranscriptStoragePolicy';
import { AgentTranscriptStorageSettingsReader } from './AgentTranscriptStorageSettingsReader';
import type { TranscriptDiskPressureMode } from './AgentTranscriptDiskSpaceGuard';

export interface TranscriptRetentionLogger {
  info?(message: string, ...args: unknown[]): void;
  warn(message: string, ...args: unknown[]): void;
  error?(message: string, ...args: unknown[]): void;
}

export interface TranscriptRetentionRunClock {
  now(): number;
}

/** Swappable collaborators (tests inject fakes); production builds the real ones. */
export interface TranscriptRetentionCollaborators {
  storage:   Pick<AgentTranscriptPartitionRepository, 'withRunSession'>;
  settings:  Pick<AgentTranscriptStorageSettingsReader, 'read'>;
  planner:   AgentTranscriptPartitionPlanner;
  wallClock: { now(): Date };
}

/**
 * Keeps agent transcripts under the Settings cap and age horizon, and hands
 * freed space back to the VM disk by dropping whole time partitions.
 *
 * One scheduler (AgentTranscriptRuntime's interval, guarded in-process)
 * calls runOnce; a cluster-wide advisory lock keeps it to one run at a time
 * across processes. Settings are read at the start of every run, so a change
 * applies on the next run with no restart. Work happens in small batches with
 * short lock and statement timeouts, so transcript writes never wait behind it.
 */
export class AgentTranscriptRetentionService {
  private static readonly MAX_RUN_MS = 40_000;
  private static readonly BETWEEN_BATCH_YIELD_MS = 25;
  private readonly collaborators: TranscriptRetentionCollaborators;

  constructor(
    private readonly repository: Pick<AgentTranscriptRepositoryPort, 'getStorageStats'>,
    private readonly policy: AgentTranscriptStoragePolicy,
    private readonly logger: TranscriptRetentionLogger,
    private readonly runClock: TranscriptRetentionRunClock = { now: () => performance.now() },
    private readonly yieldBetweenBatches: (milliseconds: number) => Promise<void> = delay,
    collaborators: Partial<TranscriptRetentionCollaborators> = {},
  ) {
    this.collaborators = {
      storage:   collaborators.storage ?? new AgentTranscriptPartitionRepository(),
      settings:  collaborators.settings ?? new AgentTranscriptStorageSettingsReader(),
      planner:   collaborators.planner ?? new AgentTranscriptPartitionPlanner(),
      wallClock: collaborators.wallClock ?? { now: () => new Date() },
    };
  }

  async runOnce(pressure: TranscriptDiskPressureMode = 'normal'): Promise<{ deletedRows: number; liveBytes: number; tableBytes: number }> {
    const { storage, settings, planner, wallClock } = this.collaborators;
    const limits = await settings.read();
    const lowDisk = pressure === 'emergency' || pressure === 'critical';
    const horizonDays = planner.horizonDays(limits.settings.agentTranscriptMaxAgeDays, lowDisk);
    const startedAt = this.runClock.now();

    const outcome = await storage.withRunSession(session => new AgentTranscriptRetentionRun(session, planner, {
      capBytes:     limits.capBytes,
      maxAgeDays:   limits.settings.agentTranscriptMaxAgeDays,
      horizonDays,
      pressure:     pressure === 'critical' ? 'critical' : lowDisk ? 'emergency' : 'normal',
      rowBatchSize: this.policy.retentionBatchSize,
      now:          () => wallClock.now(),
      elapsedNow:   () => this.runClock.now(),
      deadline:     startedAt + AgentTranscriptRetentionService.MAX_RUN_MS,
      yieldBetween: () => this.yieldBetweenBatches(AgentTranscriptRetentionService.BETWEEN_BATCH_YIELD_MS),
    }, this.logger).execute());

    if (outcome) this.log(outcome, limits.capBytes, horizonDays, pressure);
    const size = await this.repository.getStorageStats();
    return { deletedRows: outcome?.rowsRemoved ?? 0, liveBytes: size.liveBytes, tableBytes: size.tableBytes };
  }

  /** One structured line per run that changed something or is still over the cap; quiet otherwise (runs every minute). */
  private log(outcome: TranscriptRetentionRunOutcome, capBytes: number | null, horizonDays: number, pressure: TranscriptDiskPressureMode): void {
    const overCap = capBytes !== null && outcome.bytesAfter > capBytes;
    const changed = outcome.rowsRemoved > 0 || outcome.returnedBytes > 0 || outcome.legacyRowsCopied > 0 || outcome.liveRowsMoved > 0;
    if (!changed && !overCap && !outcome.deferredReason && !outcome.budgetYielded) return;
    const rule = outcome.rules.length > 0 ? [...new Set(outcome.rules)].join('+') : 'none';
    const line = `[AgentTranscriptStorage] rule=${ rule } rows_removed=${ outcome.rowsRemoved } bytes_before=${ outcome.bytesBefore } bytes_after=${ outcome.bytesAfter } physical_bytes_returned=${ outcome.returnedBytes } cap_bytes=${ capBytes ?? 'none' } max_age_days=${ horizonDays } pressure=${ pressure } partitions_dropped=${ outcome.partitionsDropped } partitions_created=${ outcome.partitionsCreated } live_rows_moved=${ outcome.liveRowsMoved } legacy_rows_copied=${ outcome.legacyRowsCopied } legacy_dropped=${ outcome.legacyDropped } budget_yielded=${ outcome.budgetYielded } deferred=${ outcome.deferredReason ?? 'none' } over_cap=${ overCap }`;
    if (overCap || outcome.deferredReason) this.logger.warn(line);
    else this.logger.info?.(line);
  }
}
