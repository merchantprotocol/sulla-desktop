// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

export interface TimestampedMessageLike {
  readonly kind?:      unknown;
  readonly createdAt?: unknown;
  readonly startedAt?: unknown;
}

/**
 * Single policy for message timestamp validation, ID prefix extraction, and
 * durable timestamp preservation across reopen, merge, and restore paths.
 *
 * Runtime validity accepts any finite positive number (`> 0`) so synthetic
 * timestamps remain valid. The realistic epoch window is reserved strictly
 * for heuristic 13-digit ID prefix extraction.
 */
export class MessageTimestampPolicy {
  static readonly MIN_REALISTIC_EPOCH_MS = 1_500_000_000_000;
  static readonly MAX_FUTURE_DRIFT_MS = 60_000;
  static readonly ID_TIMESTAMP_PATTERN = /^(?:thinking-group:|user_|sys_)?(\d{13})_/;

  /** Runtime validity check: any finite positive number (`> 0`). */
  isValidTimestamp(value: unknown): value is number {
    return typeof value === 'number' && Number.isFinite(value) && value > 0;
  }

  /** Heuristic epoch check reserved strictly for 13-digit ID prefix extraction. */
  isRealisticEpoch(value: unknown, now = Date.now()): value is number {
    return typeof value === 'number'
      && Number.isFinite(value)
      && value >= MessageTimestampPolicy.MIN_REALISTIC_EPOCH_MS
      && value <= now + MessageTimestampPolicy.MAX_FUTURE_DRIFT_MS;
  }

  /** Extract a realistic 13-digit ms timestamp from a backend message id prefix, if present. */
  extractIdTime(backendId: string, now = Date.now()): number | undefined {
    if (typeof backendId !== 'string' || backendId.length < 14) return undefined;
    const match = MessageTimestampPolicy.ID_TIMESTAMP_PATTERN.exec(backendId);
    if (!match) return undefined;
    const parsed = Number(match[1]);
    return this.isRealisticEpoch(parsed, now) ? parsed : undefined;
  }

  /** Earliest finite positive timestamp; never lets 0, negative, NaN, or undefined beat a valid timestamp. */
  earliest(a: unknown, b: unknown): number | undefined {
    const validA = this.isValidTimestamp(a);
    const validB = this.isValidTimestamp(b);
    if (validA && validB) return Math.min(a, b);
    if (validA) return a;
    if (validB) return b;
    return undefined;
  }

  /**
   * Preserve the earliest finite positive `createdAt` between `candidate` and `durable`.
   * Whenever `createdAt` is pulled earlier on `thinking`, `streaming`, or `interim` rows,
   * also clamp/sync `startedAt` so elapsed duration never stays anchored to reopen time.
   */
  keepDurableCreatedAt<T extends TimestampedMessageLike>(candidate: T, durable: TimestampedMessageLike): T {
    const bestCreatedAt = this.earliest(candidate.createdAt, durable.createdAt);
    if (bestCreatedAt === undefined) return candidate;

    const createdAtPulledEarlier = !this.isValidTimestamp(candidate.createdAt) || bestCreatedAt < candidate.createdAt;
    const hasStartedAtKind = candidate.kind === 'thinking' || candidate.kind === 'streaming' || candidate.kind === 'interim';
    if (!createdAtPulledEarlier && !hasStartedAtKind) return candidate;

    let nextStartedAt: number | undefined;
    let startedAtChanged = false;
    if (hasStartedAtKind) {
      const candidateStartedAt = this.isValidTimestamp(candidate.startedAt) ? candidate.startedAt : undefined;
      const durableStartedAt = this.isValidTimestamp(durable.startedAt) ? durable.startedAt : undefined;
      const earliestStarted = this.earliest(candidateStartedAt, durableStartedAt);
      const target = createdAtPulledEarlier
        ? (earliestStarted !== undefined ? Math.min(earliestStarted, bestCreatedAt) : bestCreatedAt)
        : earliestStarted;
      if (target !== undefined && target !== candidate.startedAt) {
        nextStartedAt = target;
        startedAtChanged = true;
      }
    }

    if (!createdAtPulledEarlier && !startedAtChanged) return candidate;
    return {
      ...candidate,
      ...(createdAtPulledEarlier ? { createdAt: bestCreatedAt } : {}),
      ...(startedAtChanged ? { startedAt: nextStartedAt } : {}),
    };
  }

  /**
   * Resolve a stable creation timestamp:
   * 1. Valid finite positive `createdAt` (never skips fallback on `0`/`NaN`),
   * 2. Realistic 13-digit timestamp embedded in `backendId`,
   * 3. `fallbackNow`.
   */
  resolveStableCreatedAt(backendId: string, createdAt: unknown, fallbackNow = Date.now()): number {
    if (this.isValidTimestamp(createdAt)) return createdAt;
    const fromId = this.extractIdTime(backendId, fallbackNow);
    if (fromId !== undefined) return fromId;
    return fallbackNow;
  }
}
