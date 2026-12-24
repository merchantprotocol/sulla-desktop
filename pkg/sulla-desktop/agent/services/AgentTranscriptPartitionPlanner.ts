// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { AgentTranscriptStoragePolicy } from './AgentTranscriptStoragePolicy';

export interface PlannedPartition {
  name:       string;
  lowerAt:    Date;
  upperAt:    Date;
  totalBytes: number;
}

export type PartitionDropRule = 'age' | 'cap';

export interface PartitionDropDecision {
  partition: PlannedPartition;
  rule:      PartitionDropRule;
  /** True when total size is past 2x the cap: rows of live jobs go too, so the cap stays a real ceiling. */
  includeLiveJobs: boolean;
}

export interface PartitionPlanInput {
  partitions:  readonly PlannedPartition[];
  /** Every partition plus any not-yet-drained legacy table. */
  totalBytes:  number;
  capBytes:    number | null;
  horizonDays: number;
  now:         Date;
  /** True once this run has started trimming for the cap: keep going down to 90% of it. */
  trimming?:   boolean;
}

/**
 * Pure partition arithmetic for transcript retention: how wide new
 * partitions are, which ranges still need creating, and which whole old
 * partition to drop next. No I/O, so every rule is unit-testable.
 */
export class AgentTranscriptPartitionPlanner {
  static readonly HOUR_MS = 3_600_000;
  /** Allowed widths; small caps need narrow partitions so one drop is a small step. */
  static readonly WIDTH_HOURS = [2, 6, 24, 72, 168] as const;
  /** Keep roughly this many partitions inside the age window at most. */
  static readonly MAX_PARTITIONS_IN_WINDOW = 60;
  static readonly LOOKAHEAD_HOURS = 48;
  static readonly SMALL_CAP_BYTES = 1024 ** 3;
  static readonly MEDIUM_CAP_BYTES = 8 * 1024 ** 3;
  /** Width of the one partition a writer creates when its row has no home (retention then extends from it). */
  static readonly FALLBACK_WIDTH_HOURS = 2;

  /** Effective age horizon: the setting, capped at the emergency horizon while the disk is low. */
  horizonDays(maxAgeDays: number, lowDisk: boolean): number {
    return lowDisk ? Math.min(maxAgeDays, AgentTranscriptStoragePolicy.EMERGENCY_RETENTION_AGE_DAYS) : maxAgeDays;
  }

  widthHours(capBytes: number | null, maxAgeDays: number): number {
    const capWidth = capBytes === null ? 24
      : capBytes <= AgentTranscriptPartitionPlanner.SMALL_CAP_BYTES ? 2
        : capBytes <= AgentTranscriptPartitionPlanner.MEDIUM_CAP_BYTES ? 6 : 24;
    const ageWidth = Math.ceil((maxAgeDays * 24) / AgentTranscriptPartitionPlanner.MAX_PARTITIONS_IN_WINDOW);
    const wanted = Math.max(capWidth, ageWidth);
    return AgentTranscriptPartitionPlanner.WIDTH_HOURS.find(width => width >= wanted)
      ?? AgentTranscriptPartitionPlanner.WIDTH_HOURS[AgentTranscriptPartitionPlanner.WIDTH_HOURS.length - 1];
  }

  /** Ranges to create so that [now, now + lookahead) is covered; contiguous after the last existing partition. */
  rangesToCreate(partitions: readonly PlannedPartition[], now: Date, widthHours: number): Array<{ lowerAt: Date; upperAt: Date }> {
    const stepMs = widthHours * AgentTranscriptPartitionPlanner.HOUR_MS;
    const horizonEnd = now.getTime() + AgentTranscriptPartitionPlanner.LOOKAHEAD_HOURS * AgentTranscriptPartitionPlanner.HOUR_MS;
    const currentHour = Math.floor(now.getTime() / AgentTranscriptPartitionPlanner.HOUR_MS) * AgentTranscriptPartitionPlanner.HOUR_MS;
    const lastUpper = partitions.reduce((max, partition) => Math.max(max, partition.upperAt.getTime()), Number.NEGATIVE_INFINITY);
    // After a long shutdown there is a gap: start at the current hour so new rows always have a home.
    let lower = Number.isFinite(lastUpper) && lastUpper > currentHour ? lastUpper : currentHour;
    const ranges: Array<{ lowerAt: Date; upperAt: Date }> = [];
    while (lower < horizonEnd) {
      ranges.push({ lowerAt: new Date(lower), upperAt: new Date(lower + stepMs) });
      lower += stepMs;
    }
    return ranges;
  }

