// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import '../../Support/TestHomeEnv';
import { describe, expect, it } from 'vitest';
import { DelegatedSilentTurnPolicy } from '../../../services/DelegatedSilentTurnPolicy';
import { DormantSilentTurnSettler, type DormantSilentTurnPorts } from '../../../services/DormantSilentTurnSettler';
import { NoProgressParkNotifier } from '../../../services/NoProgressParkNotifier';

function harness(opts: { silent: boolean; toolCalls?: boolean; wait?: { wakeAt: Date; reason: string } | null; openDescendants?: number; withWakePorts?: boolean }, calls: { descendants: number } = { descendants: 0 }) {
  const task: Record<string, any> = { status: 'running', threadId: 'manager-thread', reminderSent: false, autoParkCount: 0, silentTurnCount: 1 };
  const blockers: string[] = [];
  const ports: DormantSilentTurnPorts = {
    getTask: async() => task,
    updateJobTask: async(_job, _index, patch: Record<string, any>) => { for (const [key, value] of Object.entries(patch)) { if (value === undefined) delete task[key]; else task[key] = value } },
    markJobMessagesDelivered: async() => undefined,
    ...(opts.withWakePorts === false ? {} : {
      pendingWait: async() => opts.wait ?? null,
      openDescendants: async() => { calls.descendants++; return opts.openDescendants ?? 0 },
    }),
  };
  const probe = { silentOnly: () => opts.silent, toolCallsMade: () => opts.toolCalls ?? false, turnInputIds: ['m-1'] } as any;
  const notifier = new NoProgressParkNotifier({ raise: async(threadId: string) => { blockers.push(threadId); return true } }, 45, () => 9_000, () => undefined);
  const settler = new DormantSilentTurnSettler(ports, new DelegatedSilentTurnPolicy(), () => probe, notifier);
  return { task, blockers, settle: () => settler.begin({}, {}, { ...task }).settle('job-1', 0) };
}

describe('a restarted manager answering [SILENT] while it waits on something real', () => {
  // Story: A manager that says [SILENT] while waiting on its own agents/wait timer is not parked as "no progress" and does not alert its parent
  // Asked: 2026-12-28 · Source: PO chat "platform bugs I hit repeatedly" (bug 1, PR #4707)
  // Catches: a legitimate idle answer being turned into no_progress_park plus a false blocker, and the timer mirror staying dropped
  it('keeps its wait timer, posts no blocker and resets the silent counter', async() => {
    const wakeAt = new Date(1_800_000_600_000);
    const h = harness({ silent: true, wait: { wakeAt, reason: 'poll the PR' } });
    await h.settle();
    expect(h.blockers).toEqual([]);
    expect(h.task.waitReason).toBe('poll the PR');
    expect(h.task.wakeAt).toBe(wakeAt.getTime());
    expect(h.task.silentTurnCount).toBe(0);
  });

  // Catches: [SILENT] with live children below the manager being treated as no progress
  it('does not park or alert when children are still running below it', async() => {
    const h = harness({ silent: true, openDescendants: 2 });
    await h.settle();
    expect(h.blockers).toEqual([]);
    expect(h.task.waitReason).not.toBe(DelegatedSilentTurnPolicy.WAIT_REASON);
    expect(h.task.silentTurnCount).toBe(0);
  });

  // Catches: the fix removing the real no-progress protection (a silent worker with nothing to wake it must still park and alert)
  it('still parks as no_progress_park and alerts once when there is no wake source at all', async() => {
    const h = harness({ silent: true, wait: null, openDescendants: 0 });
    await h.settle();
    expect(h.task.waitReason).toBe(DelegatedSilentTurnPolicy.WAIT_REASON);
    expect(h.blockers).toEqual(['manager-thread']);
  });

  // Catches: the same protection lost when the wake-source ports are unavailable
  it('falls back to no_progress_park when the wake source cannot be read', async() => {
    const h = harness({ silent: true, withWakePorts: false });
    await h.settle();
    expect(h.task.waitReason).toBe(DelegatedSilentTurnPolicy.WAIT_REASON);
  });

  // Catches: a normal (non-silent) turn leaving the task without its wakeAt mirror after the wake dropped it
  it('keeps the wakeAt mirror when the turn was not silent', async() => {
    const wakeAt = new Date(1_800_000_900_000);
    const h = harness({ silent: false, toolCalls: true, wait: { wakeAt, reason: 'wait for build' } });
    await h.settle();
    expect(h.task.wakeAt).toBe(wakeAt.getTime());
    expect(h.task.waitReason).toBe('wait for build');
    expect(h.blockers).toEqual([]);
  });

  // Story: A manager's turn does not pay for a descendant lookup it cannot use
  // Asked: 2026-12-28 · Source: Coding Manager brief, epic review fix (sub-PR #4726; bug 1)
  // Catches: every ordinary turn (and every turn with a real wait) querying open descendants again, slowing settle and failing on a flaky read
  it('does not look up open descendants on a non-silent turn', async() => {
    const calls = { descendants: 0 };
    const h = harness({ silent: false, toolCalls: true, openDescendants: 3 }, calls);
    await h.settle();
    expect(calls.descendants).toBe(0);
    expect(h.blockers).toEqual([]);
  });

  // Catches: a silent turn with a pending wait still querying descendants
  it('does not look up open descendants when a wait is already pending', async() => {
    const calls = { descendants: 0 };
    const h = harness({ silent: true, wait: { wakeAt: new Date(1_800_000_600_000), reason: 'poll the PR' }, openDescendants: 3 }, calls);
    await h.settle();
    expect(calls.descendants).toBe(0);
  });

  // Catches: the optimisation also skipping the lookup that protects a silent turn with live children
  it('still looks up open descendants on a silent turn with no pending wait', async() => {
    const calls = { descendants: 0 };
    await harness({ silent: true, openDescendants: 2 }, calls).settle();
    expect(calls.descendants).toBe(1);
  });
});
