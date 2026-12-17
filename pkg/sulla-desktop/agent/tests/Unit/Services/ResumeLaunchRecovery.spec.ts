// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

// Story: A Coding Manager whose container cannot be relaunched right now ("cannot be resumed twice") keeps waiting instead of dying.
// Asked: 2026-12-16 · Source: Coding Manager brief for epic/manager-double-resume (PR #4022), Jonathon's request via the Product Owner
// Catches: a retryable AgentLaunchError on resume failing a job whose workers are still running; the retry wiping the agent's own wait; a retry loop outliving shutdown.

import { describe, expect, it, vi } from 'vitest';

import { ResumeLaunchRecovery, type ResumeLaunchRecoveryPorts, type ResumeLaunchWait } from '../../../services/ResumeLaunchRecovery';

const refusal = () => Object.assign(new Error('The matching worker container is still running and cannot be resumed twice'), { name: 'AgentLaunchError', retryable: true });
const target = { jobId: 'job-r', taskIndex: 0, threadId: 'thread-r' };

function ports(openWork: number, calls: string[], over: Partial<ResumeLaunchRecoveryPorts> = {}): ResumeLaunchRecoveryPorts {
  return {
    park: async() => { calls.push('park'); return { waitId: 'retry-wait' } }, pendingWait: async() => null, restoreWait: async() => { calls.push('restore') },
    waitForWake: async() => { calls.push('wait') }, afterWake: async() => true,
    resume: async() => { calls.push('resume') }, cancelWait: async() => { calls.push('cancel') },
    openWork: async() => openWork, raiseBlocker: vi.fn(async() => undefined), warn: vi.fn(),
    ...over,
  };
}

describe('resume launch recovery', () => {
  it('re-parks and retries on a retryable launch error, never throwing while work is open below', async() => {
    // risk: the manager dies on the 5th refusal with children still running, stranding their results
    const calls: string[] = [];
    let refusals = 0;
    const launch = vi.fn(async() => { if (refusals++ < 8) throw refusal() });

    await expect(new ResumeLaunchRecovery(ports(2, calls)).run(target, launch)).resolves.toBe(true);

    expect(launch).toHaveBeenCalledTimes(9);
    expect(calls.filter(c => c === 'park')).toHaveLength(8);
  });

  it('still gives up after the bound when nothing is open, and rethrows non-retryable errors at once', async() => {
    // risk: an unbounded retry loop on a permanently broken launch
    const calls: string[] = [];
    await expect(new ResumeLaunchRecovery(ports(0, calls)).run(target, async() => { throw refusal() })).rejects.toThrow(/cannot be resumed twice/);
    expect(calls.filter(c => c === 'park')).toHaveLength(ResumeLaunchRecovery.MAX_ATTEMPTS - 1);

    const fatal = vi.fn(async() => { throw new Error('boom') });
    await expect(new ResumeLaunchRecovery(ports(3, [])).run(target, fatal)).rejects.toThrow('boom');
    expect(fatal).toHaveBeenCalledTimes(1);
  });

  it('raises a blocker to the parent and gives up once open-work retries hit the ceiling', async() => {
    // risk: a manager loops forever re-parking while its container can never resume, and nobody is told
    const raiseBlocker = vi.fn(async() => undefined);
    const launch = vi.fn(async() => { throw refusal() });

    await expect(new ResumeLaunchRecovery(ports(2, [], { raiseBlocker })).run(target, launch)).rejects.toThrow(/cannot be resumed twice/);

    expect(launch).toHaveBeenCalledTimes(ResumeLaunchRecovery.MAX_OPEN_WORK_ATTEMPTS);
    expect(raiseBlocker).toHaveBeenCalledTimes(1);
    expect(raiseBlocker).toHaveBeenCalledWith('thread-r', expect.any(String), expect.any(String));
  });

  it("keeps the agent's own pending agents/wait deadline across the retry park and restores it after resume", async() => {
    // risk: the retry park overwrites the task's single wait row, so the agent's own timed wait silently vanishes
    const own: ResumeLaunchWait = { waitId: 'own-wait', jobId: 'job-r', taskIndex: 0, wakeAt: new Date('2026-12-17T00:00:00Z'), reason: 'check back tomorrow', state: 'scheduled' };
    const restoreWait = vi.fn(async() => undefined);
    let refusals = 0;

    await new ResumeLaunchRecovery(ports(1, [], { pendingWait: async() => own, restoreWait })).run(target, async() => { if (refusals++ < 1) throw refusal() });

    expect(restoreWait).toHaveBeenCalledWith(own);
  });

  it("does not 'restore' its own retry wait, and cancels only the retry's waitId", async() => {
    // risk: the recovery re-schedules its stale retry timer, or cancels the agent's newer wait
    const restoreWait = vi.fn(async() => undefined);
    const cancelWait = vi.fn(async() => undefined);
    const retry: ResumeLaunchWait = { waitId: 'retry-wait', jobId: 'job-r', taskIndex: 0, wakeAt: new Date(), reason: ResumeLaunchRecovery.RETRY_REASON, state: 'scheduled' };
    let refusals = 0;

    await new ResumeLaunchRecovery(ports(1, [], { pendingWait: async() => retry, restoreWait, cancelWait })).run(target, async() => { if (refusals++ < 2) throw refusal() });

    expect(restoreWait).not.toHaveBeenCalled();
    expect(cancelWait).toHaveBeenCalledWith('job-r', 0, 'retry-wait');
  });

  it.each([
    ['draining/returned/aborted (afterWake=false)', { afterWake: async() => false }],
    ['the signal aborted while re-parked', { signal: 'abort' }],
  ])('stops without relaunching when %s', async(_name, mode: any) => {
    // risk: a retry loop outlives shutdown/a returned task and starts a container for a task that must stay down
    const calls: string[] = [];
    const controller = new AbortController();
    const over: Partial<ResumeLaunchRecoveryPorts> = mode.afterWake ? { afterWake: mode.afterWake } : { waitForWake: async() => { controller.abort() } };
    const launch = vi.fn(async() => { throw refusal() });

    const result = await new ResumeLaunchRecovery(ports(1, calls, over)).run({ ...target, signal: controller.signal }, launch);

    expect(result).toBe(false);
    expect(launch).toHaveBeenCalledTimes(1);
    expect(calls).not.toContain('resume');
  });

  it('propagates the interruption error from afterWake (draining/runtimeInterrupted) instead of retrying', async() => {
    // risk: shutdown is swallowed by the retry loop, so recovery after restart never takes the task over
    const interruption = Object.assign(new Error('interrupted'), { runtimeInterrupted: true });
    const launch = vi.fn(async() => { throw refusal() });

    await expect(new ResumeLaunchRecovery(ports(1, [], { afterWake: async() => { throw interruption } })).run(target, launch)).rejects.toBe(interruption);
    expect(launch).toHaveBeenCalledTimes(1);
  });
});
