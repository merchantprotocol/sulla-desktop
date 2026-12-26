// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import { describe, expect, it, vi } from 'vitest';

import { AgentJobLifecycleService } from '../../../services/AgentJobLifecycleService';
import { AgentTaskParkingService, type ParkableJob, type ParkedTaskWait } from '../../../services/AgentTaskParkingService';
import { AgentWaitRequest } from '../../../services/AgentWaitRequest';
import { AgentWaitServiceProvider } from '../../../services/AgentWaitServices';
import { WaitingChildrenResolver } from '../../../services/WaitingChildrenResolver';

import type { AgentTaskWait } from '../../../app/Repositories/AgentTaskWaitRepository';
import type { AgentJob, AgentJobTask } from '../../../tools/agents/jobRegistry';

vi.mock('../../../database/PostgresClient', () => ({ postgresClient: {} }));
vi.mock('../../../app/Providers/AgentJobServiceProvider', () => ({ agentJobProvider: {} }));
vi.mock('../../../tools/agents/jobDelivery', () => ({
  deliverJobCompletion: vi.fn(),
  returnedJobResult:    vi.fn(),
}));
vi.mock('../../../tools/agents/jobRegistry', () => ({
  completeJob:              vi.fn(),
  getJob:                   vi.fn(),
  parkJobTask:              vi.fn(),
  recordTaskCompletionOnce: vi.fn(),
  resumeParkedJob:          vi.fn(),
}));
vi.mock('../../../services/AgentExecutionReadiness', () => ({ waitForAutomaticAgentExecution: () => Promise.resolve() }));

function makeTask(overrides: Partial<AgentJobTask> = {}): AgentJobTask {
  return {
    agentId:  'worker',
    prompt:   'work',
    label:    'Worker',
    threadId: 'worker-thread',
    status:   'running',
    ...overrides,
  } as AgentJobTask;
}

function makeJob(jobId: string, parentThreadId: string, tasks: AgentJobTask[], createdAt = 1): AgentJob {
  return {
    jobId,
    status:        'running',
    createdAt,
    finishedAt:    null,
    taskCount:     tasks.length,
    results:       [],
    tasks,
    parentChannel: 'coding-manager',
    parentThreadId,
  } as AgentJob;
}

