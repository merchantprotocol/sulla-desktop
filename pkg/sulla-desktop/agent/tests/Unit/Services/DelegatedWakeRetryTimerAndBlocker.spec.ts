// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

// Story: A manager with workers still running is parked and retried, never failed or looped silently; when it truly stalls the parent is told.
// Asked: 2026-12-16 · Source: Coding Manager brief for epic/manager-double-resume (PR #4022), Story 5 + B3 review fixes (#4062)
// Catches: a stale retry timer waking a task that already ran; an endless silent empty-wake loop; the grandchild counter keeping a manager parked forever.

import { describe, expect, it, vi } from 'vitest';

import { DelegatedDescendantCounter } from '../../../services/DelegatedDescendantCounter';
import { DelegatedFreshTurnRunner, type DelegatedFreshTurnPorts } from '../../../services/DelegatedFreshTurnRunner';
import { DelegatedWakeSettlementPolicy } from '../../../services/DelegatedWakeSettlementPolicy';
import { TurnOutputCounter } from '../../../services/TurnOutputCounter';

function build(startEmptyWakes: number, over: Partial<DelegatedFreshTurnPorts> = {}) {
  const entry = { jobId: 'child-1', taskIndex: 0 };
  const state: any = {
    messages: [{ role: 'user', content: 'brief' }, { role: 'assistant', content: 'launched' },
      { role: 'user', content: 'child finished', metadata: { source: 'sub_agent_completion', completionEntries: [entry] } }],
    metadata: { lastActivityMs: 500 },
  };
  const job: any = { id: 'job-b', tasks: [{ status: 'running', emptyWakeCount: startEmptyWakes }] };
  const calls: string[] = [];
  let executions = 0;
  const ports: DelegatedFreshTurnPorts = {
    jobId: 'job-b', taskIndex: 0, threadId: 'thread-b', state,
    prepare: () => {},
    execute: async() => {
      executions++;
      if (executions > 2) { state.messages.push({ role: 'assistant', content: 'reviewed' }); new TurnOutputCounter(state.metadata).record() }
      return state;
    },
    returnedTask: async() => undefined, getJob: async() => job, openChildren: async() => 1, pendingWait: async() => undefined,
    updateJobTask: async(_id, index, patch) => { Object.assign(job.tasks[index], patch) },
    endWakeTurn: async() => { calls.push('endWakeTurn') }, waitForWake: async() => { calls.push('waitForWake') },
    resume: async() => { calls.push('resume') },
    rerouteCompletions: async() => {}, acknowledgeCompletions: async() => {},
    ...over,
  };
  return { ports, state, calls };
}

describe('empty wake retry timer and ceiling (B3)', () => {
  it('cancels only its own retry wait once another wake ran the task first', async() => {
    // risk: the stale retry timer fires later and wakes a manager that is already running (wake burst / second turn)
    const cancelRetryWake = vi.fn(async() => undefined);
    const scheduleRetryWake = vi.fn(async() => ({ waitId: 'retry-1' }));
    const { ports } = build(0, { scheduleRetryWake, cancelRetryWake });

    await new DelegatedFreshTurnRunner(ports).run(ports.state);

    expect(scheduleRetryWake).toHaveBeenCalledTimes(1);
    expect(cancelRetryWake).toHaveBeenCalledWith('job-b', 0, 'retry-1');
  });

  it('raises a blocker and schedules no retry timer once the parked empty-wake ceiling is reached', async() => {
    // risk: a manager loops silently every few minutes forever on empty wakes and nobody is told
    const raiseBlocker = vi.fn(async() => undefined);
    const scheduleRetryWake = vi.fn(async() => ({ waitId: 'never' }));
    const warn = vi.fn();
    const { ports, calls } = build(DelegatedWakeSettlementPolicy.MAX_PARKED_EMPTY_WAKES - 1, { raiseBlocker, scheduleRetryWake, warn });

    const outcome = await new DelegatedFreshTurnRunner(ports).run(ports.state).then(() => 'ok', (e: Error) => e.message);

    expect(outcome).not.toMatch(/produced no assistant output after retry/);
    expect(raiseBlocker).toHaveBeenCalledTimes(1);
    expect(raiseBlocker).toHaveBeenCalledWith('thread-b', expect.any(String), expect.any(String));
    expect(scheduleRetryWake).not.toHaveBeenCalled();
    expect(calls).toContain('endWakeTurn');
    expect(warn).toHaveBeenCalled();
  });
});

describe('descendant counter (B3)', () => {
  const now = 1_000_000;
  const jobs = (parkedTask: any): any[] => [
    { id: 'j1', status: 'running', parentThreadId: 'mgr', tasks: [{ status: 'parked', threadId: 'child-thread', ...parkedTask }] },
    { id: 'j2', status: 'running', parentThreadId: 'child-thread', tasks: [{ status: 'running' }] },
  ];

  it('does not count a parked descendant with no timer of its own, but still counts its running children', async() => {
    // risk: a manager keeps re-parking for a parked child that can only be woken by the manager itself
    const open = await new DelegatedDescendantCounter(async() => jobs({}), () => now).openDescendantsForThread('mgr');
    expect(open).toBe(1);
  });

  it('counts a parked descendant whose own timed wait is still in the future', async() => {
    // risk: the manager believes nothing is left and fails/settles while a timed child will still return
    const open = await new DelegatedDescendantCounter(async() => jobs({ wakeAt: now + 60_000 }), () => now).openDescendantsForThread('mgr');
    expect(open).toBe(2);
  });
});
