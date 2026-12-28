// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

// Story (A14 S1/S6): unchanged snapshot saves skip the full-transcript header recount, but a
// thread whose last recount is at least 10 minutes old is recounted once so incremental drift
// heals. A thread first seen at startup is not due, so a startup burst does not rescan every chat.
import { describe, expect, it } from 'vitest';

import { ConversationHeaderRecountSchedule } from '../../../database/models/ConversationThreadStore';

class ManualClock {
  constructor(public at = 1_000_000) {}
  readonly now = (): number => this.at;
  advance(ms: number): void { this.at += ms }
}

const TEN_MINUTES = 10 * 60_000;

describe('ConversationHeaderRecountSchedule (A14 unchanged-save recount)', () => {
  it('is not due on first sight, then becomes due exactly at the interval', () => {
    // risk: A14 slow-query regression — startup must not recount every open thread at once
    const clock = new ManualClock();
    const schedule = new ConversationHeaderRecountSchedule(TEN_MINUTES, 100, clock.now);
    expect(schedule.isDue('chat-a')).toBe(false);
    clock.advance(TEN_MINUTES - 1);
    expect(schedule.isDue('chat-a')).toBe(false);
    clock.advance(1);
    expect(schedule.isDue('chat-a')).toBe(true);
  });

  it('restarts the interval after a recount', () => {
    // risk: data accuracy vs. cost — a recounted thread is not rescanned again on the next save
    const clock = new ManualClock();
    const schedule = new ConversationHeaderRecountSchedule(TEN_MINUTES, 100, clock.now);
    schedule.isDue('chat-a');
    clock.advance(TEN_MINUTES);
    expect(schedule.isDue('chat-a')).toBe(true);
    schedule.markRecounted('chat-a');
    expect(schedule.isDue('chat-a')).toBe(false);
    clock.advance(TEN_MINUTES);
    expect(schedule.isDue('chat-a')).toBe(true);
  });

  it('tracks threads independently and stays bounded by evicting the least recently seen', () => {
    // risk: memory growth + cross-thread mix-up — one chat's recount must not reset another's
    const clock = new ManualClock();
    const schedule = new ConversationHeaderRecountSchedule(TEN_MINUTES, 2, clock.now);
    schedule.isDue('a');
    clock.advance(TEN_MINUTES);
    schedule.isDue('b');
    schedule.markRecounted('c'); // evicts 'a' (oldest)
    expect(schedule.isDue('b')).toBe(false);
    // 'a' was evicted, so it is "first sight" again rather than overdue.
    expect(schedule.isDue('a')).toBe(false);
  });
});