describe('WaitingChildrenResolver (Story B · R-1 & R-3)', () => {
  // Story: Persisted waitingOnChildren reflects 0, 1, or N open children for the task's threadId and normalizes invalid or missing values to 0
  // Asked: 2026-12-15 · Source: Projects/sulla-desktop/BUG-manager-double-resume.md (live acceptance failures on afec44f564; PR #4129 R-3)
  // Catches: waitingOnChildren returning 0 when open children exist, failing on missing job/threadId, or persisting negative/non-finite counts
  it('resolves 0, 1, and N open children for a task thread and returns 0 for missing jobs, missing threadIds, or invalid counts', async() => {
    const job = makeJob('mgr-job', 'root-thread', [
      makeTask({ threadId: 'mgr-thread-0' }),
      makeTask({ threadId: '' }),
    ]);
    const openChildrenForThread = vi.fn<(_threadId: string) => Promise<number>>();
    const warn = vi.fn();
    const resolver = new WaitingChildrenResolver(
      jobId => Promise.resolve(jobId === 'mgr-job' ? job : undefined),
      { openChildrenForThread },
      warn,
    );

    // 0, 1, and N open children
    for (const expected of [0, 1, 5]) {
      openChildrenForThread.mockResolvedValueOnce(expected);
      expect(await resolver.countForTask('mgr-job', 0)).toBe(expected);
      expect(openChildrenForThread).toHaveBeenLastCalledWith('mgr-thread-0');
    }

    // Fractional, negative, NaN, and Infinity normalization
    openChildrenForThread.mockResolvedValueOnce(3.9);
    expect(await resolver.countForTask('mgr-job', 0)).toBe(3);
    openChildrenForThread.mockResolvedValueOnce(-2);
    expect(await resolver.countForTask('mgr-job', 0)).toBe(0);
    openChildrenForThread.mockResolvedValueOnce(Number.NaN);
    expect(await resolver.countForTask('mgr-job', 0)).toBe(0);
    openChildrenForThread.mockResolvedValueOnce(Number.POSITIVE_INFINITY);
    expect(await resolver.countForTask('mgr-job', 0)).toBe(0);

    // Missing job, out-of-range taskIndex, and empty threadId short-circuit to 0 without querying openChildrenForThread
    openChildrenForThread.mockClear();
    expect(await resolver.countForTask('missing-job', 0)).toBe(0);
    expect(await resolver.countForTask('mgr-job', 99)).toBe(0);
    expect(await resolver.countForTask('mgr-job', 1)).toBe(0);
    expect(openChildrenForThread).not.toHaveBeenCalled();
    expect(warn).not.toHaveBeenCalled();
  });

  // Story: Transient lookup failures while counting waiting children fail soft to 0 with a warning instead of aborting park/re-park
  // Asked: 2026-12-15 · Source: Projects/sulla-desktop/BUG-manager-double-resume.md (PR #4129 R-1 fail-soft)
  // Catches: loadJob or openChildrenForThread exceptions aborting agents/wait or wake-turn re-park
  it('warns and falls back to 0 when loadJob or openChildrenForThread throws', async() => {
    const loadErr = new Error('job registry unavailable');
    const warnLoad = vi.fn();
    const loadFailingResolver = new WaitingChildrenResolver(
      () => Promise.reject(loadErr),
      { openChildrenForThread: vi.fn() },
      warnLoad,
    );
    expect(await loadFailingResolver.countForTask('mgr-job', 0)).toBe(0);
    expect(warnLoad).toHaveBeenCalledTimes(1);
    expect(warnLoad).toHaveBeenCalledWith(expect.stringContaining('mgr-job#0'), loadErr);

    const countErr = new Error('postgres timeout');
    const warnCount = vi.fn();
    const countFailingResolver = new WaitingChildrenResolver(
      () => Promise.resolve(makeJob('mgr-job', 'root-thread', [makeTask({ threadId: 'mgr-thread' })])),
      { openChildrenForThread: () => Promise.reject(countErr) },
      warnCount,
    );
    expect(await countFailingResolver.countForTask('mgr-job', 0)).toBe(0);
    expect(warnCount).toHaveBeenCalledTimes(1);
    expect(warnCount).toHaveBeenCalledWith(expect.stringContaining('mgr-job#0'), countErr);
  });
});

