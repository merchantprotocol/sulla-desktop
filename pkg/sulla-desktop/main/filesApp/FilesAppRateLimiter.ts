// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import { randomUUID } from 'node:crypto';

import {
  FILES_APP_DEFAULT_WRITES_PER_MINUTE,
  FILES_APP_MAX_TURNS_PER_MINUTE,
  FILES_APP_TURN_LOCK_TTL_MS,
} from '@pkg/shared/filesAppBridge';

export type FilesAppChatTurnAcquireResult =
  | { ok: true; turnId: string }
  | { ok: false; code: 'TURN_IN_FLIGHT' | 'RATE_LIMITED'; error: string; retryAfterMs?: number };

export type FilesAppWriteRateResult =
  | { ok: true }
  | { ok: false; code: 'RATE_LIMITED'; error: string; retryAfterMs: number };

interface InFlightTurnLock {
  turnId:     string;
  scopeId:    string;
  threadKey:  string;
  acquiredAt: number;
}

/**
 * Enforces sliding-window rate limits for Files App chat turns and file writes,
 * plus a single-in-flight-turn lock per (scopeId, threadKey) with TTL auto-expiry.
 */
export class FilesAppRateLimiter {
  private readonly windowMs = 60_000;
  private readonly inFlightTurns = new Map<string, InFlightTurnLock>();
  private readonly chatTurnTimestamps = new Map<string, number[]>();
  private readonly writeTimestamps = new Map<string, number[]>();

  constructor(
    private readonly now: () => number = () => Date.now(),
    private readonly turnLockTtlMs: number = FILES_APP_TURN_LOCK_TTL_MS,
  ) {}

  tryAcquireChatTurn(
    scopeId: string,
    threadKey: string,
    limitPerMinute: number,
  ): FilesAppChatTurnAcquireResult {
    const nowMs = this.now();
    const lockKey = this.buildLockKey(scopeId, threadKey);
    const existingLock = this.inFlightTurns.get(lockKey);

    if (existingLock) {
      if (nowMs - existingLock.acquiredAt >= this.turnLockTtlMs) {
        this.inFlightTurns.delete(lockKey);
      } else {
        return {
          ok:    false,
          code:  'TURN_IN_FLIGHT',
          error: `A chat turn is already in flight for thread "${ threadKey }"`,
        };
      }
    }

    const rawLimit = Number.isFinite(limitPerMinute)
      ? Math.floor(limitPerMinute)
      : FILES_APP_MAX_TURNS_PER_MINUTE;
    const effectiveLimit = Math.min(Math.max(1, rawLimit), FILES_APP_MAX_TURNS_PER_MINUTE);

    const cutoff = nowMs - this.windowMs;
    const recent = (this.chatTurnTimestamps.get(scopeId) ?? []).filter((ts) => ts > cutoff);

    if (recent.length >= effectiveLimit) {
      this.chatTurnTimestamps.set(scopeId, recent);
      const retryAfterMs = Math.max(1, (recent[0] + this.windowMs) - nowMs);

      return {
        ok:    false,
        code:  'RATE_LIMITED',
        error: `Chat rate limit exceeded (${ effectiveLimit } turns per minute)`,
        retryAfterMs,
      };
    }

    recent.push(nowMs);
    this.chatTurnTimestamps.set(scopeId, recent);

    const turnId = randomUUID();

    this.inFlightTurns.set(lockKey, {
      turnId,
      scopeId,
      threadKey,
      acquiredAt: nowMs,
    });

    return { ok: true, turnId };
  }

  releaseChatTurn(scopeId: string, threadKey: string, turnId?: string): void {
    const lockKey = this.buildLockKey(scopeId, threadKey);
    const existing = this.inFlightTurns.get(lockKey);

    if (!existing) {
      return;
    }

    if (turnId !== undefined && existing.turnId !== turnId) {
      return;
    }

    this.inFlightTurns.delete(lockKey);
  }

  isChatTurnInFlight(scopeId: string, threadKey: string): boolean {
    const lockKey = this.buildLockKey(scopeId, threadKey);
    const existing = this.inFlightTurns.get(lockKey);

    if (!existing) {
      return false;
    }

    if (this.now() - existing.acquiredAt >= this.turnLockTtlMs) {
      this.inFlightTurns.delete(lockKey);

      return false;
    }

    return true;
  }

  checkWriteRate(
    scopeId: string,
    limitPerMinute: number = FILES_APP_DEFAULT_WRITES_PER_MINUTE,
  ): FilesAppWriteRateResult {
    const nowMs = this.now();
    const rawLimit = Number.isFinite(limitPerMinute)
      ? Math.floor(limitPerMinute)
      : FILES_APP_DEFAULT_WRITES_PER_MINUTE;
    const effectiveLimit = Math.max(1, rawLimit);

    const cutoff = nowMs - this.windowMs;
    const recent = (this.writeTimestamps.get(scopeId) ?? []).filter((ts) => ts > cutoff);

    if (recent.length >= effectiveLimit) {
      this.writeTimestamps.set(scopeId, recent);
      const retryAfterMs = Math.max(1, (recent[0] + this.windowMs) - nowMs);

      return {
        ok:    false,
        code:  'RATE_LIMITED',
        error: `Write rate limit exceeded (${ effectiveLimit } writes per minute)`,
        retryAfterMs,
      };
    }

    recent.push(nowMs);
    this.writeTimestamps.set(scopeId, recent);

    return { ok: true };
  }

  resetScope(scopeId: string): void {
    this.chatTurnTimestamps.delete(scopeId);
    this.writeTimestamps.delete(scopeId);

    for (const [lockKey, lock] of this.inFlightTurns.entries()) {
      if (lock.scopeId === scopeId) {
        this.inFlightTurns.delete(lockKey);
      }
    }
  }

  clear(): void {
    this.inFlightTurns.clear();
    this.chatTurnTimestamps.clear();
    this.writeTimestamps.clear();
  }

  private buildLockKey(scopeId: string, threadKey: string): string {
    return `${ scopeId }:${ threadKey }`;
  }
}
