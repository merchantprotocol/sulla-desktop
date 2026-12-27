// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { RunLivenessClock } from '../../../services/RunLivenessClock';
import { SuspendAwareClock, SuspendAwareClockFactory } from '../../../services/SuspendAwareClock';
import { AbortService } from '../../../services/AbortService';
import { HiddenAgentRunInterrupter, HiddenAgentWakeRecovery, WakeRetryBackoff } from '../../../services/HiddenAgentWakeRecovery';
import type { AgentJob } from '../../../tools/agents/jobRegistry';

const taskJob = (visibility: 'hidden' | 'tab' = 'hidden'): AgentJob => ({
  jobId: 'sleep-job', status: 'running', createdAt: 1, finishedAt: null, taskCount: 1, results: [], visibility,
  tasks: [{ agentId: 'worker', label: 'Worker', prompt: 'continue', status: 'running', threadId: 'sleep-thread', generation: 1 }],
});

const recoveries: HiddenAgentWakeRecovery[] = [];
const trackedRecovery = (...args: ConstructorParameters<typeof HiddenAgentWakeRecovery>): HiddenAgentWakeRecovery => {
  const instance = new HiddenAgentWakeRecovery(...args);
  recoveries.push(instance);
  return instance;
};

// RecoveryScheduler spreads retries by ±20% jitter (#3666); pin it to zero so retry timings here are exact.
beforeEach(() => { vi.spyOn(Math, 'random').mockReturnValue(0.5) });

