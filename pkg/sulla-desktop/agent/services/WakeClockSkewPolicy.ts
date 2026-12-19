// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import type { AgentTaskWait } from '../app/Repositories/AgentTaskWaitRepository';

/**
 * Skew-safe delay and backoff calculations for durable PostgreSQL task waits.
 *
 * When a wait row carries `remainingMs`/`claimedRemainingMs` or `dbNow`
 * captured in the same SQL statement as `wakeAt`/`claimedUntil`, timer delays
 * are computed purely in the database clock frame so host-vs-PostgreSQL clock
 * offsets cannot cause premature claim storms or deferral loops. When DB clock
 * metadata is absent (for example in-memory unit-test fakes), delays fall back
 * to the injected host clock with zero cushion so exact fake-timer assertions
 * remain deterministic.
 */
export class WakeClockSkewPolicy {
  static readonly DEFAULT_SKEW_CUSHION_MS = 25;
  static readonly DEFAULT_EARLY_BACKOFF_BASE_MS = 250;
  static readonly DEFAULT_EARLY_BACKOFF_MAX_MS = 30_000;
  private static readonly MAX_BACKOFF_EXPONENT = 20;

  constructor(
    readonly skewCushionMs = WakeClockSkewPolicy.DEFAULT_SKEW_CUSHION_MS,
    private readonly earlyBackoffBaseMs = WakeClockSkewPolicy.DEFAULT_EARLY_BACKOFF_BASE_MS,
    private readonly earlyBackoffMaxMs = WakeClockSkewPolicy.DEFAULT_EARLY_BACKOFF_MAX_MS,
  ) {}

  /** Remaining milliseconds until `wait.wakeAt` in the DB clock frame, or null when no DB clock metadata is present. */
  wakeDbRemainingMs(wait: AgentTaskWait): number | null {
    if (typeof wait.remainingMs === 'number' && Number.isFinite(wait.remainingMs)) {
      return Math.max(0, wait.remainingMs);
    }
    if (wait.dbNow && Number.isFinite(wait.dbNow.getTime()) && Number.isFinite(wait.wakeAt.getTime())) {
      return Math.max(0, wait.wakeAt.getTime() - wait.dbNow.getTime());
    }
    return null;
  }

  /** Remaining milliseconds until `wait.claimedUntil` in the DB clock frame, or null when no DB clock metadata is present. */
  claimedDbRemainingMs(wait: AgentTaskWait): number | null {
    if (typeof wait.claimedRemainingMs === 'number' && Number.isFinite(wait.claimedRemainingMs)) {
      return Math.max(0, wait.claimedRemainingMs);
    }
    if (wait.dbNow && Number.isFinite(wait.dbNow.getTime()) && wait.claimedUntil && Number.isFinite(wait.claimedUntil.getTime())) {
      return Math.max(0, wait.claimedUntil.getTime() - wait.dbNow.getTime());
    }
    return null;
  }

  /** Local host timer delay for arming a scheduled wait. */
  wakeDelayMs(wait: AgentTaskWait, hostNowMs: number): number {
    const dbRemaining = this.wakeDbRemainingMs(wait);
    if (dbRemaining !== null) {
      return dbRemaining > 0 ? dbRemaining + this.skewCushionMs : 0;
    }
    return Math.max(0, wait.wakeAt.getTime() - hostNowMs);
  }

  /** Local host timer delay for watching a claimed lease expiry. */
  leaseDelayMs(wait: AgentTaskWait, hostNowMs: number): number {
    const dbRemaining = this.claimedDbRemainingMs(wait);
    if (dbRemaining !== null) {
      return dbRemaining > 0 ? dbRemaining + this.skewCushionMs : 0;
    }
    if (!wait.claimedUntil || !Number.isFinite(wait.claimedUntil.getTime())) return 0;
    return Math.max(0, wait.claimedUntil.getTime() - hostNowMs);
  }

  /** Bounded exponential backoff (250ms, 500ms, 1000ms, ... capped at max) when a due wait could not be claimed. */
  earlyClaimBackoffMs(attempt: number): number {
    const exponent = Math.min(Math.max(0, Math.floor(attempt) - 1), WakeClockSkewPolicy.MAX_BACKOFF_EXPONENT);
    return Math.min(this.earlyBackoffBaseMs * (2 ** exponent), this.earlyBackoffMaxMs);
  }

  /**
   * Strip DB clock metadata before creating a local retry copy so stale
   * `dbNow`/`remainingMs`/`claimedRemainingMs` are never paired with a
   * host-computed timestamp.
   */
  withoutDbClock(wait: AgentTaskWait): AgentTaskWait {
    const { dbNow: _dbNow, remainingMs: _remainingMs, claimedRemainingMs: _claimedRemainingMs, ...rest } = wait;
    return rest;
  }
}
