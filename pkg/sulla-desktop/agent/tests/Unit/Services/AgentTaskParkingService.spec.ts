// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import '../../Support/TestHomeEnv';
import { describe, expect, it, vi } from 'vitest';
import { AgentTaskParkingService, type StillParkedTaskGuard } from '../../../services/AgentTaskParkingService';
import { AgentWaitRequest } from '../../../services/AgentWaitRequest';

const request = AgentWaitRequest.create(60, 'recovery wake', new Date(1_800_000_000_000));

function harness(guard: Partial<StillParkedTaskGuard>) {
  const waits = {
    schedule: vi.fn(async(wait: any) => ({ ...wait, waitId: 'wait-1' })),
    cancel: vi.fn(async() => true),
  };
  const scheduler = { schedule: vi.fn() };
  const fullGuard: StillParkedTaskGuard = {
    isStillParked: async() => true,
    parkIfStillParked: async() => true,
    mirrorIfStillParked: async() => true,
    ...guard,
  };
  const service = new AgentTaskParkingService(waits as any, async() => true, scheduler as any, async() => false, fullGuard);
  return { service, waits, scheduler };
}

describe('restart recovery never re-parks a task that already resumed', () => {
  // Story: A manager that resumed while the restart audit was running keeps running instead of being flipped back to parked
  // Asked: 2026-12-28 · Source: Coding Manager brief, epic review fix (sub-PR #4726; bug 1 restart wake audit race)
  // Catches: the audit parking a task that resumed between its snapshot and the park, then waking it twice or never
  it('leaves nothing behind when the task is no longer parked at the precheck', async() => {
    const h = harness({ isStillParked: async() => false });
    expect(await h.service.parkIfStillParked('job-1', 0, request)).toBeNull();
    expect(h.waits.schedule).not.toHaveBeenCalled();
    expect(h.scheduler.schedule).not.toHaveBeenCalled();
  });

  // Catches: the task resuming between the precheck and the park: its wait row must be rolled back and no wake armed
  it('cancels the scheduled wait and arms no wake when the compare-and-set park is refused', async() => {
    const h = harness({ parkIfStillParked: async() => false });
    expect(await h.service.parkIfStillParked('job-1', 0, request)).toBeNull();
    expect(h.waits.cancel).toHaveBeenCalledWith('job-1', 0, 'wait-1');
    expect(h.scheduler.schedule).not.toHaveBeenCalled();
  });

  // Catches: a still-parked task not getting its recovery wake at all
  it('schedules the wake once when the task is still parked', async() => {
    const h = harness({});
    const wait = await h.service.parkIfStillParked('job-1', 0, request);
    expect(wait?.waitId).toBe('wait-1');
    expect(h.scheduler.schedule).toHaveBeenCalledTimes(1);
    expect(h.waits.cancel).not.toHaveBeenCalled();
  });

  // Catches: a guard error leaving an orphan wait row behind
  it('cancels the wait row and rethrows when the guarded park throws', async() => {
    const h = harness({ parkIfStillParked: async() => { throw new Error('db down') } });
    await expect(h.service.parkIfStillParked('job-1', 0, request)).rejects.toThrow('db down');
    expect(h.waits.cancel).toHaveBeenCalledWith('job-1', 0, 'wait-1');
    expect(h.scheduler.schedule).not.toHaveBeenCalled();
  });

  // Catches: the mirror being rewritten onto a task that resumed
  it('refuses the mirror restore without a guard, and passes the guard answer through otherwise', async() => {
    const unguarded = new AgentTaskParkingService({} as any, async() => true, {} as any);
    expect(await unguarded.restoreMirrorIfStillParked('job-1', 0, 5, 'why')).toBe(false);
    const refused = harness({ mirrorIfStillParked: async() => false });
    expect(await refused.service.restoreMirrorIfStillParked('job-1', 0, 5, 'why')).toBe(false);
    expect(await harness({}).service.restoreMirrorIfStillParked('job-1', 0, 5, 'why')).toBe(true);
  });

  // Catches: the stored job being rewritten to 'parked' (or its mirror changed) for a task that is running or already settled
  it('stillParkedJob and mirroredJob return nothing for a running or settled task, and update a parked one', () => {
    const wait = { taskIndex: 0, reason: 'r', wakeAt: new Date(1_800_000_000_000) };
    const jobWith = (task: Record<string, unknown>) => ({ tasks: [task] }) as any;
    for (const task of [{ status: 'running' }, { status: 'parked', returnedAt: 5 }, { status: 'parked', completion: { status: 'completed' } }]) {
      expect(AgentTaskParkingService.stillParkedJob(jobWith(task), wait)).toBeUndefined();
      expect(AgentTaskParkingService.mirroredJob(jobWith(task), 0, 1, 'r')).toBeUndefined();
    }
    const parked = jobWith({ status: 'parked' });
    expect(AgentTaskParkingService.stillParkedJob(parked, wait)?.tasks[0]).toMatchObject({ status: 'parked', waitReason: 'r', wakeAt: wait.wakeAt.getTime() });
    expect(AgentTaskParkingService.mirroredJob(parked, 0, 99, 'later')?.tasks[0]).toMatchObject({ wakeAt: 99, waitReason: 'later' });
  });
});

