// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import { afterEach, describe, expect, it, vi } from 'vitest';
import { RunLivenessClock } from '../../../services/RunLivenessClock';
import { SuspendAwareClock } from '../../../services/SuspendAwareClock';
import { AbortService } from '../../../services/AbortService';
import { HiddenAgentRunInterrupter, HiddenAgentWakeRecovery } from '../../../services/HiddenAgentWakeRecovery';
import type { AgentJob } from '../../../tools/agents/jobRegistry';

const taskJob = (visibility: 'hidden' | 'tab' = 'hidden'): AgentJob => ({
  jobId: 'sleep-job', status: 'running', createdAt: 1, finishedAt: null, taskCount: 1, results: [], visibility,
  tasks: [{ agentId: 'worker', label: 'Worker', prompt: 'continue', status: 'running', threadId: 'sleep-thread', generation: 1 }],
});

afterEach(() => vi.useRealTimers());

describe('suspend-aware worker recovery', () => {
  it('does not count a simulated long system suspend as run silence', () => {
    // risk: liveness — sleeping longer than the stall window is not provider silence.
    let wall = 1_000, monotonic = 1_000;
    const clock = new SuspendAwareClock(() => wall, () => monotonic, 50);
    const run = new RunLivenessClock(1_000, 10_000, () => clock.now());

    wall += 60_000;
    monotonic += 5;

    expect(run.verdict()).toEqual({ kind: 'alive' });
  });

  it('maps provider bridge wall timestamps into the awake clock without masking later silence', () => {
    // risk: wall-epoch bridge timestamps keep a resumed CLI alive forever after the run clock shifts.
    let wall = 1_000, monotonic = 1_000, externalActivityAt = 1_000;
    const clock = new SuspendAwareClock(() => wall, () => monotonic, 50);
    const run = new RunLivenessClock(1_000, 10_000, undefined, () => externalActivityAt, clock);
    wall += 60_000;
    monotonic += 5;
    externalActivityAt = wall;
    expect(run.verdict()).toEqual({ kind: 'alive' });

    wall += 1_500;
    monotonic += 1_500;
    expect(run.verdict()).toMatchObject({ kind: 'silent' });
  });

  it('keeps tool duration on the same sleep-adjusted clock as stall detection', () => {
    // risk: an ordinary long command is mislabeled hung because its age includes time asleep.
    let wall = 1_000, monotonic = 1_000;
    const clock = new SuspendAwareClock(() => wall, () => monotonic, 50);
    const run = new RunLivenessClock(1_000, 2 * 60 * 60_000, () => clock.now());
    run.toolStarted('build', 'command_execution');
    wall += 60 * 60_000;
    monotonic += 5;

    expect(run.verdict()).toEqual({ kind: 'alive' });
    expect(run.describeHungTool()).toBe('tool still running for 0m: command_execution');
  });

  it('interrupts and re-drives only an active hidden worker on resume', async() => {
    // risk: lifecycle — hidden graph.execute work must continue after sleep aborts its stream.
    const job = taskJob();
    const abort = new AbortService();
    const graphState = { metadata: { delegatedJobId: job.jobId, delegatedTaskIndex: 0, modelDecisionTask: { jobId: job.jobId, taskIndex: 0, generation: 1, threadId: 'sleep-thread' }, runtimeRunnerActive: true, options: { abort } } };
    const resumed: Array<[string, number]> = [];
    const recovery = new HiddenAgentWakeRecovery(
      { list: async() => [job, taskJob('tab')], getJob: async jobId => jobId === job.jobId ? job : undefined },
      new HiddenAgentRunInterrupter({ get: threadId => threadId === 'sleep-thread' ? graphState : undefined }),
      (current, index) => resumed.push([current.jobId, index]),
    );

    recovery.suspend();
    await recovery.resume();
    expect(graphState.metadata.runtimeInterrupted).toBe(true);
    expect(abort.signal.aborted).toBe(true);
    expect(resumed).toEqual([[job.jobId, 0]]);
  });

  it('serializes replacement hidden runs by thread across repeated sleep', async() => {
    // risk: lifecycle — repeated wake events must not start overlapping replacement graphs on one durable thread.
    vi.useFakeTimers();
    const job = taskJob();
    const graphState = { metadata: { delegatedJobId: job.jobId, delegatedTaskIndex: 0, modelDecisionTask: { jobId: job.jobId, taskIndex: 0, generation: 1, threadId: 'sleep-thread' }, runtimeRunnerActive: true, options: { abort: new AbortService() } } };
    const starts: string[] = [];
    let releaseFirst!: (result: 'deferred') => void;
    let markFirstStarted!: () => void;
    const firstRun = new Promise<'deferred'>(resolve => { releaseFirst = resolve });
    const firstStarted = new Promise<void>(resolve => { markFirstStarted = resolve });
    const recovery = new HiddenAgentWakeRecovery(
      { list: async() => [job], getJob: async() => job },
      new HiddenAgentRunInterrupter({ get: threadId => threadId === 'sleep-thread' ? graphState : undefined }),
      (_current, index) => {
        starts.push(`sleep-thread:${ index }`);
        if (starts.length === 1) {
          markFirstStarted();
          return firstRun;
        }
      },
    );

    recovery.suspend();
    const firstWake = recovery.resume();
    await firstStarted;

    recovery.suspend();
    const secondWake = recovery.resume();
    for (let index = 0; index < 10; index++) await Promise.resolve();
    expect(starts).toEqual(['sleep-thread:0']);

    releaseFirst('deferred');
    await vi.advanceTimersByTimeAsync(1_000);
    await Promise.all([firstWake, secondWake]);
    expect(starts).toEqual(['sleep-thread:0', 'sleep-thread:0']);
  });

  it('retries a deferred wake for the same still-running hidden task', async() => {
    // risk: lifecycle — an owned/deferred one-shot wake must not strand a live hidden task.
    vi.useFakeTimers();
    const job = taskJob();
    const graphState = { metadata: { delegatedJobId: job.jobId, delegatedTaskIndex: 0, modelDecisionTask: { jobId: job.jobId, taskIndex: 0, generation: 1, threadId: 'sleep-thread' }, runtimeRunnerActive: true, options: { abort: new AbortService() } } };
    let attempts = 0;
    const recovery = new HiddenAgentWakeRecovery(
      { list: async() => [job], getJob: async() => job },
      new HiddenAgentRunInterrupter({ get: threadId => threadId === 'sleep-thread' ? graphState : undefined }),
      () => ++attempts === 1 ? 'deferred' : 'accepted',
    );

    recovery.suspend();
    const wake = recovery.resume();
    await vi.advanceTimersByTimeAsync(1_000);
    await wake;

    expect(attempts).toBe(2);
    vi.useRealTimers();
  });

  it('does not retry a deferred wake after its task generation changes', async() => {
    // risk: lifecycle — a queued wake must not replay against a newer owner of the durable thread.
    vi.useFakeTimers();
    const job = taskJob();
    const graphState = { metadata: { delegatedJobId: job.jobId, delegatedTaskIndex: 0, modelDecisionTask: { jobId: job.jobId, taskIndex: 0, generation: 1, threadId: 'sleep-thread' }, runtimeRunnerActive: true, options: { abort: new AbortService() } } };
    let attempts = 0;
    const recovery = new HiddenAgentWakeRecovery(
      { list: async() => [job], getJob: async() => job },
      new HiddenAgentRunInterrupter({ get: threadId => threadId === 'sleep-thread' ? graphState : undefined }),
      () => {
        attempts++;
        job.tasks[0].generation = 2;
        return 'deferred';
      },
    );

    recovery.suspend();
    const wake = recovery.resume();
    await vi.advanceTimersByTimeAsync(1_000);
    await wake;

    expect(attempts).toBe(1);
    vi.useRealTimers();
  });
});
