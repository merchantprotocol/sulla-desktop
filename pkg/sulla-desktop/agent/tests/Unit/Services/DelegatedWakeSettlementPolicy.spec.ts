// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import { describe, expect, it } from 'vitest';
import { DelegatedWakeSettlementPolicy } from '../../../services/DelegatedWakeSettlementPolicy';

describe('DelegatedWakeSettlementPolicy', () => {
  const policy = new DelegatedWakeSettlementPolicy();

  it('re-parks an empty completion wake when one sibling is still live', () => {
    // risk: lost delegated work
    // A settled sibling's result woke the manager, but another worker remains active.
    expect(policy.shouldPark({ liveChildren: 1, pendingWait: false, consecutiveEmptyWakes: 1 })).toBe(true);
  });

  it('fails after the third consecutive empty wake even while children remain live', () => {
    // risk: indefinitely parked manager after repeated no-output wakes
    expect(policy.shouldPark({ liveChildren: 1, pendingWait: false, consecutiveEmptyWakes: 2 })).toBe(true);
    expect(policy.shouldPark({ liveChildren: 1, pendingWait: false, consecutiveEmptyWakes: 3 })).toBe(false);
  });

  it('fails an empty wake with no live child or pending wait', () => {
    // risk: lost delegated work
    expect(policy.shouldPark({ liveChildren: 0, pendingWait: false, consecutiveEmptyWakes: 0 })).toBe(false);
  });

  it('preserves a durable wait reason when a successful turn did not own an empty wake', () => {
    // risk: durable leaf-worker wait state is erased by unrelated output
    expect(policy.completionUpdate({ emptyWakeCount: 0, waitReason: 'waiting for approval' })).toBeUndefined();
  });

  it('clears only its own empty-wake reason when resetting the retry counter', () => {
    // risk: durable leaf-worker wait state is erased while resetting empty-wake retries
    expect(policy.completionUpdate({ emptyWakeCount: 2, waitReason: 'waiting for approval' })).toEqual({ emptyWakeCount: 0 });
    expect(policy.completionUpdate({ emptyWakeCount: 2, waitReason: 'empty wake turn; parked with 1 live children' })).toEqual({ emptyWakeCount: 0, waitReason: undefined });
  });
});

describe('DelegatedWakeSettlementPolicy.emptyTurnAction', () => {
  const policy = new DelegatedWakeSettlementPolicy();

  it('hands an empty turn with nothing to consume back to settlement instead of failing', () => {
    // risk: lost manager job (E1 unknown_wake, unconsumedCompletionJobs=none)
    expect(policy.emptyTurnAction({ liveChildren: 0, pendingWait: false, consecutiveEmptyWakes: 1, pendingCompletions: 0 })).toBe('settle');
  });

  it('parks (re-queues the results) while undelivered completions remain, and fails only past the bound', () => {
    // risk: stranded child results; epic/manager-double-resume changed 'fail' to 'park' so they are re-delivered, not dropped
    expect(policy.emptyTurnAction({ liveChildren: 0, pendingWait: false, consecutiveEmptyWakes: 1, pendingCompletions: 1 })).toBe('park');
    expect(policy.emptyTurnAction({ liveChildren: 0, pendingWait: false, consecutiveEmptyWakes: 3, pendingCompletions: 1 })).toBe('fail');
  });

  it('parks while a child is live and fails past the empty-turn bound', () => {
    // risk: indefinitely looping manager
    expect(policy.emptyTurnAction({ liveChildren: 1, pendingWait: false, consecutiveEmptyWakes: 1, pendingCompletions: 1 })).toBe('park');
    expect(policy.emptyTurnAction({ liveChildren: 0, pendingWait: false, consecutiveEmptyWakes: 3, pendingCompletions: 0 })).toBe('fail');
  });
});

// Story: A manager with workers still running is parked, never failed, for an empty wake turn.
// Asked: 2026-12-16 · Source: Coding Manager brief for epic/manager-double-resume (PR #4022), Story 5
describe('emptyTurnAction with open work below (epic/manager-double-resume)', () => {
  const policy = new DelegatedWakeSettlementPolicy();
  it.each([
    { liveChildren: 1, descendantsRunning: 0 },
    { liveChildren: 0, descendantsRunning: 2 },
    { liveChildren: 3, descendantsRunning: 3 },
  ])('parks, never fails, at any empty-wake count with %o', (open) => {
    // risk: the manager is failed with "produced no assistant output after retry" while its workers run
    for (const consecutiveEmptyWakes of [0, 1, 3, 7, DelegatedWakeSettlementPolicy.MAX_PARKED_EMPTY_WAKES - 1]) {
      expect(policy.emptyTurnAction({ ...open, pendingWait: false, consecutiveEmptyWakes, pendingCompletions: 0 })).toBe('park');
    }
  });

  it.each([{ liveChildren: 1, descendantsRunning: 0 }, { liveChildren: 0, descendantsRunning: 2 }])('blocks (raises a blocker), never fails, once the parked ceiling is reached with %o', (open) => {
    // risk: an endless silent retry loop, or a failed manager with live workers
    for (const consecutiveEmptyWakes of [DelegatedWakeSettlementPolicy.MAX_PARKED_EMPTY_WAKES, 50]) {
      expect(policy.emptyTurnAction({ ...open, pendingWait: false, consecutiveEmptyWakes, pendingCompletions: 0 })).toBe('block');
    }
  });
});
