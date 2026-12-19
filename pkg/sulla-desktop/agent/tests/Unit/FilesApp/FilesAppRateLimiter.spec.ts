// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import { describe, expect, it } from 'vitest';

import { FilesAppRateLimiter } from '@pkg/main/filesApp/FilesAppRateLimiter';
import {
  FILES_APP_DEFAULT_WRITES_PER_MINUTE,
  FILES_APP_MAX_TURNS_PER_MINUTE,
  FILES_APP_TURN_LOCK_TTL_MS,
} from '@pkg/shared/filesAppBridge';

describe('FilesAppRateLimiter', () => {
  // Story: Double-clicking Submit/Send in Goal Journal never starts two concurrent turns on the same thread and does not burn rate-limit quota
  // Asked: 2026-12-17 · Source: Projects/goal-journal/PROJECT.md (Outcome #3 & Break-it Charter)
  // Catches: duplicate concurrent turns firing on rapid clicks, or blocked duplicates consuming the per-minute chat budget
  it('enforces a single-in-flight lock per (scopeId, threadKey) without consuming rate-limit slots on blocked duplicates', () => {
    let nowMs = 1_000_000;
    const limiter = new FilesAppRateLimiter(() => nowMs);

    const first = limiter.tryAcquireChatTurn('scope-1', 'checkin', 2);
    expect(first.ok).toBe(true);
    if (!first.ok) return;

    expect(limiter.isChatTurnInFlight('scope-1', 'checkin')).toBe(true);

    // Rapid duplicate clicks must fail with TURN_IN_FLIGHT and not exhaust the 2-turn/min limit.
    for (let i = 0; i < 5; i += 1) {
      const dup = limiter.tryAcquireChatTurn('scope-1', 'checkin', 2);
      expect(dup.ok).toBe(false);
      if (!dup.ok) expect(dup.code).toBe('TURN_IN_FLIGHT');
    }

    // Mismatched turnId cannot unlock an active turn.
    limiter.releaseChatTurn('scope-1', 'checkin', 'wrong-turn-id');
    expect(limiter.isChatTurnInFlight('scope-1', 'checkin')).toBe(true);

    // Releasing with the matching turnId unlocks cleanly; the 2nd allowed turn in the minute still succeeds.
    limiter.releaseChatTurn('scope-1', 'checkin', first.turnId);
    expect(limiter.isChatTurnInFlight('scope-1', 'checkin')).toBe(false);

    const second = limiter.tryAcquireChatTurn('scope-1', 'checkin', 2);
    expect(second.ok).toBe(true);
  });

  // Story: Aborting or stopping a chat turn releases the lock immediately, and hung turns auto-expire at TTL so chat never deadlocks
  // Asked: 2026-12-17 · Source: Projects/goal-journal/PROJECT.md (Outcome #3 bounded fail-closed chat)
  // Catches: stuck in-flight locks permanently blocking future turns after an error, abort, or crashed stream
  it('supports unconditional release on abort/error and expires abandoned locks after TTL', () => {
    let nowMs = 5_000_000;
    const limiter = new FilesAppRateLimiter(() => nowMs, FILES_APP_TURN_LOCK_TTL_MS);

    const abortedTurn = limiter.tryAcquireChatTurn('scope-1', 'morning-report', 5);
    expect(abortedTurn.ok).toBe(true);

    // Unconditional release (no turnId) models user clicking Stop or unhandled stream error.
    limiter.releaseChatTurn('scope-1', 'morning-report');
    expect(limiter.isChatTurnInFlight('scope-1', 'morning-report')).toBe(false);

    const hungTurn = limiter.tryAcquireChatTurn('scope-1', 'morning-report', 5);
    expect(hungTurn.ok).toBe(true);

    // Still locked 1ms before TTL.
    nowMs += FILES_APP_TURN_LOCK_TTL_MS - 1;
    expect(limiter.isChatTurnInFlight('scope-1', 'morning-report')).toBe(true);
    const stillBlocked = limiter.tryAcquireChatTurn('scope-1', 'morning-report', 5);
    expect(stillBlocked.ok).toBe(false);
    if (!stillBlocked.ok) expect(stillBlocked.code).toBe('TURN_IN_FLIGHT');

    // Auto-expires at exact TTL boundary.
    nowMs += 1;
    expect(limiter.isChatTurnInFlight('scope-1', 'morning-report')).toBe(false);
    const recovered = limiter.tryAcquireChatTurn('scope-1', 'morning-report', 5);
    expect(recovered.ok).toBe(true);
  });

  // Story: Runaway scripts cannot exceed the per-scope sliding-window chat turn limit or bypass the hard system ceiling
  // Asked: 2026-12-17 · Source: Projects/goal-journal/PROJECT.md (Outcome #3 & Break-it Charter runaway protection)
  // Catches: a script sending unlimited agent turns per minute, or a manifest passing a limit above FILES_APP_MAX_TURNS_PER_MINUTE
  it('enforces the sliding-window chat rate limit, clamps to the hard ceiling, and resets once the window slides', () => {
    let nowMs = 10_000_000;
    const limiter = new FilesAppRateLimiter(() => nowMs);

    // Even if caller passes 999, effective limit is capped at FILES_APP_MAX_TURNS_PER_MINUTE (10).
    for (let i = 0; i < FILES_APP_MAX_TURNS_PER_MINUTE; i += 1) {
      const turn = limiter.tryAcquireChatTurn('scope-cap', 'default', 999);
      expect(turn.ok, `expected turn ${ i + 1 } to succeed`).toBe(true);
      if (turn.ok) limiter.releaseChatTurn('scope-cap', 'default', turn.turnId);
      nowMs += 1_000;
    }

    // At nowMs = 10_010_000, oldest turn was at 10_000_000 -> 50_000ms remaining.
    const limited = limiter.tryAcquireChatTurn('scope-cap', 'default', 999);
    expect(limited.ok).toBe(false);
    if (!limited.ok) {
      expect(limited.code).toBe('RATE_LIMITED');
      expect(limited.retryAfterMs).toBe(50_000);
    }

    // Just before the oldest turn falls outside the 60s window -> still rate limited.
    nowMs = 10_059_999;
    const stillLimited = limiter.tryAcquireChatTurn('scope-cap', 'default', 999);
    expect(stillLimited.ok).toBe(false);
    if (!stillLimited.ok) {
      expect(stillLimited.code).toBe('RATE_LIMITED');
      expect(stillLimited.retryAfterMs).toBe(1);
    }

    // Exactly 60_000ms after the oldest turn -> slot opens up.
    nowMs = 10_060_000;
    const allowedAgain = limiter.tryAcquireChatTurn('scope-cap', 'default', 999);
    expect(allowedAgain.ok).toBe(true);
  });

  // Story: Separate threads in a multi-page app have independent in-flight locks while sharing the per-scope chat rate budget, and different scopes remain isolated
  // Asked: 2026-12-17 · Source: Projects/goal-journal/PROJECT.md (Outcomes #1-#3 multi-page shared scope)
  // Catches: thread A blocking thread B unnecessarily, or spawning extra thread keys to evade the per-scope rate cap
  it('isolates in-flight locks per threadKey while sharing the per-scope chat rate limit across threads', () => {
    const nowMs = 20_000_000;
    const limiter = new FilesAppRateLimiter(() => nowMs);

    const morning = limiter.tryAcquireChatTurn('scope-journal', 'morning-report', 2);
    const checkin = limiter.tryAcquireChatTurn('scope-journal', 'checkin', 2);
    expect(morning.ok).toBe(true);
    expect(checkin.ok).toBe(true);

    // Third thread on the SAME scope hits the shared per-scope limit of 2/min.
    const thirdThread = limiter.tryAcquireChatTurn('scope-journal', 'reflection', 2);
    expect(thirdThread.ok).toBe(false);
    if (!thirdThread.ok) expect(thirdThread.code).toBe('RATE_LIMITED');

    // A separate scope is completely unaffected.
    const otherApp = limiter.tryAcquireChatTurn('scope-other', 'default', 2);
    expect(otherApp.ok).toBe(true);
  });

  // Story: Runaway file-write loops are throttled per scope independently of chat turns and reset cleanly on window expiry or scope reset
  // Asked: 2026-12-17 · Source: Projects/goal-journal/PROJECT.md (Outcome #4 & Break-it Charter)
  // Catches: unbounded write loops flooding Sulla Files, write throttling leaking across scopes, or resetScope failing to clear state
  it('throttles file writes on a sliding window independently of chat and clears all state on resetScope', () => {
    let nowMs = 30_000_000;
    const limiter = new FilesAppRateLimiter(() => nowMs);

    for (let i = 0; i < FILES_APP_DEFAULT_WRITES_PER_MINUTE; i += 1) {
      expect(limiter.checkWriteRate('scope-w').ok).toBe(true);
    }

    const blockedWrite = limiter.checkWriteRate('scope-w');
    expect(blockedWrite.ok).toBe(false);
    if (!blockedWrite.ok) {
      expect(blockedWrite.code).toBe('RATE_LIMITED');
      expect(blockedWrite.retryAfterMs).toBe(60_000);
    }

    // Chat turns on the same scope are tracked in their own bucket.
    const chatTurn = limiter.tryAcquireChatTurn('scope-w', 'default', 3);
    expect(chatTurn.ok).toBe(true);

    // Another scope's writes are unaffected.
    expect(limiter.checkWriteRate('scope-other').ok).toBe(true);

    // Sliding past 60s re-allows writes.
    nowMs += 60_000;
    expect(limiter.checkWriteRate('scope-w').ok).toBe(true);

    // resetScope clears locks and rate windows for scope-w without touching scope-other.
    const otherLocked = limiter.tryAcquireChatTurn('scope-other', 'default', 1);
    expect(otherLocked.ok).toBe(true);

    limiter.resetScope('scope-w');
    expect(limiter.isChatTurnInFlight('scope-w', 'default')).toBe(false);
    expect(limiter.isChatTurnInFlight('scope-other', 'default')).toBe(true);

    limiter.clear();
    expect(limiter.isChatTurnInFlight('scope-other', 'default')).toBe(false);
  });
});