  /**
   * The parts of [lowerAt, upperAt) no existing partition covers, in order.
   * Creating only these never overlaps a partition another session attached
   * meanwhile (the writer fallback and a retention run can race).
   */
  freeRanges(range: { lowerAt: Date; upperAt: Date }, partitions: readonly Pick<PlannedPartition, 'lowerAt' | 'upperAt'>[]): Array<{ lowerAt: Date; upperAt: Date }> {
    const end = range.upperAt.getTime();
    let cursor = range.lowerAt.getTime();
    const free: Array<{ lowerAt: Date; upperAt: Date }> = [];
    const sorted = [...partitions].sort((left, right) => left.lowerAt.getTime() - right.lowerAt.getTime());
    for (const partition of sorted) {
      if (cursor >= end) break;
      const lower = partition.lowerAt.getTime();
      const upper = partition.upperAt.getTime();
      if (upper <= cursor || lower >= end) continue;
      if (lower > cursor) free.push({ lowerAt: new Date(cursor), upperAt: new Date(lower) });
      cursor = Math.max(cursor, upper);
    }
    if (cursor < end) free.push({ lowerAt: new Date(cursor), upperAt: new Date(end) });
    return free;
  }

  /** The free range a writer creates so a row stamped `at` has a partition, or null when one already covers it. */
  coveringRange(partitions: readonly Pick<PlannedPartition, 'lowerAt' | 'upperAt'>[], at: Date): { lowerAt: Date; upperAt: Date } | null {
    const hour = AgentTranscriptPartitionPlanner.HOUR_MS;
    const lower = Math.floor(at.getTime() / hour) * hour;
    const candidate = { lowerAt: new Date(lower), upperAt: new Date(lower + AgentTranscriptPartitionPlanner.FALLBACK_WIDTH_HOURS * hour) };
    return this.freeRanges(candidate, partitions)
      .find(range => range.lowerAt.getTime() <= at.getTime() && at.getTime() < range.upperAt.getTime()) ?? null;
  }

  /**
   * Byte ceiling for copying rows of live (queued/running/parked) jobs out of
   * the legacy table before it is dropped: T2 keeps them until 2x the cap. No
   * cap keeps all of them; a critical disk copies nothing.
   */
  liveJobCopyCeilingBytes(capBytes: number | null, pressure: 'normal' | 'emergency' | 'critical'): number | null {
    if (pressure === 'critical') return 0;
    return capBytes === null ? null : Math.floor(capBytes * AgentTranscriptStoragePolicy.LIVE_JOB_OVERRIDE_RATIO);
  }

  /**
   * The next partition to drop, oldest first, or null. Age: a partition whose
   * whole range is older than the horizon. Cap: while total size is over the
   * cap, oldest partitions until total would be at or under 90% of the cap.
   * Both rules apply, so whichever removes more wins. The partition holding
   * `now` and future partitions are never dropped.
   */
  nextDrop(input: PartitionPlanInput): PartitionDropDecision | null {
    const now = input.now.getTime();
    const candidates = [...input.partitions]
      .filter(partition => partition.upperAt.getTime() <= now)
      .sort((left, right) => left.lowerAt.getTime() - right.lowerAt.getTime());
    const oldest = candidates[0];
    if (!oldest) return null;

    const horizon = now - input.horizonDays * 24 * AgentTranscriptPartitionPlanner.HOUR_MS;
    const includeLiveJobs = input.capBytes !== null
      && input.totalBytes > input.capBytes * AgentTranscriptStoragePolicy.LIVE_JOB_OVERRIDE_RATIO;
    if (oldest.upperAt.getTime() <= horizon) return { partition: oldest, rule: 'age', includeLiveJobs: true };
    if (this.overCap(input, input.trimming === true)) return { partition: oldest, rule: 'cap', includeLiveJobs };
    return null;
  }

  /** Cap rule trigger: over the cap starts trimming; trimming continues until at or under 90% of it. */
  overCap(input: Pick<PartitionPlanInput, 'totalBytes' | 'capBytes'>, trimming = false): boolean {
    if (input.capBytes === null) return false;
    const threshold = trimming ? input.capBytes * AgentTranscriptStoragePolicy.CAP_TARGET_RATIO : input.capBytes;
    return input.totalBytes > threshold;
  }

  /**
   * How much of the pre-partitioning table to copy forward before dropping
   * it: up to 90% of the cap (everything when there is no cap). A low disk
   * halves that (1 GB without a cap); a critical disk copies nothing.
   */
  legacyCopyBudgetBytes(capBytes: number | null, pressure: 'normal' | 'emergency' | 'critical'): number | null {
    if (pressure === 'critical') return 0;
    const target = this.capTargetBytes(capBytes);
    if (pressure === 'emergency') return target === null ? AgentTranscriptPartitionPlanner.SMALL_CAP_BYTES : Math.floor(target / 2);
    return target;
  }

  capTargetBytes(capBytes: number | null): number | null {
    return capBytes === null ? null : Math.floor(capBytes * AgentTranscriptStoragePolicy.CAP_TARGET_RATIO);
  }
}
