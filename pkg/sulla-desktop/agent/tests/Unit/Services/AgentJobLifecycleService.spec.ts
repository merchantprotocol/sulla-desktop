// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import '../../Support/TestHomeEnv';
import { describe, expect, it, vi } from 'vitest';
import { AgentJobLifecycleService } from '../../../services/AgentJobLifecycleService';

describe('AgentJobLifecycleService pending wake ownership', () => {
  it('consumes a queued wake exactly once', async() => {
    // risk: duplicate manager turn after child completion
    const service = new AgentJobLifecycleService({ openChildrenForThread: async() => 1 }, vi.fn(), vi.fn());
    expect(service.wake('thread')).toBe(false);
    await expect(service.waitForWake('thread')).resolves.toBeUndefined();
    const abort = new AbortController();
    const waiting = service.waitForWake('thread', abort.signal);
    abort.abort();
    await expect(waiting).resolves.toBeUndefined();
  });

  it('reports a live waiter only while a call is actually blocked in waitForWake, and releases it on wake()', async() => {
    // risk: a completion for a parked-but-dormant thread is mistaken for one
    // with a live in-process runner (or vice versa), routing it down the
    // wrong delivery path
    const service = new AgentJobLifecycleService({ openChildrenForThread: async() => 1 }, vi.fn(), vi.fn());
    expect(service.hasLiveWaiter('thread')).toBe(false);

    const waiting = service.waitForWake('thread');
    expect(service.hasLiveWaiter('thread')).toBe(true);

    expect(service.wake('thread')).toBe(true);
    await waiting;
    expect(service.hasLiveWaiter('thread')).toBe(false);
  });
});

describe('a real wake cancels the restart-recovery wait (PR #4729)', () => {
  const build = (cancel: ReturnType<typeof vi.fn>) => {
    const resume = vi.fn(async() => undefined);
    const service = new AgentJobLifecycleService(
      { openChildrenForThread: async() => 0 }, vi.fn(async() => undefined), resume,
      undefined, undefined, undefined, cancel as any,
    );
    return { service, resume };
  };

  // Story: A manager that wakes for real work does not get a second, spurious recovery wake from a leftover restart-recovery timer
  // Asked: 2026-12-28 · Source: PO brief to the bug sweep (bug 1, wake-audit races), review finding M4
  // Catches: a stale restart-recovery wait surviving a real wake and firing again later (double wake)
  it('beginWakeTurn resumes the task, then cancels its recovery wait except the timer that is delivering the wake', async() => {
    const cancel = vi.fn(async() => true);
    const { service, resume } = build(cancel);
    await service.beginWakeTurn('job-1', 0, { excludeWaitId: 'wait-9' });
    expect(resume).toHaveBeenCalledWith('job-1', 0);
    expect(cancel).toHaveBeenCalledWith('job-1', 0, 'wait-9');
    await service.beginWakeTurn('job-1', 1);
    expect(cancel).toHaveBeenLastCalledWith('job-1', 1, undefined);
  });

  it('resume cancels the recovery wait too, and a failing cancel never blocks the wake', async() => {
    const cancel = vi.fn(async() => { throw new Error('db down') });
    const { service, resume } = build(cancel);
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    try {
      await expect(service.resume('job-1', 0)).resolves.toBeUndefined();
      await expect(service.beginWakeTurn('job-1', 0)).resolves.toBeUndefined();
    } finally {
      warn.mockRestore();
    }
    expect(resume).toHaveBeenCalledTimes(2);
    expect(cancel).toHaveBeenCalledTimes(2);
  });
});
