// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
import { describe, expect, it } from 'vitest';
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

  it('releases the active reservation during admission backoff and reacquires through FIFO before retry', async() => {
    // risk: a container-capacity wait occupies a worker budget slot and starves unrelated ready work
    const admission = new BudgetWorkerAdmission();
    let liveRunning = 0;
    const snapshot = async() => ({ allowance: 1, running: Math.max(0, liveRunning - admission.running - admission.yieldedReservations) });
    const order: string[] = [];
    let firstStarted!: () => void;
    let resumeAdmissionWait!: () => void;
    let resumeSecond!: () => void;
    let secondStarted!: () => void;
    const admissionWait = new Promise<void>(resolve => { resumeAdmissionWait = resolve });
    const firstStartedSignal = new Promise<void>(resolve => { firstStarted = resolve });
    const secondStartedSignal = new Promise<void>(resolve => { secondStarted = resolve });
    const secondWait = new Promise<void>(resolve => { resumeSecond = resolve });

    const first = admission.run(snapshot, async reservation => {
      liveRunning++;
      order.push('first');
      firstStarted();
      await reservation.waitWithoutReservation(async() => { order.push('backoff'); await admissionWait });
      order.push('first-reacquired');
      liveRunning--;
    });
    await firstStartedSignal;
    const second = admission.run(snapshot, async() => { liveRunning++; order.push('second'); secondStarted(); await secondWait; liveRunning-- });
    await secondStartedSignal;
    expect(admission.yieldedReservations).toBe(1);
    const third = admission.run(snapshot, async() => { order.push('third') });
    resumeAdmissionWait();
    await Promise.resolve();
    expect(order).toEqual(['first', 'backoff', 'second']);
    resumeSecond();
    await Promise.all([first, second, third]);
    expect(order).toEqual(['first', 'backoff', 'second', 'third', 'first-reacquired']);
    expect(admission.running).toBe(0);
    expect(admission.yieldedReservations).toBe(0);
    expect(admission.queued).toBe(0);
  });

  it('does not reacquire or retain a slot after an admission wait aborts', async() => {
    // risk: cancelled admission retries keep consuming the delegated worker allowance
    const admission = new BudgetWorkerAdmission();
    const controller = new AbortController();
    await expect(admission.run(async() => ({ allowance: 1, running: 0 }), async reservation => {
      await reservation.waitWithoutReservation(async() => {
        controller.abort();
        throw Object.assign(new Error('cancelled'), { name: 'AbortError' });
      }, controller.signal);
    })).rejects.toMatchObject({ name: 'AbortError' });
    expect(admission.running).toBe(0);
    expect(admission.yieldedReservations).toBe(0);
    expect(admission.queued).toBe(0);
  });

  it('removes an aborted FIFO reacquisition instead of retaining a yielded reservation', async() => {
    // risk: a stopped task remains budget-queued after its capacity wait ends
    const admission = new BudgetWorkerAdmission();
    const snapshot = async() => ({ allowance: 1, running: 0 });
    const controller = new AbortController();
    let finishBackoff!: () => void;
    let finishOther!: () => void;
    let backoffStarted!: () => void;
    let otherStarted!: () => void;
    const backoffStartedSignal = new Promise<void>(resolve => { backoffStarted = resolve });
    const otherStartedSignal = new Promise<void>(resolve => { otherStarted = resolve });
    const backoffGate = new Promise<void>(resolve => { finishBackoff = resolve });
    const otherGate = new Promise<void>(resolve => { finishOther = resolve });

    const yielded = admission.run(snapshot, async reservation => {
      await reservation.waitWithoutReservation(async() => { backoffStarted(); await backoffGate }, controller.signal);
    });
    await backoffStartedSignal;
    const other = admission.run(snapshot, async() => { otherStarted(); await otherGate });
    await otherStartedSignal;
    finishBackoff();
    await new Promise(resolve => setTimeout(resolve, 0));
    expect(admission.queued).toBe(1);
    controller.abort();
    await expect(yielded).rejects.toMatchObject({ name: 'AbortError' });
    expect(admission.queued).toBe(0);
    expect(admission.yieldedReservations).toBe(0);
    finishOther();
    await other;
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
});
