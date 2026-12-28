// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import { describe, expect, it } from 'vitest';
import { ReceiverRunGuard } from '../../../services/ReceiverRunGuard';

describe('ReceiverRunGuard.hasActiveThread (PR #4729)', () => {
  // Story: The restart audit does not give a recovery wake to a manager whose inbox is being flushed into a turn right now
  // Asked: 2026-12-28 · Source: PO brief to the bug sweep (bug 1, wake-audit races), review finding M4
  // Catches: an in-flight inbox flush on any channel not counting as an active wake for the thread (double wake)
  it('is true while any channel holds a reservation for the thread, and false after release or for other threads', () => {
    const guard = new ReceiverRunGuard();
    expect(guard.hasActiveThread('thread-1')).toBe(false);
    expect(guard.hasActiveThread('')).toBe(false);
    const reservation = guard.tryReserve({ channel: 'some-channel', threadId: 'thread-1' } as any);
    expect(guard.hasActiveThread('thread-1')).toBe(true);
    expect(guard.hasActiveThread('thread-2')).toBe(false);
    reservation!.release();
    expect(guard.hasActiveThread('thread-1')).toBe(false);
  });
});
