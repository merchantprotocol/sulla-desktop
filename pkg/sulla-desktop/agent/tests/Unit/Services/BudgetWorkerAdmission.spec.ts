// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
import { describe, expect, it } from 'vitest';
import { AgentQueuePositionProjector } from '../../../app/Services/AgentQueuePositionProjector';
import type { QueuedAgentTaskIdentity } from '../../../app/Services/AgentQueuePositionProjector';
import { BudgetWorkerAdmission, countBudgetWorkers } from '../../../services/BudgetWorkerAdmission';

describe('BudgetWorkerAdmission', () => {
  it('queues hidden work at the allowance and starts FIFO work when a slot frees', async() => {
    // risk: too many concurrent worker graphs consume machine resources
    const admission = new BudgetWorkerAdmission();
    let releaseFirst!: () => void;
    const state = async() => ({ allowance: 1, running: 0 });
    const flush = () => new Promise(resolve => setTimeout(resolve, 0));
    const first = admission.run(state, () => new Promise<void>(resolve => { releaseFirst = resolve; }));
    await flush();
    let secondStarted = false;
    const second = admission.run(state, async() => { secondStarted = true; });
    await flush();
    expect(secondStarted).toBe(false);
    expect(admission.queued).toBe(1);
    releaseFirst();
    await Promise.all([first, second]);
    expect(secondStarted).toBe(true);
    expect(admission.running).toBe(0);
  });

  it('recounts live work when an unrelated task settles and starts queued work FIFO', async() => {
    // risk: stale cross-job counts strand workers or exceed machine allowance
    const admission = new BudgetWorkerAdmission();
    let liveRunning = 0;
    const snapshot = async() => ({ allowance: 2, running: liveRunning });
    let finish!: () => void;
    const order: string[] = [];
    const first = admission.run(snapshot, () => new Promise<void>(resolve => { order.push('first'); finish = resolve; }));
    await Promise.resolve();
    const second = admission.run(snapshot, async() => { order.push('second'); });
    const third = admission.run(snapshot, async() => { order.push('third'); });
    liveRunning = 1;
    await admission.slotMayHaveFreed();
    expect(order).toEqual(['first']);
    liveRunning = 0;
    await admission.slotMayHaveFreed();
    expect(order).toEqual(['first', 'second']);
    finish();
    await Promise.all([first, second, third]);
    expect(order).toEqual(['first', 'second', 'third']);
  });

  it('drains queued work when policy becomes unavailable (fail-open)', async() => {
    // risk: a deleted/invalid policy file must never deadlock hidden work
    const admission = new BudgetWorkerAdmission();
    let policyExists = true;
    const snapshot = async() => policyExists ? { allowance: 1, running: 0 } : { allowance: null, running: 0 };
    let finish!: () => void;
    const first = admission.run(snapshot, () => new Promise<void>(resolve => { finish = resolve; }));
    await Promise.resolve();
    let started = false;
    const second = admission.run(snapshot, async() => { started = true; });
    await Promise.resolve();
    expect(started).toBe(false);
    policyExists = false;
    await admission.slotMayHaveFreed();
    await second;
    expect(started).toBe(true);
    finish();
    await first;
  });

  it('does not count a running parent task that owns a child job', () => {
    // risk: manager/orchestrator tasks must not consume scarce worker slots
    expect(countBudgetWorkers([
      { jobId: 'manager', visibility: 'hidden', tasks: [{ status: 'running' }] },
      { jobId: 'worker', parentJobId: 'manager', parentTaskIndex: 0, visibility: 'hidden', tasks: [{ status: 'running' }] },
    ])).toBe(1);
  });

  it('admits a child at cap one while its own parent task is running', async() => {
    // risk: a manager holding the only slot can deadlock all of its workers
    const admission = new BudgetWorkerAdmission();
    const jobs = [
      { jobId: 'manager', visibility: 'hidden', tasks: [{ status: 'running' }] },
      { jobId: 'child-job', parentJobId: 'manager', parentTaskIndex: 0, visibility: 'hidden', tasks: [{ status: 'queued' }] },
    ];
    let started = false;
    await admission.run(async() => ({ allowance: 1, running: countBudgetWorkers(jobs) }), async() => { started = true; });
    expect(started).toBe(true);
  });

  it('keeps FIFO order when a parent exclusion opens the only slot', async() => {
    // risk: orchestrator exclusion must not let later workers jump the queue
    const admission = new BudgetWorkerAdmission();
    const jobs = [
      { jobId: 'manager', visibility: 'hidden', tasks: [{ status: 'running' }] },
      { jobId: 'child', parentJobId: 'manager', parentTaskIndex: 0, visibility: 'hidden', tasks: [{ status: 'queued' }] },
    ];
    const state = async() => ({ allowance: 1, running: countBudgetWorkers(jobs) });
    const order: string[] = [];
    await Promise.all([
      admission.run(state, async() => { order.push('first'); }),
      admission.run(state, async() => { order.push('second'); }),
    ]);
    expect(order).toEqual(['first', 'second']);
  });

  it('uses one FIFO admission queue for machine and container limits; a parked parent releases both dimensions', async() => {
    // risk: resource bounds and deadlock — a manager waiting on children must not pin the only container slot.
    const admission = new BudgetWorkerAdmission();
    const snapshot = async() => ({ allowance: null, running: 0, limits: [
      { key: 'workers', allowance: null, running: 0 },
      { key: 'containers', allowance: 1, running: 0 },
    ] });
    const flush = () => new Promise(resolve => setTimeout(resolve, 0));
    let releaseParent!: () => void;
    let parentLease!: import('../../../services/BudgetWorkerAdmission').AdmissionLease;
    const parent = admission.run(snapshot, async lease => {
      parentLease = lease;
      await new Promise<void>(resolve => { releaseParent = resolve; });
    });
    await flush();
    parentLease.release(); // Parent parked and closed its container.
    let childStarted = false;
    await admission.run(snapshot, async() => { childStarted = true; });
    expect(childStarted).toBe(true);
    await parentLease.reacquire(); // The awakened manager must reacquire before continuing its container turn.
    expect(admission.reserved('containers')).toBe(1);
    releaseParent();
    await parent;
  });

  it('fails closed when a container admission snapshot cannot read the live count', async() => {
    // risk: disk/RAM protection — a temporary DB/settings failure must not turn the default cap into unlimited starts.
    const admission = new BudgetWorkerAdmission();
    const controller = new AbortController();
    let started = false;
    const queued = admission.run(async() => { throw new Error('count unavailable'); }, async() => { started = true; }, controller.signal, true);
    await new Promise(resolve => setTimeout(resolve, 0));
    expect(started).toBe(false);
    expect(admission.queued).toBe(1);
    controller.abort();
    await expect(queued).rejects.toMatchObject({ name: 'AbortError' });
    expect(admission.queued).toBe(0);
  });

  it('drains existing FIFO work when the configured cap is raised without preempting running work when lowered', async() => {
    // risk: runtime policy changes must not strand queued work or kill live workers.
    const admission = new BudgetWorkerAdmission();
    let cap = 1;
    const state = async() => ({ allowance: null, running: 0, limits: [{ key: 'containers', allowance: cap, running: 0 }] });
    const flush = () => new Promise(resolve => setTimeout(resolve, 0));
    let finish!: () => void;
    const first = admission.run(state, () => new Promise<void>(resolve => { finish = resolve; }));
    await flush();
    let secondStarted = false;
    const second = admission.run(state, async() => { secondStarted = true; });
    await flush();
    expect(secondStarted).toBe(false);
    cap = 2;
    await admission.slotMayHaveFreed();
    await second;
    expect(secondStarted).toBe(true);
    cap = 0;
    finish();
    await first;
    expect(admission.running).toBe(0);
  });

  it('removes an aborted queued task so it cannot start after a slot frees', async() => {
    // risk: stop semantics — stopped queued work must not consume capacity later.
    const admission = new BudgetWorkerAdmission();
    const controller = new AbortController();
    let finish!: () => void;
    const state = async() => ({ allowance: 1, running: 0 });
    const flush = () => new Promise(resolve => setTimeout(resolve, 0));
    const first = admission.run(state, () => new Promise<void>(resolve => { finish = resolve; }));
    await flush();
    let queuedStarted = false;
    const queued = admission.run(state, async() => { queuedStarted = true; }, controller.signal);
    await flush();
    expect(admission.queued).toBe(1);
    controller.abort();
    await expect(queued).rejects.toMatchObject({ name: 'AbortError' });
    expect(admission.queued).toBe(0);
    finish();
    await first;
    expect(queuedStarted).toBe(false);
  });

  it('holds a synchronous parent lease out of the child batch and never exceeds the saturated container cap', async() => {
    // risk: hard cap and deadlock — a manager waiting synchronously must yield its slot so every child can finish.
    const admission = new BudgetWorkerAdmission();
    const projector = new AgentQueuePositionProjector();
    const children: QueuedAgentTaskIdentity[] = [
      { jobId: 'child-a', taskIndex: 0, createdAt: 100 },
      { jobId: 'child-b', taskIndex: 0, createdAt: 200 },
      { jobId: 'child-c', taskIndex: 0, createdAt: 300 },
    ];
    let queuedChildren = [...children];
    let active = 1; // The parent owns one container before it waits.
    let activeChildren = 0;
    let releaseChildren!: () => void;
    const bothChildrenRunning = new Promise<void>(resolve => { releaseChildren = resolve; });
    let liveContainers = 0;
    let peak = 1;
    const completed: string[] = [];
    const state = async(queuePosition?: number) => ({ allowance: null, running: 0, limits: [
      { key: 'workers', allowance: null, running: 0 },
      // Mirror the durable count: a synchronous parent still has task_status=running while its container is parked.
      { key: 'containers', allowance: 2, running: Math.max(0, liveContainers - admission.reserved('containers')) },
    ], queuePosition });
    let parentCompleted = false;

    await admission.run(() => state(), async lease => {
        liveContainers = 1;
        lease.setWaitHooks({ park: async() => { active = 0; }, resume: async() => { active = 1; } });
        await admission.waitWhileOwnerReleased('parent#0', async() => {
          await Promise.all(children.map(child => admission.run(async() => {
            const key = `${ child.jobId }#${ child.taskIndex }`;
            const position = projector.project(queuedChildren).get(key);
            return state(position);
          }, async() => {
            queuedChildren = queuedChildren.filter(item => item.jobId !== child.jobId);
            active++;
            activeChildren++;
            liveContainers++;
            peak = Math.max(peak, active);
            expect(admission.reserved('containers')).toBeLessThanOrEqual(2);
            await admission.slotMayHaveFreed();
            if (activeChildren === 2) releaseChildren();
            await bothChildrenRunning; // Prove the parent gave both cap slots to children while it waits.
            await new Promise(resolve => setTimeout(resolve, 0));
            active--;
            activeChildren--;
            liveContainers--;
            completed.push(child.jobId);
          }, undefined, true, `${ child.jobId }#${ child.taskIndex }`, child, 'parent#0')));
        }, children.length);
        expect(active).toBe(1); // The parent container was recreated before it resumes.
        peak = Math.max(peak, active);
        parentCompleted = true;
        active--;
        liveContainers--;
    }, undefined, true, 'parent#0', { jobId: 'parent', taskIndex: 0, createdAt: 50 });

    expect(completed).toHaveLength(3);
    expect(parentCompleted).toBe(true);
    expect(peak).toBe(2); // Both child slots are usable while the parent container is parked.
    expect(peak).toBeLessThanOrEqual(2);
    expect(admission.reserved('containers')).toBe(0);
  }, 3_000);

  it('dispatches four queued jobs in the same order as their durable displayed positions', async() => {
    // risk: visible FIFO positions must match the actual order that begins worker containers.
    const admission = new BudgetWorkerAdmission();
    const projector = new AgentQueuePositionProjector();
    const durableQueue: QueuedAgentTaskIdentity[] = [
      // Same creation millisecond exercises the durable id tie-break as well as arrival-order independence.
      { jobId: 'job-d', taskIndex: 0, createdAt: 100 },
      { jobId: 'job-b', taskIndex: 0, createdAt: 100 },
      { jobId: 'job-c', taskIndex: 0, createdAt: 100 },
      { jobId: 'job-a', taskIndex: 0, createdAt: 100 },
    ];
    let queued = [...durableQueue];
    const displayed = projector.project(durableQueue);
    const expected = [...displayed.entries()].sort((left, right) => left[1] - right[1]).map(([key]) => key);
    const dispatched: string[] = [];
    const state = async(entry: QueuedAgentTaskIdentity) => ({
      allowance: null, running: 0,
      limits: [{ key: 'containers', allowance: 1, running: 0 }],
      queuePosition: projector.project(queued).get(`${ entry.jobId }#${ entry.taskIndex }`),
    });

    await Promise.all([...durableQueue].reverse().map(entry => admission.run(
      () => state(entry),
      async() => {
        const key = `${ entry.jobId }#${ entry.taskIndex }`;
        dispatched.push(key);
        queued = queued.filter(item => item.jobId !== entry.jobId);
        await admission.slotMayHaveFreed();
      },
      undefined,
      true,
      `${ entry.jobId }#${ entry.taskIndex }`,
      entry,
    )));

    expect(dispatched).toEqual(expected);
  }, 3_000);

  it('reacquires a completed synchronous parent before a never-started job', async() => {
    // risk: a resumed manager must not be starved by never-started work after its child batch completes.
    const admission = new BudgetWorkerAdmission();
    const projector = new AgentQueuePositionProjector();
    const child: QueuedAgentTaskIdentity = { jobId: 'child', taskIndex: 0, createdAt: 200 };
    const never: QueuedAgentTaskIdentity = { jobId: 'never', taskIndex: 0, createdAt: 300 };
    let queued = [child, never];
    const order: string[] = [];
    let startChild!: () => void;
    let finishChild!: () => void;
    const childStarted = new Promise<void>(resolve => { startChild = resolve; });
    const childFinished = new Promise<void>(resolve => { finishChild = resolve; });
    let neverStarted: Promise<void> | undefined;
    const state = async(queuePosition?: number) => ({
      allowance: null, running: 0,
      limits: [{ key: 'containers', allowance: 1, running: 0 }],
      queuePosition,
    });

    await admission.run(() => state(), async() => {
        await admission.waitWhileOwnerReleased('parent#0', async() => {
          const childRun = admission.run(async() => {
            const position = projector.project(queued).get('child#0');
            return state(position);
          }, async() => {
            queued = queued.filter(item => item.jobId !== 'child');
            await admission.slotMayHaveFreed();
            order.push('child-started');
            startChild();
            await childFinished;
            order.push('child-finished');
          }, undefined, true, 'child#0', child, 'parent#0');

          await childStarted;
          neverStarted = admission.run(async() => state(projector.project(queued).get('never#0')), async() => {
            order.push('never-started');
          }, undefined, true, 'never#0', never);
          finishChild();
          await childRun;
        }, 1);
        order.push('parent-resumed');
    }, undefined, true, 'parent#0', { jobId: 'parent', taskIndex: 0, createdAt: 400 });
    if (!neverStarted) throw new Error('never-started task was not queued');
    await neverStarted;
    expect(order).toEqual(['child-started', 'child-finished', 'parent-resumed', 'never-started']);
  }, 3_000);
});