describe('AgentTaskParkingService & AgentWaitServiceProvider (Stories A & B · R-1 & R-3)', () => {
  // Story: Scheduled waits persist authoritative waitingOnChildren counts and DB-anchored wakeAt deadlines
  // Asked: 2026-12-15 · Source: Projects/sulla-desktop/BUG-manager-double-resume.md (live acceptance failures on afec44f564)
  // Catches: parkedJob hardcoding waitingOnChildren to 0, park() dropping delayMs or host-skewing wakeAt, or restore() passing delayMs
  it('passes delayMs and DB-returned scheduledWait from park(), omits delayMs in restore(), and normalizes waitingOnChildren in parkedJob()', async() => {
    const dbWakeAt = new Date('2026-12-17T12:05:00.000Z');
    const scheduledRow: AgentTaskWait = {
      waitId:      'wait-db-1',
      jobId:       'job-park',
      taskIndex:   0,
      wakeAt:      dbWakeAt,
      reason:      'wait on CI',
      state:       'scheduled',
      dbNow:       new Date('2026-12-17T12:04:00.000Z'),
      remainingMs: 60_000,
    };
    const waits = {
      schedule: vi.fn<(_wait: AgentTaskWait, _options?: { delayMs?: number }) => Promise<AgentTaskWait>>(() => Promise.resolve(scheduledRow)),
      cancel:   vi.fn(() => Promise.resolve(true)),
    };
    const parkTask = vi.fn(() => Promise.resolve(true));
    const scheduler = { schedule: vi.fn() };
    const service = new AgentTaskParkingService(waits as any, parkTask, scheduler as any);

    const request = AgentWaitRequest.create(60, 'wait on CI', new Date('2026-12-17T12:04:05.000Z'));
    const returned = await service.park('job-park', 0, request);

    expect(waits.schedule).toHaveBeenCalledWith(
      expect.objectContaining({
        jobId:     'job-park',
        taskIndex: 0,
        reason:    'wait on CI',
        state:     'scheduled',
      }),
      { delayMs: 60_000 },
    );
    expect(parkTask).toHaveBeenCalledWith(scheduledRow);
    expect(scheduler.schedule).toHaveBeenCalledWith(scheduledRow);
    expect(returned).toBe(scheduledRow);

    waits.schedule.mockClear();
    await service.restore(scheduledRow);
    expect(waits.schedule).toHaveBeenCalledWith({
      ...scheduledRow,
      state: 'scheduled',
    });
    expect(waits.schedule.mock.calls[0]).toHaveLength(1);

    const waitSpec = {
      taskIndex: 0,
      reason:    'wait on CI',
      wakeAt:    dbWakeAt,
    };
    const parkable: ParkableJob = { tasks: [{ status: 'running' }] };
    expect(AgentTaskParkingService.parkedJob(parkable, waitSpec, 3)?.waitingOnChildren).toBe(3);
    expect(AgentTaskParkingService.parkedJob(parkable, waitSpec, 0)?.waitingOnChildren).toBe(0);
    expect(AgentTaskParkingService.parkedJob(parkable, waitSpec, -4)?.waitingOnChildren).toBe(0);
    expect(AgentTaskParkingService.parkedJob(parkable, waitSpec, Number.NaN)?.waitingOnChildren).toBe(0);
    expect(AgentTaskParkingService.parkedJob(parkable, waitSpec, 2.8)?.waitingOnChildren).toBe(2);
  });

  it('refuses to re-park a returned task, cancels the wait, and attempts returned-task settlement', async() => {
    // risk: lifecycle — an already-returned worker is parked again after a manager steer and never reaches completion.
    const scheduledRow: AgentTaskWait = {
      waitId: 'wait-after-return', jobId: 'job-returned', taskIndex: 0,
      wakeAt: new Date('2026-12-17T12:05:00.000Z'), reason: 'late wait', state: 'scheduled',
      dbNow: new Date('2026-12-17T12:04:00.000Z'), remainingMs: 60_000,
    };
    const waits = {
      schedule: vi.fn(() => Promise.resolve(scheduledRow)),
      cancel: vi.fn(() => Promise.resolve(true)),
    };
    const current: ParkableJob = { tasks: [{ status: 'parked', returnedAt: 2_000 }] };
    const parkTask = vi.fn(async(wait: ParkedTaskWait) => Boolean(AgentTaskParkingService.parkedJob(current, wait)));
    const scheduler = { schedule: vi.fn() };
    const settleReturnedTask = vi.fn(async() => true);
    const service = new AgentTaskParkingService(waits as any, parkTask, scheduler as any, settleReturnedTask);

    await expect(service.park('job-returned', 0, AgentWaitRequest.create(60, 'late wait')))
      .rejects.toThrow('The delegated task is no longer running and cannot be parked.');

    expect(parkTask).toHaveBeenCalledOnce();
    expect(waits.cancel).toHaveBeenCalledWith('job-returned', 0, 'wait-after-return');
    expect(settleReturnedTask).toHaveBeenCalledWith('job-returned', 0);
    expect(scheduler.schedule).not.toHaveBeenCalled();
  });

  // Story: If parkTask throws after scheduling a wait row, AgentTaskParkingService cancels the scheduled row best-effort before rethrowing
  // Asked: 2026-12-15 · Source: Projects/sulla-desktop/BUG-manager-double-resume.md (PR #4129 R-1 cancel-on-throw)
  // Catches: orphaned scheduled wait rows left in Postgres when parkTask throws
  it('cancels the scheduled wait best-effort and does not arm the scheduler when parkTask throws', async() => {
    const scheduledRow: AgentTaskWait = {
      waitId:      'wait-orphan-guard',
      jobId:       'job-throw',
      taskIndex:   1,
      wakeAt:      new Date('2026-12-17T12:10:00.000Z'),
      reason:      'wait on build',
      state:       'scheduled',
      dbNow:       new Date('2026-12-17T12:09:00.000Z'),
      remainingMs: 60_000,
    };
    const waits = {
      schedule: vi.fn<(_wait: AgentTaskWait, _options?: { delayMs?: number }) => Promise<AgentTaskWait>>(() => Promise.resolve(scheduledRow)),
      cancel:   vi.fn(() => Promise.resolve(true)),
    };
    const parkError = new Error('mutateJob write conflict');
    const scheduler = { schedule: vi.fn() };
    const service = new AgentTaskParkingService(waits as any, () => Promise.reject(parkError), scheduler as any);

    await expect(service.park('job-throw', 1, AgentWaitRequest.create(60, 'wait on build'))).rejects.toThrow(parkError);
    expect(waits.cancel).toHaveBeenCalledTimes(1);
    expect(waits.cancel).toHaveBeenCalledWith('job-throw', 1, 'wait-orphan-guard');
    expect(scheduler.schedule).not.toHaveBeenCalled();

    // Even if cancel() itself rejects, the original parkTask error must still be rethrown.
    waits.cancel.mockRejectedValueOnce(new Error('cancel failed'));
    await expect(service.park('job-throw', 1, AgentWaitRequest.create(60, 'wait on build'))).rejects.toThrow(parkError);
    expect(waits.cancel).toHaveBeenCalledTimes(2);
    expect(scheduler.schedule).not.toHaveBeenCalled();
  });

  // Story: Parking a manager via agents/wait persists the open child count (0, 1, or N) instead of hardcoding 0
  // Asked: 2026-12-15 · Source: Projects/sulla-desktop/BUG-manager-double-resume.md (live acceptance failures on afec44f564; PR #4129 R-3)
  // Catches: AgentWaitServiceProvider persisting waitingOnChildren=0 while open children are still active
  it.each([0, 1, 4])('persists waitingOnChildren=%i when AgentWaitServiceProvider parks a task on a scheduled wait', async(expectedCount) => {
    const managerThread = `mgr-thread-${ expectedCount }`;
    let storedJob = makeJob('mgr-job', 'root-thread', [makeTask({
      threadId: managerThread,
      status:   'running',
    })]);
    const openChildrenForThread = vi.fn((threadId: string) =>
      Promise.resolve(threadId === managerThread ? expectedCount : 0));

    const provider = new AgentWaitServiceProvider({
      waitingChildren: { openChildrenForThread },
      getJob:          jobId => Promise.resolve(jobId === storedJob.jobId ? storedJob : undefined),
      mutateJob:       (jobId, updater) => {
        if (jobId !== storedJob.jobId) return Promise.resolve(undefined);
        const next = updater(storedJob);
        if (!next) return Promise.resolve(undefined);
        storedJob = next;
        return Promise.resolve(storedJob);
      },
    });
    const dbWakeAt = new Date('2026-12-17T13:00:00.000Z');
    vi.spyOn(provider.repository, 'schedule').mockResolvedValue({
      waitId:      'wait-live-count',
      jobId:       storedJob.jobId,
      taskIndex:   0,
      wakeAt:      dbWakeAt,
      reason:      'monitoring workers',
      state:       'scheduled',
      dbNow:       new Date('2026-12-17T12:59:00.000Z'),
      remainingMs: 60_000,
    });
    vi.spyOn(provider.scheduler, 'schedule').mockImplementation(() => undefined);

    const scheduled = await provider.parking.park(
      storedJob.jobId,
      0,
      AgentWaitRequest.create(60, 'monitoring workers'),
    );

    expect(openChildrenForThread).toHaveBeenCalledWith(managerThread);
    expect(scheduled.wakeAt).toEqual(dbWakeAt);
    expect(storedJob.waitingOnChildren).toBe(expectedCount);
    expect(storedJob.tasks[0]).toMatchObject({
      status:     'parked',
      waitReason: 'monitoring workers',
      wakeAt:     dbWakeAt.getTime(),
    });
  });

  // Story: When waitingChildren lookup fails during agents/wait park, AgentWaitServiceProvider warns and parks with waitingOnChildren=0 instead of failing the wait
  // Asked: 2026-12-15 · Source: Projects/sulla-desktop/BUG-manager-double-resume.md (PR #4129 R-1 fail-soft)
  // Catches: a transient openChildrenForThread or getJob failure aborting agents/wait parking
  it('fails soft to waitingOnChildren=0 with a warning when openChildrenForThread throws during park()', async() => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    let storedJob = makeJob('mgr-job-failsoft', 'root-thread', [makeTask({
      threadId: 'mgr-thread-failsoft',
      status:   'running',
    })]);
    const provider = new AgentWaitServiceProvider({
      waitingChildren: { openChildrenForThread: () => Promise.reject(new Error('db read glitch')) },
      getJob:          jobId => Promise.resolve(jobId === storedJob.jobId ? storedJob : undefined),
      mutateJob:       (jobId, updater) => {
        if (jobId !== storedJob.jobId) return Promise.resolve(undefined);
        const next = updater(storedJob);
        if (!next) return Promise.resolve(undefined);
        storedJob = next;
        return Promise.resolve(storedJob);
      },
    });
    const dbWakeAt = new Date('2026-12-17T13:10:00.000Z');
    vi.spyOn(provider.repository, 'schedule').mockResolvedValue({
      waitId:      'wait-failsoft',
      jobId:       storedJob.jobId,
      taskIndex:   0,
      wakeAt:      dbWakeAt,
      reason:      'monitoring workers',
      state:       'scheduled',
      dbNow:       new Date('2026-12-17T13:09:00.000Z'),
      remainingMs: 60_000,
    });
    vi.spyOn(provider.scheduler, 'schedule').mockImplementation(() => undefined);

    await provider.parking.park(storedJob.jobId, 0, AgentWaitRequest.create(60, 'monitoring workers'));

    expect(warn).toHaveBeenCalledWith(expect.stringContaining('mgr-job-failsoft#0'), expect.any(Error));
    expect(storedJob.waitingOnChildren).toBe(0);
    expect(storedJob.tasks[0]?.status).toBe('parked');
    warn.mockRestore();
  });
});

