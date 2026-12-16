// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

// Story: A Coding Manager whose container cannot be relaunched right now ("cannot be resumed twice") keeps waiting instead of dying.
// Asked: 2026-12-16 · Source: Coding Manager brief for epic/manager-double-resume (PR #4022), Jonathon's request via the Product Owner
// Catches: a retryable AgentLaunchError on resume failing a job whose workers are still running.

import { describe, expect, it, vi } from 'vitest';

import { ResumeLaunchRecovery, type ResumeLaunchRecoveryPorts } from '../../../services/ResumeLaunchRecovery';

const refusal = () => Object.assign(new Error('The matching worker container is still running and cannot be resumed twice'), { name: 'AgentLaunchError', retryable: true });
const target = { jobId: 'job-r', taskIndex: 0, threadId: 'thread-r' };

function ports(openWork: number, calls: string[]): ResumeLaunchRecoveryPorts {
  return {
    park: async() => { calls.push('park') }, waitForWake: async() => { calls.push('wait') },
    resume: async() => { calls.push('resume') }, cancelWait: async() => { calls.push('cancel') },
    openWork: async() => openWork, warn: vi.fn(),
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
});