describe('restart recovery never overwrites a real agents/wait timer (PR #4729)', () => {
  function raceHarness(scheduleIfAbsent: (wait: any) => Promise<any>) {
    const waits = {
      schedule: vi.fn(async(wait: any) => ({ ...wait, waitId: 'overwrite' })),
      scheduleIfAbsent: vi.fn(scheduleIfAbsent),
      cancel: vi.fn(async() => true),
    };
    const scheduler = { schedule: vi.fn() };
    const park = vi.fn(async() => true);
    const guard: StillParkedTaskGuard = { isStillParked: async() => true, parkIfStillParked: park, mirrorIfStillParked: async() => true };
    return { service: new AgentTaskParkingService(waits as any, async() => true, scheduler as any, async() => false, guard), waits, scheduler, park };
  }

  // Story: A manager that scheduled its own agents/wait timer while the restart audit was running keeps that timer instead of being overwritten by a 60 s recovery wake
  // Asked: 2026-12-28 · Source: PO brief to the bug sweep (bug 1, wake-audit races), review finding M3
  // Catches: the audit replacing or cancelling a live user-scheduled wait row, so the manager wakes at the wrong time or twice
  it('does nothing when an active wait row already exists for the task', async() => {
    const h = raceHarness(async() => null);
    expect(await h.service.parkIfStillParked('job-1', 0, request)).toBeNull();
    expect(h.waits.scheduleIfAbsent).toHaveBeenCalledTimes(1);
    expect(h.waits.schedule).not.toHaveBeenCalled(); // never the overwriting upsert
    expect(h.waits.cancel).not.toHaveBeenCalled(); // never cancels the existing row
    expect(h.park).not.toHaveBeenCalled();
    expect(h.scheduler.schedule).not.toHaveBeenCalled();
  });

  // Catches: the guarded park still being used with the overwriting upsert when no active wait exists
  it('schedules through the insert-if-absent path when nothing else owns the wake', async() => {
    const h = raceHarness(async(wait: any) => ({ ...wait, waitId: 'wait-new' }));
    expect((await h.service.parkIfStillParked('job-1', 0, request))?.waitId).toBe('wait-new');
    expect(h.waits.schedule).not.toHaveBeenCalled();
    expect(h.scheduler.schedule).toHaveBeenCalledTimes(1);
  });

  // Catches: a task that already re-parked on a real timer (wakeAt mirror set) being treated as an unscheduled orphan and flipped to a recovery wake
  it('stillParkedJob refuses a parked task that already carries a wakeAt mirror, but the mirror can still be repaired', () => {
    const wait = { taskIndex: 0, reason: 'recovery', wakeAt: new Date(1_800_000_000_000) };
    const withTimer = { tasks: [{ status: 'parked', wakeAt: 123, waitReason: 'real timer' }] } as any;
    expect(AgentTaskParkingService.stillParkedJob(withTimer, wait)).toBeUndefined();
    const unscheduled = { tasks: [{ status: 'parked' }] } as any;
    expect(AgentTaskParkingService.stillParkedJob(unscheduled, wait)?.tasks[0]).toMatchObject({ waitReason: 'recovery' });
    // Mirror repair of a stale/missing wakeAt on a still-parked task keeps working.
    expect(AgentTaskParkingService.mirroredJob(withTimer, 0, 456, 'fixed')?.tasks[0]).toMatchObject({ wakeAt: 456, waitReason: 'fixed' });
  });
});