describe('AgentJobLifecycleService re-park waitingOnChildren (Story B · R-1 & R-3)', () => {
  // Story: Re-parking a woken manager via endWakeTurn or endDormantWakeTurn persists its open child count instead of 0
  // Asked: 2026-12-15 · Source: Projects/sulla-desktop/BUG-manager-double-resume.md (live acceptance failures on afec44f564)
  // Catches: endWakeTurn or endDormantWakeTurn calling parkTask(jobId, taskIndex, 0) while open children are still active
  it.each([0, 1, 3])('persists resolved waitingOnChildren=%i on endWakeTurn and endDormantWakeTurn', async(openChildren) => {
    const parkTask = vi.fn(() => Promise.resolve(true));
    const resolveWaitingChildren = vi.fn(() => Promise.resolve(openChildren));
    const service = new AgentJobLifecycleService(
      { openChildrenForThread: () => Promise.resolve(openChildren) },
      parkTask,
      vi.fn(() => Promise.resolve(true)),
      () => Promise.resolve(false),
      { wait: () => Promise.resolve() },
      resolveWaitingChildren,
    );

    await service.endWakeTurn('job-wake', 0);
    expect(resolveWaitingChildren).toHaveBeenCalledWith('job-wake', 0);
    expect(parkTask).toHaveBeenNthCalledWith(1, 'job-wake', 0, openChildren);

    await service.endDormantWakeTurn('job-dormant', 1);
    expect(resolveWaitingChildren).toHaveBeenCalledWith('job-dormant', 1);
    expect(parkTask).toHaveBeenNthCalledWith(2, 'job-dormant', 1, openChildren);
  });

  // Story: If resolveWaitingChildren throws or returns an invalid number on endWakeTurn or endDormantWakeTurn, lifecycle re-park warns and falls back to 0 instead of aborting
  // Asked: 2026-12-15 · Source: Projects/sulla-desktop/BUG-manager-double-resume.md (PR #4129 R-1 fail-soft)
  // Catches: resolver exceptions or invalid numbers preventing endWakeTurn / endDormantWakeTurn from re-parking the task
  it('warns and falls back to 0 when resolveWaitingChildren throws or returns non-finite/negative values on endWakeTurn and endDormantWakeTurn', async() => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const parkTask = vi.fn(() => Promise.resolve(true));
    const resolveWaitingChildren = vi.fn<(_jobId: string, _taskIndex: number) => Promise<number>>()
      .mockRejectedValueOnce(new Error('resolver exploded on wake'))
      .mockRejectedValueOnce(new Error('resolver exploded on dormant wake'))
      .mockResolvedValueOnce(Number.NaN)
      .mockResolvedValueOnce(-5);
    const service = new AgentJobLifecycleService(
      { openChildrenForThread: () => Promise.resolve(0) },
      parkTask,
      vi.fn(() => Promise.resolve(true)),
      () => Promise.resolve(false),
      { wait: () => Promise.resolve() },
      resolveWaitingChildren,
    );

    await service.endWakeTurn('job-err-wake', 0);
    expect(parkTask).toHaveBeenNthCalledWith(1, 'job-err-wake', 0, 0);
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('job-err-wake#0'), expect.any(Error));

    await service.endDormantWakeTurn('job-err-dormant', 2);
    expect(parkTask).toHaveBeenNthCalledWith(2, 'job-err-dormant', 2, 0);
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('job-err-dormant#2'), expect.any(Error));

    await service.endWakeTurn('job-nan', 0);
    expect(parkTask).toHaveBeenNthCalledWith(3, 'job-nan', 0, 0);

    await service.endDormantWakeTurn('job-neg', 1);
    expect(parkTask).toHaveBeenNthCalledWith(4, 'job-neg', 1, 0);
    warn.mockRestore();
  });

  // Story: Settled dormant wake turns do not re-park or query child counts, while failed settlement falls back to re-parking with the open child count
  // Asked: 2026-12-15 · Source: Projects/sulla-desktop/BUG-manager-double-resume.md (live acceptance failures on afec44f564)
  // Catches: settled turns unnecessarily re-parking, or failed settlement falling back to waitingOnChildren=0
  it('skips re-park when dormant settlement succeeds and preserves waitingOnChildren when settlement fails after retries', async() => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const parkTask = vi.fn(() => Promise.resolve(true));
    const resolveWaitingChildren = vi.fn(() => Promise.resolve(2));

    const settledService = new AgentJobLifecycleService(
      { openChildrenForThread: () => Promise.resolve(0) },
      parkTask,
      vi.fn(() => Promise.resolve(true)),
      () => Promise.resolve(true),
      { wait: () => Promise.resolve() },
      resolveWaitingChildren,
    );
    await settledService.endDormantWakeTurn('job-settled', 0);
    expect(resolveWaitingChildren).not.toHaveBeenCalled();
    expect(parkTask).not.toHaveBeenCalled();

    const failingSettlementService = new AgentJobLifecycleService(
      { openChildrenForThread: () => Promise.resolve(2) },
      parkTask,
      vi.fn(() => Promise.resolve(true)),
      () => Promise.reject(new Error('transient db outage')),
      { wait: () => Promise.resolve() },
      resolveWaitingChildren,
    );
    await failingSettlementService.endDormantWakeTurn('job-failed-settle', 0);
    expect(resolveWaitingChildren).toHaveBeenCalledWith('job-failed-settle', 0);
    expect(parkTask).toHaveBeenCalledWith('job-failed-settle', 0, 2);

    // Omitting resolveWaitingChildren defaults to 0.
    const defaultPark = vi.fn(() => Promise.resolve(true));
    const defaultService = new AgentJobLifecycleService(
      { openChildrenForThread: () => Promise.resolve(0) },
      defaultPark,
      vi.fn(() => Promise.resolve(true)),
    );
    await defaultService.endWakeTurn('job-default', 0);
    expect(defaultPark).toHaveBeenCalledWith('job-default', 0, 0);
    warn.mockRestore();
  });
});
