// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

// Story S1 — "Managers survive double wake-ups" (Jonathon, 2026-12-15/16, via the Product Owner):
// a wake that lands while a manager's spawn_agent runner is between parkFor and waitForWake must
// reach that runner, never start a second turn / second container for the same thread.

import { describe, expect, it, vi } from 'vitest';

import { AgentJobLifecycleService } from '../../../services/AgentJobLifecycleService';

vi.mock('electron', () => ({ app: { getPath: () => '/tmp', getVersion: () => '0.0.0-test', isPackaged: false }, safeStorage: {} }));

function service(): AgentJobLifecycleService {
  return new AgentJobLifecycleService({ openChildrenForThread: async() => 1 }, vi.fn(), vi.fn());
}

describe('AgentJobLifecycleService runner ownership (S1)', () => {
  // Story S1 · asked 2026-12-15/16 by Jonathon via Product Owner · "Managers survive double wake-ups"
  it('treats a thread as runner-owned from claim until release, even with no waiter registered', () => {
    // risk: during parkFor the runner has no waiter, so wake routers think the manager is dormant and launch a second copy
    const lifecycle = service();
    expect(lifecycle.isRunnerOwned('thread')).toBe(false);

    lifecycle.claimRunner('thread');
    expect(lifecycle.hasLiveWaiter('thread')).toBe(false);
    expect(lifecycle.isRunnerOwned('thread')).toBe(true);
    expect(lifecycle.isRunnerOwned('other-thread')).toBe(false);

    lifecycle.releaseRunner('thread');
    expect(lifecycle.isRunnerOwned('thread')).toBe(false);
  });

  // Story S1 · asked 2026-12-15/16 by Jonathon via Product Owner · "Managers survive double wake-ups"
  it('delivers a wake that lands in the park gap to the runner exactly once when it later waits', async() => {
    // risk: the gap wake is lost (manager sleeps forever) or consumed twice (duplicate turn)
    const lifecycle = service();
    lifecycle.claimRunner('thread');

    expect(lifecycle.wake('thread')).toBe(false); // no waiter yet: latched, not dropped
    await expect(lifecycle.waitForWake('thread')).resolves.toBeUndefined();

    const abort = new AbortController();
    const second = lifecycle.waitForWake('thread', abort.signal);
    expect(lifecycle.hasLiveWaiter('thread')).toBe(true); // latch was consumed; the next wait truly blocks
    abort.abort();
    await second;
  });

  // Story S1 · asked 2026-12-15/16 by Jonathon via Product Owner · "Managers survive double wake-ups"
  it('keeps ownership across a wake and a re-park, and drops it only on release', async() => {
    // risk: ownership ends at the first wake, re-opening the gap on every later park
    const lifecycle = service();
    lifecycle.claimRunner('thread');
    const waiting = lifecycle.waitForWake('thread');
    lifecycle.wake('thread');
    await waiting;
    expect(lifecycle.isRunnerOwned('thread')).toBe(true);
    lifecycle.releaseRunner('thread');
    expect(lifecycle.isRunnerOwned('thread')).toBe(false);
  });
});
