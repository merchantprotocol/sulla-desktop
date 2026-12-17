// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import { describe, expect, it, vi } from 'vitest';

import { AgentJobLifecycleService } from '../../../services/AgentJobLifecycleService';
import { AgentTaskParkingService } from '../../../services/AgentTaskParkingService';
import { AgentWaitRequest } from '../../../services/AgentWaitRequest';
import { AgentWaitServiceProvider } from '../../../services/AgentWaitServices';
import { LiveDescendantWaitCounter } from '../../../services/LiveDescendantWaitCounter';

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

describe('LiveDescendantWaitCounter (Story B)', () => {
  // Story: Persisted waitingOnChildren reflects 0, 1, or N live descendants across direct children, parked/blocked children, and grandchildren while excluding terminal or pending-terminal jobs
  // Asked: 2026-12-15 · Source: Projects/sulla-desktop/BUG-manager-double-resume.md (live acceptance failures on afec44f564)
  // Catches: waitingOnChildren returning 0 when live children/grandchildren exist, or counting completed/pending-terminal jobs
  it('counts 0, 1, and N live descendants (running/queued/parked/blocked children and grandchildren) and excludes completed or pending-terminal jobs', async() => {
    const managerThread = 'manager-thread';
    const emptyCounter = new LiveDescendantWaitCounter(() => Promise.resolve([]));
    expect(await emptyCounter.countForThread('')).toBe(0);
    expect(await emptyCounter.countForThread(managerThread)).toBe(0);

    const oneChildJobs = [
      makeJob('child-1', managerThread, [makeTask({
        threadId: 'child-1-thread',
        status:   'running',
      })], 1),
    ];
    expect(await new LiveDescendantWaitCounter(() => Promise.resolve(oneChildJobs)).countForThread(managerThread)).toBe(1);

    const fleet: AgentJob[] = [
      // Direct child job with 1 running, 1 parked, 1 completed (excluded), 1 returned-but-not-settled (excluded)
      makeJob('child-a', managerThread, [
        makeTask({
          threadId: 'child-a-0',
          status:   'running',
        }),
        makeTask({
          threadId: 'child-a-1',
          status:   'parked',
        }),
        makeTask({
          threadId: 'child-a-2',
          status:   'completed',
        }),
        makeTask({
          threadId:   'child-a-3',
          status:     'running',
          returnedAt: 500,
        }),
      ], 10),
      // Direct child job with blocked + queued tasks
      makeJob('child-b', managerThread, [
        makeTask({
          threadId: 'child-b-0',
          status:   'blocked',
        }),
        makeTask({
          threadId: 'child-b-1',
          status:   'queued',
        }),
      ], 20),
      // Grandchild launched by parked child-a-1 (must be counted)
      makeJob('grandchild-1', 'child-a-1', [
        makeTask({
          threadId: 'grandchild-1-0',
          status:   'running',
        }),
      ], 30),
      // Pending-terminal child job (must be excluded even while still in liveJobs)
      makeJob('child-finishing', managerThread, [
        makeTask({
          threadId: 'child-finishing-0',
          status:   'running',
        }),
      ], 40),
      // Unrelated job under another parent (must be excluded)
      makeJob('unrelated-job', 'other-manager', [
        makeTask({
          threadId: 'unrelated-0',
          status:   'running',
        }),
      ], 50),
    ];

    const counter = new LiveDescendantWaitCounter(
      () => Promise.resolve(fleet),
      jobId => jobId === 'child-finishing',
    );
    // Live descendants: child-a-0 (running), child-a-1 (parked), child-b-0 (blocked), child-b-1 (queued), grandchild-1-0 (running) = 5
    expect(await counter.countForThread(managerThread)).toBe(5);
  });
});

