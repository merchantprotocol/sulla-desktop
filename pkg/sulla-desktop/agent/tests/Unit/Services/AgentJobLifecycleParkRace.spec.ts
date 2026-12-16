// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

// Story: Coding Managers survive being woken while they park or resume, so that no manager dies with
//        "The matching worker container is still running and cannot be resumed twice".
// Asked: 2026-12-16 · Source: Coding Manager brief for epic/manager-double-resume (PR #4022), Jonathon's request via the Product Owner
// Catches: a wake in the container-stop gap or the resume gap that is not routed to the one live runner.

import { describe, expect, it, vi } from 'vitest';

import { AgentJobLifecycleService } from '../../../services/AgentJobLifecycleService';

vi.mock('electron', () => ({ app: { getPath: () => '/tmp', getVersion: () => '0.0.0-test', isPackaged: false }, safeStorage: {} }));

const THREAD = 'thread-park-race';

function service(): AgentJobLifecycleService {
  return new AgentJobLifecycleService({ openChildrenForThread: async() => 1 }, vi.fn(), vi.fn());
}

/** Runner start: the real claim when the product has one (older code had none, so the gap is simply unowned). */
function claim(lifecycle: AgentJobLifecycleService): void { (lifecycle as any).claimRunner?.(THREAD) }

/**
 * One park -> wake -> resume cycle exactly as spawn_agent runs it: the product's parkAndWaitForWake when it
 * exists, otherwise the original sequence (stop the container, THEN register the waiter).
 */
async function parkCycle(lifecycle: AgentJobLifecycleService, stop: () => Promise<void>, resume: () => Promise<void>): Promise<void> {
  const parkAndWait = (lifecycle as any).parkAndWaitForWake;
  if (parkAndWait) await parkAndWait.call(lifecycle, THREAD, stop);
  else { await stop(); await lifecycle.waitForWake(THREAD) }
  await resume();
}

const deferred = () => { let release!: () => void; const promise = new Promise<void>(resolve => { release = resolve }); return { promise, release } };

describe('manager park/resume race (epic/manager-double-resume)', () => {
  // Story 1: a wake during the container stop is accepted by the parked runner, resumes after the stop, once
  it('hands a wake that lands during the container stop to the live waiter, and resumes only after the stop finishes', async() => {
    // risk: the wake finds no waiter, is treated as a dormant task, and a second copy launches while the first is stopping
    const lifecycle = service();
    claim(lifecycle);
    const stop = deferred();
    const events: string[] = [];
    const cycle = parkCycle(lifecycle, async() => { events.push('stop-begin'); await stop.promise; events.push('stop-end') }, async() => { events.push('resume') });
    await Promise.resolve();

    expect(lifecycle.hasLiveWaiter(THREAD), 'a live waiter must exist while the container is still stopping').toBe(true);
    expect(lifecycle.wake(THREAD), 'the wake is accepted by the parked runner').toBe(true);
    await Promise.resolve();
    expect(events, 'no resume may start before the stop has finished').not.toContain('resume');

    stop.release();
    await cycle;
    expect(events).toEqual(['stop-begin', 'stop-end', 'resume']);
  });

  // Story 1: two concurrent wakes collapse into one resume
  it('collapses two concurrent wakes during the stop into ONE resume (the second is latched, not a second launch)', async() => {
    // risk: both wakes start a resume, so the same container is resumed twice
    const lifecycle = service();
    claim(lifecycle);
    const stop = deferred();
    const resume = vi.fn(async() => {});
    const cycle = parkCycle(lifecycle, () => stop.promise, resume);
    await Promise.resolve();

    const accepted = [lifecycle.wake(THREAD), lifecycle.wake(THREAD)];
    stop.release();
    await cycle;

    expect(accepted[0], 'the first wake is accepted by the parked runner').toBe(true);
    expect(resume).toHaveBeenCalledTimes(1);
  });

  // Story 1b: a wake during the slow resume (waiter already released, run not active) belongs to the runner
  it('treats the runner as owner while it resumes, so a wake in the resume gap is latched for it and never starts a second copy', async() => {
    // risk: after the waiter is released and before the run is active (resume takes ~10 s) the thread looks dormant
    const lifecycle = service();
    claim(lifecycle);
    const resumeGate = deferred();
    let duringResume: { liveWaiter: boolean; owned: boolean | undefined; accepted: boolean } | undefined;
    const cycle = parkCycle(lifecycle, async() => {}, async() => {
      duringResume = {
        liveWaiter: lifecycle.hasLiveWaiter(THREAD),
        owned:      (lifecycle as any).isRunnerOwned?.(THREAD),
        accepted:   lifecycle.wake(THREAD),
      };
      await resumeGate.promise;
    });
    lifecycle.wake(THREAD);
    await Promise.resolve(); await Promise.resolve(); await Promise.resolve();
    resumeGate.release();
    await cycle;

    expect(duringResume?.liveWaiter, 'the waiter was released when the wake arrived').toBe(false);
    expect(duringResume?.owned, 'the thread must still read as runner-owned, so routers inject instead of dispatching a fresh launch').toBe(true);
    // the gap wake is latched: the runner's NEXT park returns at once instead of losing it
    await expect(Promise.race([lifecycle.waitForWake(THREAD).then(() => 'woken'), new Promise(r => setTimeout(() => r('lost'), 50))])).resolves.toBe('woken');
  });

  // Story 3: a failed container stop never leaks the waiter and never gives up ownership
  it('releases the waiter when the container stop fails, while the runner keeps ownership', async() => {
    // risk: a leaked waiter swallows every later wake; dropped ownership lets a second copy launch
    const lifecycle = service();
    claim(lifecycle);
    const parkAndWait = (lifecycle as any).parkAndWaitForWake;
    const outcome = parkAndWait
      ? await parkAndWait.call(lifecycle, THREAD, async() => { throw new Error('docker stop failed') }).then(() => 'resolved', (error: Error) => error.message)
      : 'no parkAndWaitForWake';

    expect(outcome).toBe('docker stop failed');
    expect(lifecycle.hasLiveWaiter(THREAD), 'no waiter may leak after a failed stop').toBe(false);
    expect((lifecycle as any).isRunnerOwned?.(THREAD), 'the runner still owns the thread so a retry resumes in place').toBe(true);
  });
});
