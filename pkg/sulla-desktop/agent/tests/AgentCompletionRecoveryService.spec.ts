// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import { describe, expect, it, vi } from 'vitest';
import { AgentCompletionServiceProvider } from '../app/Providers/AgentCompletionServiceProvider';
import { AgentCompletionInboxService } from '../app/Services/AgentCompletionInboxService';
import { AgentCompletionRecoveryService } from '../app/Services/AgentCompletionRecoveryService';
import { CompletionAcknowledgementService } from '../app/Services/CompletionAcknowledgementService';
import { CompletionFormatter } from '../app/Services/CompletionFormatter';
import { DelegatedCompletionHandoff } from '../app/Services/DelegatedCompletionHandoff';
import { CompletionIdleDispatcher } from '../app/Services/CompletionIdleDispatcher';
import { injectSteer } from '../utils/steerChannel';

const result = (label: string) => ({ label, status: 'completed' as const, output: label, threadId: `thread-${ label }` });

describe('AgentCompletionRecoveryService', () => {
  it('reconstructed recovery replays the same single-completion input identity into the parent', async() => {
    // risk: a restart between parent input persistence and completion acknowledgement must not invent a second logical completion.
    const accepted = result('recovered result');
    const job = {
      jobId: 'job-replay-identity', status: 'running', createdAt: 1, finishedAt: null, taskCount: 1,
      tasks: [{ status: 'running', returnedAt: 10, acceptedResult: accepted }], results: [],
      parentChannel: 'parent', parentThreadId: 'thread',
    };
    const source = { getPendingCompletions: vi.fn().mockResolvedValue([job]) };
    const state = { messages: [] as any[], metadata: { delegatedRunActive: true } };
    let id = 0;
    const handoff = (inbox: AgentCompletionInboxService) => new DelegatedCompletionHandoff(
      inbox,
      { hasLiveWaiter: () => true, wake: () => true },
      { firstDelivered: async() => undefined, acknowledge: async() => undefined },
      (target, message, options) => { injectSteer(target as any, message, options); },
      () => `completion-input-${ ++id }`,
    );

    const firstInbox = new AgentCompletionInboxService(new CompletionIdleDispatcher(), new CompletionFormatter(8_000));
    await new AgentCompletionRecoveryService(source as any, firstInbox, undefined, () => 100).recover();
    await handoff(firstInbox).deliver('parent', 'thread', state);

    const restartedInbox = new AgentCompletionInboxService(new CompletionIdleDispatcher(), new CompletionFormatter(8_000));
    const restartedRecovery = new AgentCompletionRecoveryService(source as any, restartedInbox, undefined, () => 100);
    await restartedRecovery.recover();
    await restartedRecovery.recover();
    await handoff(restartedInbox).deliver('parent', 'thread', state);

    const inputIds = state.messages.map(message => message.metadata.inputProducerId);
    expect(inputIds).toEqual(['completion:job-replay-identity:0', 'completion:job-replay-identity:0']);
    expect(new Set(inputIds).size).toBe(1);
    expect(state.messages.map(message => message.metadata.completionEntries)).toEqual([[expect.objectContaining({ jobId: job.jobId, taskIndex: 0 })], [expect.objectContaining({ jobId: job.jobId, taskIndex: 0 })]]);
  });

  it('recovers only undelivered task contracts and coalesces concurrent recovery', async() => {
    // risk: restart recovery must neither drop nor replay task contracts.
    const inbox = new AgentCompletionInboxService(new CompletionIdleDispatcher(), new CompletionFormatter(8_000));
    const source = {
      getPendingCompletions: vi.fn().mockResolvedValue([{
        jobId: 'job-recovered', status: 'completed', createdAt: 1, finishedAt: 2, taskCount: 2,
        tasks: [
          { completion: result('ready'), completionDeliveredAt: undefined },
          { completion: result('already-delivered'), completionDeliveredAt: 3 },
        ],
        results: [result('ready'), result('already-delivered')],
        parentChannel: 'parent', parentThreadId: 'thread',
      }]),
    };
    const recovery = new AgentCompletionRecoveryService(source as any, inbox);

    await Promise.all([recovery.recover(), recovery.recover()]);

    expect(source.getPendingCompletions).toHaveBeenCalledOnce();
    expect(inbox.take('parent', 'thread').map(entry => entry.taskIndex)).toEqual([0]);
    expect(recovery.inFlightCount()).toBe(0);
  });

  it('replays accepted contracts before runner settlement in durable acceptance order after restart', async() => {
    // risk: a process crash after durable acceptance but before runner exit must not strand or reorder child results.
    const inbox = new AgentCompletionInboxService(new CompletionIdleDispatcher(), new CompletionFormatter(8_000));
    const source = {
      getPendingCompletions: vi.fn().mockResolvedValue([{
        jobId: 'job-accepted-recovery', status: 'running', createdAt: 1, finishedAt: null, taskCount: 2,
        tasks: [
          { status: 'running', returnedAt: 20, acceptedResult: result('B') },
          { status: 'running', returnedAt: 10, acceptedResult: result('A') },
        ],
        results: [], parentChannel: 'parent', parentThreadId: 'thread',
      }]),
    };
    const recovery = new AgentCompletionRecoveryService(source as any, inbox, undefined, () => 100);

    await recovery.recover();

    const entries = inbox.take('parent', 'thread');
    expect(entries.map(entry => entry.taskIndex)).toEqual([1, 0]);
    expect(entries.map(entry => entry.results[0].label)).toEqual(['A', 'B']);
    expect(entries.every(entry => entry.acceptedResult)).toBe(true);
  });

  it('reissues a missed wake hint from the immutable accepted result without duplicating its inbox entry', async() => {
    // risk: a wake is only a hint — a dropped dispatch must be recoverable without losing or duplicating the durable winner.
    let wakeHints = 0;
    const dispatcher = new CompletionIdleDispatcher();
    dispatcher.register(() => { wakeHints++; });
    const inbox = new AgentCompletionInboxService(dispatcher, new CompletionFormatter(8_000));
    const accepted = result('accepted');
    const job: any = {
      jobId: 'job-missed-wake', status: 'running', createdAt: 1, finishedAt: null, taskCount: 1,
      tasks: [{ status: 'running', returnedAt: 10, acceptedResult: accepted }], results: [],
      parentChannel: 'parent', parentThreadId: 'thread',
    };
    const source = { getPendingCompletions: vi.fn().mockResolvedValue([job]) };
    const recovery = new AgentCompletionRecoveryService(source as any, inbox, undefined, () => 100);

    // First hint is intentionally not consumed; recovery must signal the existing entry again.
    inbox.enqueue('parent', 'thread', { jobId: job.jobId, taskIndex: 0, results: [accepted], acceptedResult: true, queuedAtMs: 10 });
    await recovery.recover();

    expect(wakeHints).toBe(2);
    expect(inbox.pendingCount()).toBe(1);
    expect(inbox.take('parent', 'thread').map(entry => entry.results[0])).toEqual([accepted]);
  });

  // Story: A parked manager's child result stays durable when dispatch fails so that a later recovery can wake the manager again
  // Asked: 2026-12-14 · Source: MESSAGE-WAKE-BRIEF.md W4 and W7
  // Catches: a failed parent dispatch acknowledging or losing the child result before any manager turn consumes it
  it('leaves a failed dispatch unacknowledged and replays it through a fresh recovery instance', async() => {
    const completion = result('retry after failed dispatch');
    const job: any = {
      jobId: 'job-failed-dispatch', status: 'completed', createdAt: 1, finishedAt: 10, taskCount: 1,
      tasks: [{ completion, returnedAt: 10 }], results: [completion],
      parentChannel: 'parent', parentThreadId: 'thread',
    };
    const source = { getPendingCompletions: vi.fn().mockResolvedValue([job]) };
    const firstInbox = new AgentCompletionInboxService(new CompletionIdleDispatcher(), new CompletionFormatter(8_000));
    await new AgentCompletionRecoveryService(source, firstInbox).recover();
    const acknowledge = vi.fn(async() => undefined);
    const failedHandoff = new DelegatedCompletionHandoff(
      firstInbox,
      { hasLiveWaiter: () => true, wake: () => true },
      { firstDelivered: vi.fn(async() => undefined), acknowledge },
      () => { throw new Error('parent dispatch unavailable'); },
      () => 'completion-input',
    );

    await expect(failedHandoff.deliver('parent', 'thread', { messages: [] })).rejects.toThrow('parent dispatch unavailable');
    expect(acknowledge).not.toHaveBeenCalled();
    expect(job.tasks[0].completionDeliveredAt).toBeUndefined();

    const restartedInbox = new AgentCompletionInboxService(new CompletionIdleDispatcher(), new CompletionFormatter(8_000));
    await new AgentCompletionRecoveryService(source, restartedInbox).recover();
    expect(restartedInbox.take('parent', 'thread')).toEqual([
      expect.objectContaining({ jobId: job.jobId, taskIndex: 0, results: [completion] }),
    ]);
  });

  // Story: Startup recovery retries a transient pending-result read so that a parked manager is not stranded after restart
  // Asked: 2026-12-14 · Source: MESSAGE-WAKE-BRIEF.md W7
  // Catches: a startup database read failure being swallowed or permanently wedging the recovery pass
  it('surfaces a transient startup pending-read failure and succeeds on the next recovery pass', async() => {
    const completion = result('startup retry');
    const job: any = {
      jobId: 'job-startup-read-retry', status: 'completed', createdAt: 1, finishedAt: 10, taskCount: 1,
      tasks: [{ completion, returnedAt: 10 }], results: [completion],
      parentChannel: 'parent', parentThreadId: 'thread',
    };
    const source = { getPendingCompletions: vi.fn()
      .mockRejectedValueOnce(new Error('database warming up'))
      .mockResolvedValueOnce([job]) };
    const inbox = new AgentCompletionInboxService(new CompletionIdleDispatcher(), new CompletionFormatter(8_000));
    const recovery = new AgentCompletionRecoveryService(source, inbox);

    await expect(recovery.recover()).rejects.toThrow('database warming up');
    expect(recovery.inFlightCount()).toBe(0);
    expect(inbox.pendingCount()).toBe(0);

    await expect(recovery.recover()).resolves.toBeUndefined();
    expect(source.getPendingCompletions).toHaveBeenCalledTimes(2);
    expect(inbox.take('parent', 'thread')).toEqual([
      expect.objectContaining({ jobId: job.jobId, taskIndex: 0, results: [completion] }),
    ]);
  });

  it('recovers an accepted contract even if its runner stopped before the parent acknowledged it', async() => {
    // risk: runner cleanup/stop after acceptance must not erase the durable winner from recovery.
    const inbox = new AgentCompletionInboxService(new CompletionIdleDispatcher(), new CompletionFormatter(8_000));
    const accepted = result('accepted before stop');
    const source = {
      getPendingCompletions: vi.fn().mockResolvedValue([{
        jobId: 'job-stopped-after-return', status: 'stopped', createdAt: 1, finishedAt: 30, taskCount: 1,
        tasks: [{ status: 'stopped', returnedAt: 20, acceptedResult: accepted }],
        results: [], parentChannel: 'parent', parentThreadId: 'thread',
      }]),
    };
    const recovery = new AgentCompletionRecoveryService(source, inbox, undefined, () => 100);

    await recovery.recover();

    expect(inbox.take('parent', 'thread')).toEqual([expect.objectContaining({
      jobId: 'job-stopped-after-return', taskIndex: 0, acceptedResult: true, results: [accepted],
    })]);
  });

  it('sweeps aged undelivered completions once and labels recovery with delivery time and current job state', async() => {
    // risk: a missed wake must be recovered without duplicate parent turns.
    let callback: (() => void) | undefined;
    const timer = {
      every: vi.fn((next: () => void) => { callback = next; return 1 as any; }),
      clear: vi.fn(),
    };
    const inbox = new AgentCompletionInboxService(new CompletionIdleDispatcher(), new CompletionFormatter(8_000));
    const source = { getPendingCompletions: vi.fn().mockResolvedValue([{
      jobId: 'job-sweep', status: 'completed', createdAt: 1, finishedAt: 10, taskCount: 1,
      tasks: [{ completion: result('sweep'), returnedAt: 10, completionFirstDeliveredAt: 50 }], results: [result('sweep')],
      parentChannel: 'parent', parentThreadId: 'thread',
    }]) };
    const recovery = new AgentCompletionRecoveryService(source as any, inbox, undefined, () => 200_000, timer as any);
    recovery.start(120_000, 120_000);
    callback?.();
    await recovery.recover();
    callback?.();
    await recovery.recover();

    const entries = inbox.take('parent', 'thread');
    expect(entries).toHaveLength(1);
    expect(inbox.format(entries)).toContain('[re-delivery: first delivered at');
    expect(inbox.format(entries)).toContain('[job state: completed]');
    recovery.dispose();
    expect(timer.clear).toHaveBeenCalledOnce();
  });

  it('does not replay a completion after its injection acknowledgment survives a simulated restart', async() => {
    // risk: restart after injection must not create a duplicate parent wake.
    const task: any = { completion: result('persisted'), returnedAt: 10, completionFirstDeliveredAt: 50 };
    const job: any = {
      jobId: 'job-persisted', status: 'completed', createdAt: 1, finishedAt: 10, taskCount: 1,
      tasks: [task], results: [task.completion], parentChannel: 'parent', parentThreadId: 'thread',
    };
    const source = { getPendingCompletions: vi.fn().mockResolvedValue([job]) };
    const firstInbox = new AgentCompletionInboxService(new CompletionIdleDispatcher(), new CompletionFormatter(8_000));
    const firstRecovery = new AgentCompletionRecoveryService(source, firstInbox);
    await firstRecovery.recover();
    const [injected] = firstInbox.take('parent', 'thread');
    const acknowledgements = new CompletionAcknowledgementService({
      markTaskCompletionDelivered: async() => { task.completionDeliveredAt = 100; },
      releaseTaskCompletion: async() => { task.completionDeliveredAt = undefined; },
    }, { markDelivered: async() => {} } as any, firstInbox);
    expect(injected.notice).toContain('[re-delivery:');
    firstInbox.requeue('parent', 'thread', injected);
    const firstDeliveries: string[] = [];
    const state = { messages: [] as any[] };
    let consumed: Promise<void> | undefined;
    const handoff = new DelegatedCompletionHandoff(firstInbox, { hasLiveWaiter: () => true, wake: () => true }, {
      firstDelivered: async entry => { firstDeliveries.push(entry.jobId) },
      acknowledge: entry => acknowledgements.acknowledge(entry),
    }, (target, message, options) => {
      target.messages.push(message);
      consumed = Promise.resolve(options?.onConsumed?.());
    }, () => 'wake');
    await handoff.deliver('parent', 'thread', state);
    await consumed;
    expect(firstDeliveries).toEqual(['job-persisted']);
    expect(task.completionDeliveredAt).toBe(100);
    expect(state.messages[0].content).toContain('[re-delivery:');
    await acknowledgements.release(injected);
    expect(task.completionDeliveredAt).toBeUndefined();
    await acknowledgements.acknowledge(injected);

    const restartedInbox = new AgentCompletionInboxService(new CompletionIdleDispatcher(), new CompletionFormatter(8_000));
    await new AgentCompletionRecoveryService(source, restartedInbox).recover();
    expect(restartedInbox.pendingCount()).toBe(0);
  });

  it('replays an unconsumed completion once after restart and includes the re-delivery state', async() => {
    // risk: a turn that never consumed its completion must not strand its result.
    const completion = result('unconsumed');
    const job: any = {
      jobId: 'job-unconsumed', status: 'parked', createdAt: 1, finishedAt: 10, taskCount: 1,
      tasks: [{ completion, returnedAt: 10, completionFirstDeliveredAt: 50 }], results: [completion],
      parentChannel: 'parent', parentThreadId: 'thread',
    };
    const source = { getPendingCompletions: vi.fn().mockResolvedValue([job]) };
    const timer = { every: vi.fn(() => 1 as any), clear: vi.fn() };
    const inbox = new AgentCompletionInboxService(new CompletionIdleDispatcher(), new CompletionFormatter(8_000));
    const recovery = new AgentCompletionRecoveryService(source, inbox, undefined, () => 200_000, timer as any);
    recovery.start(120_000, 120_000);
    await recovery.recover();
    await recovery.recover();
    const entries = inbox.take('parent', 'thread');
    expect(entries).toHaveLength(1);
    expect(inbox.format(entries)).toContain('[re-delivery: first delivered at');
    expect(inbox.format(entries)).toContain('[job state: parked]');
    recovery.dispose();
  });

  // Story: Recovery never steals a completion claim from a live or different parent route
  // Asked: 2026-12-14 · Source: MESSAGE-WAKE-BRIEF.md W5
  // Catches: an expiry sweep racing an active parent turn or reclaiming another channel/thread's claim
  it('keeps an aged claim with its active parent owner and exact route', async() => {
    let now = 1;
    const completion = result('owned completion');
    const job: any = {
      jobId: 'job-owned-claim', status: 'completed', createdAt: 1, finishedAt: 10, taskCount: 1,
      tasks: [{ completion, returnedAt: 10 }], results: [completion],
      parentChannel: 'parent', parentThreadId: 'thread',
    };
    const source = { getPendingCompletions: vi.fn().mockResolvedValue([job]) };
    const inbox = new AgentCompletionInboxService(
      new CompletionIdleDispatcher(), new CompletionFormatter(8_000), undefined, () => now,
    );
    const recovery = new AgentCompletionRecoveryService(source, inbox, undefined, () => now);
    const ownerGuard = vi.fn((channel: string, threadId: string) => channel === 'parent' && threadId === 'thread');
    recovery.registerRecoveryOwnershipGuard(ownerGuard);

    await recovery.recover();
    const [ownedClaim] = inbox.take('parent', 'thread');
    now += AgentCompletionInboxService.CLAIM_RECOVERY_MINIMUM_AGE_MS + 1;
    await recovery.recover();

    expect(ownerGuard).toHaveBeenCalledWith('parent', 'thread');
    expect(inbox.take('parent', 'thread')).toEqual([]);
    expect(inbox.take('other-parent', 'other-thread')).toEqual([]);
    inbox.requeueQuietly('parent', 'thread', ownedClaim);
    expect(inbox.take('parent', 'thread')).toEqual([ownedClaim]);
  });

  // Story: Recovery never steals a completion claim from a live or different parent route
  // Asked: 2026-12-14 · Source: MESSAGE-WAKE-BRIEF.md W5
  // Catches: a recovery caller moving an expired claim into a channel/thread that never owned it
  it('refuses to replay an expired claim through the wrong parent route', () => {
    let now = 1;
    const inbox = new AgentCompletionInboxService(
      new CompletionIdleDispatcher(), new CompletionFormatter(8_000), undefined, () => now,
    );
    const completion = { jobId: 'job-route-bound', taskIndex: 0, results: [result('route bound')] };
    inbox.enqueueQuietly('parent', 'thread', completion);
    const [ownedClaim] = inbox.take('parent', 'thread');
    now += AgentCompletionInboxService.CLAIM_RECOVERY_MINIMUM_AGE_MS + 1;

    expect(inbox.replayExpiredClaim('other-parent', 'other-thread', completion, () => false)).toBe(false);
    expect(inbox.take('other-parent', 'other-thread')).toEqual([]);
    inbox.requeueQuietly('parent', 'thread', ownedClaim);
    expect(inbox.take('parent', 'thread')).toEqual([ownedClaim]);
  });

  // Story: A late handler cannot release or acknowledge a newer completion claim
  // Asked: 2026-12-14 · Source: MESSAGE-WAKE-BRIEF.md W5
  // Catches: stale object references erasing a requeued result that a newer parent turn now owns
  it('rejects release and acknowledgement from a stale claim reference after a quiet requeue and second take', () => {
    const inbox = new AgentCompletionInboxService(new CompletionIdleDispatcher(), new CompletionFormatter(8_000));
    const completion = { jobId: 'job-stale-reference', taskIndex: 0, results: [result('new owner')] };
    inbox.enqueueQuietly('parent', 'thread', completion);
    const [firstClaim] = inbox.take('parent', 'thread');
    inbox.requeueQuietly('parent', 'thread', firstClaim);
    const [secondClaim] = inbox.take('parent', 'thread');

    expect(secondClaim).not.toBe(firstClaim);
    inbox.releaseClaim(firstClaim);
    inbox.acknowledge(firstClaim);
    inbox.requeueQuietly('parent', 'thread', secondClaim);

    expect(inbox.take('parent', 'thread')).toEqual([secondClaim]);
  });

  it('does not arm the background sweep timer on provider construction until a dispatcher or recovery starts it', () => {
    // risk: non-Desktop processes (such as sulla-tools) import AgentCompletionInbox transitively via DecisionService;
    // starting a 2-minute sweep on import pulls Desktop's jobRegistry graph into containers that have no dispatcher.
    const provider = new AgentCompletionServiceProvider();
    try {
      expect(provider.recovery.isRunning()).toBe(false);
      provider.registerIdleDispatcher(() => undefined);
      expect(provider.recovery.isRunning()).toBe(true);
    } finally {
      provider.dispose();
    }
    expect(provider.recovery.isRunning()).toBe(false);
  });
});