afterEach(() => {
  for (const recovery of recoveries) recovery.dispose();
  recoveries.length = 0;
  vi.restoreAllMocks();
  vi.useRealTimers();
});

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

  it('builds run clocks from injected wall and monotonic sources, so a CLI watchdog never reads real hrtime', () => {
    // risk: liveness — a watchdog whose monotonic source is not controlled misreads time and never (or always) stalls.
    let wall = 5_000, monotonic = 900;
    const clocks = new SuspendAwareClockFactory({ wallTime: () => wall, monotonicTime: () => monotonic }, 50);
    const run = new RunLivenessClock(1_000, 10_000, undefined, undefined, clocks.create());

    wall += 30 * 60_000; // asleep: wall moved, monotonic did not
    expect(run.verdict()).toEqual({ kind: 'alive' });
    expect(run.suspendMarks()).toEqual({ lastSuspendAt: 5_000, lastResumeAt: 5_000 + 30 * 60_000 });

    wall += 1_000; monotonic += 1_000; // awake and silent past the limit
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
    const graphState = { metadata: { delegatedJobId: job.jobId, delegatedTaskIndex: 0, modelDecisionTask: { jobId: job.jobId, taskIndex: 0, generation: 1, threadId: 'sleep-thread' }, runtimeRunnerActive: true, runtimeInterrupted: false, options: { abort } } };
    const resumed: Array<[string, number]> = [];
    const recovery = trackedRecovery(
      { list: async() => [job, taskJob('tab')], getJob: async jobId => jobId === job.jobId ? job : undefined },
      new HiddenAgentRunInterrupter({ get: threadId => threadId === 'sleep-thread' ? graphState : undefined }),
      (current, index) => { resumed.push([current.jobId, index]) },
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
    const recovery = trackedRecovery(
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
    const recovery = trackedRecovery(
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
    const recovery = trackedRecovery(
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

  it('backs off exponentially up to a ceiling while a wake stays deferred', async() => {
    // risk: efficiency — a wake deferred for hours re-runs job/readiness/decision lookups every second.
    vi.useFakeTimers();
    const job = taskJob();
    const graphState = { metadata: { delegatedJobId: job.jobId, delegatedTaskIndex: 0, modelDecisionTask: { jobId: job.jobId, taskIndex: 0, generation: 1, threadId: 'sleep-thread' }, runtimeRunnerActive: true, options: { abort: new AbortService() } } };
    let attempts = 0;
    const recovery = trackedRecovery(
      { list: async() => [job], getJob: async() => job },
      new HiddenAgentRunInterrupter({ get: threadId => threadId === 'sleep-thread' ? graphState : undefined }),
      () => ++attempts < 6 ? 'deferred' : 'accepted',
      { hasPendingDecision: async() => false },
      new WakeRetryBackoff(1_000, 4_000),
    );

    recovery.suspend();
    const wake = recovery.resume();
    await vi.advanceTimersByTimeAsync(0);
    expect(attempts).toBe(1);
    await vi.advanceTimersByTimeAsync(1_000); // retry 1 after 1s
    expect(attempts).toBe(2);
    await vi.advanceTimersByTimeAsync(1_999); // retry 2 waits 2s
    expect(attempts).toBe(2);
    await vi.advanceTimersByTimeAsync(1);
    expect(attempts).toBe(3);
    await vi.advanceTimersByTimeAsync(4_000); // retry 3 waits 4s
    expect(attempts).toBe(4);
    await vi.advanceTimersByTimeAsync(3_999); // capped at 4s, not 8s
    expect(attempts).toBe(4);
    await vi.advanceTimersByTimeAsync(1);
    expect(attempts).toBe(5);
    await vi.advanceTimersByTimeAsync(4_000);
    await wake;
    expect(attempts).toBe(6);
  });

  it('stops retrying a deferred wake while the worker waits on a decision', async() => {
    // risk: efficiency — a worker waiting hours on the human must be woken by decision delivery, not by polling.
    vi.useFakeTimers();
    const job = taskJob();
    const graphState = { metadata: { delegatedJobId: job.jobId, delegatedTaskIndex: 0, modelDecisionTask: { jobId: job.jobId, taskIndex: 0, generation: 1, threadId: 'sleep-thread' }, runtimeRunnerActive: true, options: { abort: new AbortService() } } };
    let attempts = 0;
    const decisionChecks: string[] = [];
    const recovery = trackedRecovery(
      { list: async() => [job], getJob: async() => job },
      new HiddenAgentRunInterrupter({ get: threadId => threadId === 'sleep-thread' ? graphState : undefined }),
      () => { attempts++; return 'deferred' },
      { hasPendingDecision: async threadId => { decisionChecks.push(threadId); return true } },
    );

    recovery.suspend();
    const wake = recovery.resume();
    await vi.advanceTimersByTimeAsync(60 * 60_000);
    await wake;
    expect(attempts).toBe(1);
    expect(decisionChecks).toEqual(['sleep-thread']);
  });

  it('keeps tasks interrupted by an earlier suspend when a second suspend arrives before resume', async() => {
    // risk: lifecycle — a double suspend event drops the first interrupted workers and they never wake.
    const job = taskJob();
    const abort = new AbortService();
    const graphState = { metadata: { delegatedJobId: job.jobId, delegatedTaskIndex: 0, modelDecisionTask: { jobId: job.jobId, taskIndex: 0, generation: 1, threadId: 'sleep-thread' }, runtimeRunnerActive: true, options: { abort } } as any };
    const resumed: Array<[string, number]> = [];
    const recovery = trackedRecovery(
      { list: async() => [job], getJob: async() => job },
      new HiddenAgentRunInterrupter({ get: threadId => threadId === 'sleep-thread' ? graphState : undefined }),
      (current, index) => { resumed.push([current.jobId, index]) },
    );

    recovery.suspend();
    await vi.waitFor(() => expect(abort.signal.aborted).toBe(true));
    // The interrupted runner unwinds before the second suspend event, so a fresh capture finds nothing.
    graphState.metadata.runtimeRunnerActive = false;
    recovery.suspend();
    await recovery.resume();
    expect(resumed).toEqual([[job.jobId, 0]]);
  });
});

// Story: Jonathon never loses chat continuations when suspend capture fails during wake recovery
// Asked: 2026-12-10 · Source: wake-load epic W4 and review brief F2
// Catches: a rejected hidden-worker capture poisoning resume before additional chat tasks dispatch
it('dispatches chat continuation tasks when suspend capture rejects', async() => {
  vi.useFakeTimers();
  const chatContinuation = vi.fn().mockResolvedValue(undefined);
  const recovery = trackedRecovery(
    { list: async() => { throw new Error('database pausing'); }, getJob: async() => undefined },
    new HiddenAgentRunInterrupter({ get: () => undefined }),
    vi.fn(),
  );
  vi.spyOn(console, 'error').mockImplementation(() => undefined);

  recovery.suspend();
  const resumed = recovery.resume([{ id: 'chat:continue', priority: 1, run: chatContinuation }]);
  await vi.advanceTimersByTimeAsync(0);
  await resumed;

  expect(chatContinuation).toHaveBeenCalledOnce();
});
