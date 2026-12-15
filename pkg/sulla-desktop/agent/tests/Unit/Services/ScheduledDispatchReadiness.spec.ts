// SPDX-License-Identifier: GPL-2.0-or-later
import { describe, expect, it, vi } from 'vitest';

import {
  ScheduledDispatchReadiness,
  ScheduledDispatchReadinessError,
  type ScheduledDispatchReadinessProbe,
} from '../../../../../../packages/workflow-engine/src/ScheduledDispatchReadiness.js';

function readinessHarness(results: Array<boolean | Error>) {
  let nowMs = 0;
  const probe: ScheduledDispatchReadinessProbe = {
    isReady: vi.fn(async () => {
      const result = results.shift();
      if (result instanceof Error) throw result;
      return result ?? false;
    }),
  };
  const delay = vi.fn(async (milliseconds: number) => {
    nowMs += milliseconds;
  });
  const readiness = new ScheduledDispatchReadiness(probe, {
    maxWaitMs: 1_000,
    pollIntervalMs: 250,
    now: () => nowMs,
    delay,
  });

  return { delay, probe, readiness };
}

describe('ScheduledDispatchReadiness', () => {
  // Story: Jonathon's scheduled workflows dispatch immediately when Sulla Files is already ready
  // Asked: 2026-12-15 · Source: scheduled Files readiness brief for PR #3816
  // Catches: an already-ready scheduled fire being delayed or refused
  it('admits an already-ready scheduled fire without delaying', async () => {
    const { delay, probe, readiness } = readinessHarness([true]);

    await readiness.waitUntilReady();

    expect(probe.isReady).toHaveBeenCalledOnce();
    expect(delay).not.toHaveBeenCalled();
  });

  // Story: Jonathon's scheduled workflows wait for Sulla Files before dispatching so they do not run against an unavailable mount
  // Asked: 2026-12-15 · Source: scheduled Files readiness brief for PR #3816
  // Catches: a scheduled fire dispatching on the first readiness miss instead of waiting for recovery
  it('admits a delayed scheduled fire only after readiness recovers', async () => {
    const { delay, probe, readiness } = readinessHarness([false, false, true]);
    let dispatchCount = 0;

    await readiness.waitUntilReady();
    dispatchCount += 1;

    expect(probe.isReady).toHaveBeenCalledTimes(3);
    expect(delay).toHaveBeenCalledTimes(2);
    expect(dispatchCount).toBe(1);
  });

  // Story: Jonathon's scheduled workflows time out even when the Files readiness probe itself gets stuck, so the fire stays recoverable
  // Asked: 2026-12-15 · Source: corrected scheduled Files readiness brief for PR #3844
  // Catches: an unresolved adapter inspection holding a scheduled fire forever instead of leaving it unclaimed
  it('times out a hung probe and allows the next recovery attempt', async () => {
    vi.useFakeTimers();
    try {
      let probeCount = 0;
      const probe: ScheduledDispatchReadinessProbe = {
        isReady: vi.fn(() => {
          probeCount += 1;
          return probeCount === 1 ? new Promise<boolean>(() => {}) : Promise.resolve(true);
        }),
      };
      const readiness = new ScheduledDispatchReadiness(probe, { maxWaitMs: 1_000 });

      const stuckAttempt = readiness.waitUntilReady();
      const rejection = expect(stuckAttempt).rejects.toBeInstanceOf(ScheduledDispatchReadinessError);
      await vi.advanceTimersByTimeAsync(1_000);
      await rejection;

      await expect(readiness.waitUntilReady()).resolves.toBeUndefined();
      expect(probe.isReady).toHaveBeenCalledTimes(2);
    } finally {
      vi.useRealTimers();
    }
  });

  // Story: Jonathon's scheduled workflows remain unclaimed when Sulla Files never becomes ready, so recovery can safely retry them later
  // Asked: 2026-12-15 · Source: scheduled Files readiness brief for PR #3816
  // Catches: dispatch side effects occurring after the readiness deadline or a timed-out fire being treated as claimed
  it('leaves a timed-out scheduled fire unclaimed and permits a later recovery', async () => {
    const { probe, readiness } = readinessHarness([false, false, false, false, false, true]);
    let dispatchCount = 0;
    const dispatch = async () => {
      await readiness.waitUntilReady();
      dispatchCount += 1;
    };

    await expect(dispatch()).rejects.toBeInstanceOf(ScheduledDispatchReadinessError);
    expect(dispatchCount).toBe(0);

    await dispatch();

    expect(probe.isReady).toHaveBeenCalledTimes(6);
    expect(dispatchCount).toBe(1);
  });

});
