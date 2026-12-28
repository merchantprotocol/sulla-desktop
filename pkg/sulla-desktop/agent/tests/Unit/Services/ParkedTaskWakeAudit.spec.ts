// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import { describe, expect, it } from 'vitest';
import type { AgentJob } from '../../../tools/agents/jobRegistry';
import { DelegatedSilentTurnPolicy } from '../../../services/DelegatedSilentTurnPolicy';
import { NoProgressParkDeadline } from '../../../services/NoProgressParkDeadline';
import { ParkedTaskWakeAudit, type ParkedTaskWakeAuditPorts } from '../../../services/ParkedTaskWakeAudit';

const NOW = 1_800_000_000_000;

const job = (jobId: string, tasks: Array<Record<string, unknown>>) => ({ jobId, tasks } as unknown as AgentJob);
const parked = (extra: Record<string, unknown> = {}) => ({ status: 'parked', threadId: 'thread-a', ...extra });

function harness(jobs: AgentJob[], overrides: Partial<ParkedTaskWakeAuditPorts> = {}) {
  const parks: Array<{ jobId: string; taskIndex: number; seconds: number; reason: string }> = [];
  const mirrors: Array<{ jobId: string; wakeAt: number; reason: string }> = [];
  const warnings: string[] = [];
  const ports: ParkedTaskWakeAuditPorts = {
    liveJobs: async() => jobs,
    pendingWait: async() => null,
    openDescendants: async() => 0,
    waitingForDecision: async() => false,
    park: async(jobId, taskIndex, request: any) => { parks.push({ jobId, taskIndex, seconds: request.seconds ?? request.durationSeconds ?? request.waitSeconds, reason: request.reason }); return true },
    restoreMirror: async(jobId, _i, wakeAt, reason) => { mirrors.push({ jobId, wakeAt, reason }); return true },
    warn: message => { warnings.push(message) },
    ...overrides,
  };
  return { audit: new ParkedTaskWakeAudit(ports, () => NOW), parks, mirrors, warnings };
}

describe('after a restart, a parked manager always has a way to wake', () => {
  // Story: A manager parked across an app restart is woken instead of sitting idle forever
  // Asked: 2026-12-28 · Source: PO chat "platform bugs I hit repeatedly" (bug 1, PR #4707)
  // Catches: a parked task with no timer, no live children and no pending decision never being scheduled to wake
  it('schedules a 60 s recovery wake when nothing will wake the task', async() => {
    const h = harness([job('j1', [parked()])]);
    const verdicts = await h.audit.run();
    expect(verdicts.get('j1#0')).toBe('woken');
    expect(h.parks).toHaveLength(1);
    expect(h.parks[0].seconds).toBe(60);
  });

  // Catches: the audit double-scheduling or waking a task that still has a real wake source
  it('leaves a task alone when its wait timer, running children or a decision will wake it', async() => {
    const wakeAt = NOW + 600_000;
    const timer = harness([job('t', [parked({ wakeAt })])], { pendingWait: async() => ({ wakeAt: new Date(wakeAt), reason: 'wait' }) });
    const kids = harness([job('c', [parked()])], { openDescendants: async() => 2 });
    const decision = harness([job('d', [parked()])], { waitingForDecision: async() => true });
    expect((await timer.audit.run()).get('t#0')).toBe('timer');
    expect((await kids.audit.run()).get('c#0')).toBe('children');
    expect((await decision.audit.run()).get('d#0')).toBe('decision');
    for (const h of [timer, kids, decision]) { expect(h.parks).toEqual([]); expect(h.mirrors).toEqual([]) }
  });

  // Catches: a dropped wakeAt mirror (stall policy then sees no timer and raises a false stall)
  it('restores the wakeAt mirror when the wait row is still scheduled but the task lost its timer', async() => {
    const wakeAt = NOW + 300_000;
    const h = harness([job('m', [parked()])], { pendingWait: async() => ({ wakeAt: new Date(wakeAt), reason: 'poll PR' }) });
    expect((await h.audit.run()).get('m#0')).toBe('timer_mirror_restored');
    expect(h.mirrors).toEqual([{ jobId: 'm', wakeAt, reason: 'poll PR' }]);
  });

  // Catches: a no_progress park getting a fresh 45 minutes (or less than the 60 s floor) after a restart
  it('gives a no_progress park the rest of its 45 minutes, never less than 60 s', async() => {
    const fresh = harness([job('np', [parked({ waitReason: DelegatedSilentTurnPolicy.WAIT_REASON, noProgressBlockerPostedAt: NOW - 10 * 60_000 })])]);
    await fresh.audit.run();
    expect(fresh.parks[0].seconds).toBeCloseTo((NoProgressParkDeadline.DEFAULT_MS - 10 * 60_000) / 1000, 0);

    const overdue = harness([job('np2', [parked({ waitReason: DelegatedSilentTurnPolicy.WAIT_REASON, noProgressBlockerPostedAt: NOW - 3 * 60 * 60_000 })])]);
    await overdue.audit.run();
    expect(overdue.parks[0].seconds).toBe(60);
  });

  // Catches: finished work being re-woken, or one bad task aborting the audit for every other manager
  it('ignores terminal and returned tasks, and one task failing does not stop the rest', async() => {
    const jobs = [
      job('done', [{ status: 'completed', threadId: 'x' }, parked({ returnedAt: NOW - 1 }), parked({ completion: { status: 'completed' } })]),
      job('bad', [parked({ threadId: 'boom' })]),
      job('good', [parked()]),
    ];
    const h = harness(jobs, { openDescendants: async(threadId: string) => { if (threadId === 'boom') throw new Error('db down'); return 0 } });
    const verdicts = await h.audit.run();
    expect([...verdicts.keys()].sort()).toEqual(['bad#0', 'good#0']);
    expect(verdicts.get('bad#0')).toBe('skipped');
    expect(verdicts.get('good#0')).toBe('woken');
    expect(h.warnings.some(message => message.includes('bad#0'))).toBe(true);
  });

  // Story: A manager that resumed on its own while the restart audit was running is not re-parked or reported as rescued
  // Asked: 2026-12-28 · Source: Coding Manager brief, epic review fix (sub-PR #4726; bug 1 restart wake audit race)
  // Catches: the audit parking a task that already resumed (it would then sit parked with a wake nobody wants) and logging a false rescue
  it('skips a task whose park was refused because it already resumed, with no rescue warning', async() => {
    const h = harness([job('r', [parked()])], { park: async() => false });
    expect((await h.audit.run()).get('r#0')).toBe('skipped');
    expect(h.warnings).toEqual([]);
  });

  // Catches: a refused mirror write (task resumed) still being reported as restored
  it('skips a task whose mirror restore was refused because it already resumed', async() => {
    const h = harness([job('r', [parked()])], {
      pendingWait: async() => ({ wakeAt: new Date(NOW + 300_000), reason: 'poll PR' }),
      restoreMirror: async() => false,
    });
    expect((await h.audit.run()).get('r#0')).toBe('skipped');
  });

  // Catches: the audit rewriting the mirror or scheduling a second wake while the wait row is being delivered right now
  it('leaves a claimed wait (being delivered now) alone: no mirror write, no park', async() => {
    const h = harness([job('c', [parked({ wakeAt: NOW + 1 })])], {
      pendingWait: async() => ({ wakeAt: new Date(NOW + 300_000), reason: 'poll PR', state: 'claimed' }),
    });
    expect((await h.audit.run()).get('c#0')).toBe('timer');
    expect(h.mirrors).toEqual([]);
    expect(h.parks).toEqual([]);
  });

  // Catches: restart audit touching a background agent tab, which recovery deliberately leaves alone
  it('does not audit parked tasks of tab jobs', async() => {
    const tab = { ...job('tab', [parked()]), visibility: 'tab' } as unknown as AgentJob;
    const h = harness([tab, job('hidden', [parked()])]);
    const verdicts = await h.audit.run();
    expect([...verdicts.keys()]).toEqual(['hidden#0']);
    expect(h.parks.map(park => park.jobId)).toEqual(['hidden']);
  });
});