describe('AgentTaskParkingService & AgentWaitServiceProvider (Stories A & B)', () => {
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
      schedule: vi.fn(() => Promise.resolve(scheduledRow)),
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
    expect(AgentTaskParkingService.parkedJob({ tasks: [{ status: 'running' }] }, waitSpec, 3)?.waitingOnChildren).toBe(3);
    expect(AgentTaskParkingService.parkedJob({ tasks: [{ status: 'running' }] }, waitSpec, 0)?.waitingOnChildren).toBe(0);
    expect(AgentTaskParkingService.parkedJob({ tasks: [{ status: 'running' }] }, waitSpec, -4)?.waitingOnChildren).toBe(0);
    expect(AgentTaskParkingService.parkedJob({ tasks: [{ status: 'running' }] }, waitSpec, Number.NaN)?.waitingOnChildren).toBe(0);
    expect(AgentTaskParkingService.parkedJob({ tasks: [{ status: 'running' }] }, waitSpec, 2.8)?.waitingOnChildren).toBe(2);
  });

  // Story: Parking a manager via agents/wait persists the live descendant count (0, 1, or N) instead of hardcoding 0
  // Asked: 2026-12-15 · Source: Projects/sulla-desktop/BUG-manager-double-resume.md (live acceptance failures on afec44f564)
  // Catches: AgentWaitServiceProvider persisting waitingOnChildren=0 while live children/grandchildren are still active
  it.each([0, 1, 4])('persists waitingOnChildren=%i when AgentWaitServiceProvider parks a task on a scheduled wait', async(expectedCount) => {
    const managerThread = `mgr-thread-${ expectedCount }`;
    let storedJob = makeJob('mgr-job', 'root-thread', [makeTask({
      threadId: managerThread,
      status:   'running',
    })]);
    const fleet: AgentJob[] = expectedCount === 0
      ? []
      : expectedCount === 1
        ? [makeJob('child-only', managerThread, [makeTask({
          threadId: 'child-only-0',
          status:   'running',
        })], 2)]
        : [
          makeJob('child-live', managerThread, [
            makeTask({
              threadId: 'child-live-0',
              status:   'running',
            }),
            makeTask({
              threadId: 'child-live-1',
              status:   'parked',
            }),
          ], 2),
          makeJob('child-blocked', managerThread, [
            makeTask({
              threadId: 'child-blocked-0',
              status:   'blocked',
            }),
          ], 3),
          makeJob('grandchild-live', 'child-live-1', [
            makeTask({
              threadId: 'grandchild-live-0',
              status:   'running',
            }),
          ], 4),
          makeJob('child-pending-terminal', managerThread, [
            makeTask({
              threadId: 'child-pending-terminal-0',
              status:   'running',
            }),
          ], 5),
        ];

    const provider = new AgentWaitServiceProvider({
      waitingCounter: new LiveDescendantWaitCounter(
        () => Promise.resolve(fleet),
        jobId => jobId === 'child-pending-terminal',
      ),
      getJob:    jobId => Promise.resolve(jobId === storedJob.jobId ? storedJob : undefined),
      mutateJob: (jobId, updater) => {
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

    expect(scheduled.wakeAt).toEqual(dbWakeAt);
    expect(storedJob.waitingOnChildren).toBe(expectedCount);
    expect(storedJob.tasks[0]).toMatchObject({
      status:     'parked',
      waitReason: 'monitoring workers',
      wakeAt:     dbWakeAt.getTime(),
    });
  });
});

describe('AgentJobLifecycleService re-park waitingOnChildren (Story B)', () => {
  // Story: Re-parking a woken manager via endWakeTurn or endDormantWakeTurn persists its live descendant count instead of 0
  // Asked: 2026-12-15 · Source: Projects/sulla-desktop/BUG-manager-double-resume.md (live acceptance failures on afec44f564)
  // Catches: endWakeTurn or endDormantWakeTurn calling parkTask(jobId, taskIndex, 0) while descendants are still active
  it.each([0, 1, 3])('persists resolved waitingOnChildren=%i on endWakeTurn and endDormantWakeTurn', async(liveDescendants) => {
    const parkTask = vi.fn(() => Promise.resolve(true));
    const resolveWaitingChildren = vi.fn(() => Promise.resolve(liveDescendants));
    const service = new AgentJobLifecycleService(
      { openChildrenForThread: () => Promise.resolve(liveDescendants) },
      parkTask,
      vi.fn(() => Promise.resolve(true)),
      () => Promise.resolve(false),
      { wait: () => Promise.resolve() },
      resolveWaitingChildren,
    );

    await service.endWakeTurn('job-wake', 0);
    expect(resolveWaitingChildren).toHaveBeenCalledWith('job-wake', 0);
    expect(parkTask).toHaveBeenNthCalledWith(1, 'job-wake', 0, liveDescendants);

    await service.endDormantWakeTurn('job-dormant', 1);
    expect(resolveWaitingChildren).toHaveBeenCalledWith('job-dormant', 1);
    expect(parkTask).toHaveBeenNthCalledWith(2, 'job-dormant', 1, liveDescendants);
  });

  // Story: Settled dormant wake turns do not re-park or query descendant counts, while failed settlement falls back to re-parking with the live descendant count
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