describe('restart audit does not double-wake a tree that is already waking (PR #4729)', () => {
  const tree = () => [
    // Parent listed first on purpose: the audit must still handle children before parents.
    { ...job('parent', [parked({ threadId: 'thread-p' })]), createdAt: 1 } as unknown as AgentJob,
    { ...job('child', [parked({ threadId: 'thread-c' })]), parentThreadId: 'thread-p', createdAt: 2 } as unknown as AgentJob,
  ];

  // Story: A manager whose wake is already queued (a child's completion, an inbox flush, a running turn) is not also given a 60 s recovery wake
  // Asked: 2026-12-28 · Source: PO brief to the bug sweep (bug 1, wake-audit races), review finding M4
  // Catches: the audit scheduling a recovery wake on top of a real pending wake, so the manager wakes twice
  it('skips a task with a pending real wake and gives its parent no recovery wake either', async() => {
    const h = harness(tree(), { hasPendingWake: ref => ref.threadId === 'thread-c' });
    const verdicts = await h.audit.run();
    expect(verdicts.get('child#0')).toBe('skipped');
    expect(verdicts.get('parent#0')).toBe('children'); // openDescendants reported 0; the waking child still protects the parent
    expect(h.parks).toEqual([]);
  });

  // Catches: a parent being checked before its child's recovery wake exists, so it is parked while the child will wake and report
  it('audits children before parents, and a freshly woken child keeps its parent from being woken', async() => {
    const h = harness(tree());
    const verdicts = await h.audit.run();
    expect(verdicts.get('child#0')).toBe('woken');
    expect(verdicts.get('parent#0')).toBe('children');
    expect(h.parks.map(park => park.jobId)).toEqual(['child']);
  });

  // Catches: a child's durable wait row (or restored mirror) not counting as "waking" for its parent when the open-children count is stale
  it('treats a child with a durable wait row as waking, so its parent is not rescued', async() => {
    const wakeAt = NOW + 120_000;
    const h = harness(tree(), { pendingWait: async(jobId: string) => jobId === 'child' ? { wakeAt: new Date(wakeAt), reason: 'poll', state: 'scheduled' } as any : null });
    const verdicts = await h.audit.run();
    expect(verdicts.get('child#0')).toBe('timer_mirror_restored');
    expect(verdicts.get('parent#0')).toBe('children');
    expect(h.parks).toEqual([]);
  });

  // Catches: the pending-wake check being asked about the wrong channel (the task's own agent), so a live parent-input run is missed
  it('identifies the task by its own agent channel when asking whether a wake is pending', async() => {
    const seen: Array<{ threadId: string; channelId?: string }> = [];
    const jobs = [{ ...job('j', [parked({ agentId: 'task-agent' })]), parentChannel: 'parent-channel' } as unknown as AgentJob];
    const h = harness(jobs, { hasPendingWake: ref => { seen.push({ threadId: ref.threadId, channelId: ref.channelId }); return false } });
    await h.audit.run();
    expect(seen.length).toBeGreaterThan(0);
    for (const ref of seen) expect(ref).toEqual({ threadId: 'thread-a', channelId: 'task-agent' });
  });
});
