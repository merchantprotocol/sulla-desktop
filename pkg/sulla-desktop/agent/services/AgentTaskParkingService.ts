// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import type { AgentTaskWait, AgentTaskWaitRepository } from '../app/Repositories/AgentTaskWaitRepository';
import type { AgentWaitRequest } from './AgentWaitRequest';
import type { AgentWakeScheduler } from './AgentWakeScheduler';

export interface ParkableJob {
  waitingOnChildren?: number;
  tasks: Array<{ status: string; returnedAt?: number; completion?: unknown; waitReason?: string; wakeAt?: number }>;
}
export interface ParkedTaskWait { jobId: string; taskIndex: number; reason: string; wakeAt: Date }
export type ParkTaskHandler = (wait: ParkedTaskWait) => Promise<boolean>;
export type ReturnedTaskSettleHandler = (jobId: string, taskIndex: number) => Promise<boolean>;

/**
 * Compare-and-set access to a task that must still be parked (status 'parked',
 * not returned, no completion) on its latest durable state. Used by restart
 * recovery, which must never flip a task that already resumed back to parked.
 */
export interface StillParkedTaskGuard {
  /** Fresh read: true while the task is still parked and open. */
  isStillParked(jobId: string, taskIndex: number): Promise<boolean>;
  /** Mirrors the wait onto the task only while it is still parked and open; false when refused. */
  parkIfStillParked(wait: ParkedTaskWait): Promise<boolean>;
  /** Writes the wakeAt/waitReason mirror only while the task is still parked and open; false when refused. */
  mirrorIfStillParked(jobId: string, taskIndex: number, wakeAt: number, waitReason: string): Promise<boolean>;
}

export class AgentTaskParkingService {
  /**
   * The job with this task parked on a timed wait, or undefined when the task
   * is settled. agents/wait only runs inside a live turn, so a row still
   * marked 'parked' (its child park or an earlier wait, woken by an injected
   * steer) is stale and may be re-parked; refusing it told live managers their
   * task was "no longer running".
   */
  static parkedJob<J extends ParkableJob>(
    current: J,
    wait: { taskIndex: number; reason: string; wakeAt: Date },
    waitingOnChildren = 0,
  ): J | undefined {
    const task = current.tasks[wait.taskIndex];
    const status = task?.status;
    if (task?.returnedAt || task?.completion || (status !== 'running' && status !== 'parked')) return undefined;
    const normalizedWaiting = Number.isFinite(waitingOnChildren) ? Math.max(0, Math.floor(waitingOnChildren)) : 0;
    return { ...current, waitingOnChildren: normalizedWaiting,
      tasks: current.tasks.map((task, index) => index === wait.taskIndex
        ? { ...task, status: 'parked', waitReason: wait.reason, wakeAt: wait.wakeAt.getTime() } : task) };
  }

  /** True only for a task that is parked and open (never a running or settled one). */
  static isStillParked(task: ParkableJob['tasks'][number] | undefined): boolean {
    return task?.status === 'parked' && task.returnedAt === undefined && !task.completion;
  }

  /** True only for a parked, open task with no wakeAt timer mirror set. */
  static isStillParkedWithoutWake(task: ParkableJob['tasks'][number] | undefined): boolean {
    return AgentTaskParkingService.isStillParked(task) && task?.wakeAt == null;
  }

  /** Like parkedJob, but refuses anything that is not still parked, open, and unscheduled (compare-and-set for restart recovery). */
  static stillParkedJob<J extends ParkableJob>(
    current: J,
    wait: { taskIndex: number; reason: string; wakeAt: Date },
    waitingOnChildren = 0,
  ): J | undefined {
    if (!AgentTaskParkingService.isStillParkedWithoutWake(current.tasks[wait.taskIndex])) return undefined;
    return AgentTaskParkingService.parkedJob(current, wait, waitingOnChildren);
  }

  /** The job with the task's wakeAt/waitReason mirror rewritten, or undefined when the task is no longer parked and open. */
  static mirroredJob<J extends ParkableJob>(current: J, taskIndex: number, wakeAt: number, waitReason: string): J | undefined {
    if (!AgentTaskParkingService.isStillParked(current.tasks[taskIndex])) return undefined;
    return { ...current, tasks: current.tasks.map((task, index) => index === taskIndex ? { ...task, wakeAt, waitReason } : task) };
  }

  constructor(
    private readonly waits: AgentTaskWaitRepository,
    private readonly parkTask: ParkTaskHandler,
    private readonly scheduler: AgentWakeScheduler,
    private readonly settleReturnedTask: ReturnedTaskSettleHandler = async() => false,
    private readonly stillParked?: StillParkedTaskGuard,
  ) {}

  async park(jobId: string, taskIndex: number, request: AgentWaitRequest): Promise<AgentTaskWait> {
    const scheduledWait = await this.scheduleWait(jobId, taskIndex, request);
    let parked = false;
    try {
      parked = await this.parkTask(scheduledWait);
    } catch (error) {
      await this.waits.cancel(jobId, taskIndex, scheduledWait.waitId).catch(() => undefined);
      throw error;
    }
    if (!parked) {
      try { await this.waits.cancel(jobId, taskIndex, scheduledWait.waitId) }
      finally {
        try { await this.settleReturnedTask(jobId, taskIndex) }
        catch (error) { console.warn(`[AgentTaskParkingService] could not settle returned task ${ jobId }#${ taskIndex }:`, error) }
      }
      throw new Error('The delegated task is no longer running and cannot be parked.');
    }
    this.scheduler.schedule(scheduledWait);
    return scheduledWait;
  }

  /**
   * Schedules a durable wait only for a task that is still parked, open, and
   * has no active wait row or wakeAt mirror; null when it already resumed,
   * settled, or acquired a real wait timer. Uses scheduleIfAbsent so a
   * concurrent real agents/wait row is never overwritten or cancelled, and the
   * wake timer is armed only after the compare-and-set park succeeded.
   */
  async parkIfStillParked(jobId: string, taskIndex: number, request: AgentWaitRequest): Promise<AgentTaskWait | null> {
    if (!this.stillParked || !await this.stillParked.isStillParked(jobId, taskIndex)) return null;
    const scheduledWait = await this.scheduleWaitIfAbsent(jobId, taskIndex, request);
    if (!scheduledWait) return null;
    let parked = false;
    try {
      parked = await this.stillParked.parkIfStillParked(scheduledWait);
    } catch (error) {
      await this.waits.cancel(jobId, taskIndex, scheduledWait.waitId).catch(() => undefined);
      throw error;
    }
    if (!parked) {
      await this.waits.cancel(jobId, taskIndex, scheduledWait.waitId).catch(() => undefined);
      return null;
    }
    this.scheduler.schedule(scheduledWait);
    return scheduledWait;
  }

  /** Restores the task's wakeAt/waitReason mirror only while it is still parked and open; false when refused. */
  async restoreMirrorIfStillParked(jobId: string, taskIndex: number, wakeAt: number, waitReason: string): Promise<boolean> {
    if (!this.stillParked) return false;
    return this.stillParked.mirrorIfStillParked(jobId, taskIndex, wakeAt, waitReason);
  }

  /** Re-schedules a still-wanted wait (same identity) without parking the task, e.g. after a resume retry displaced it. */
  async restore(wait: AgentTaskWait): Promise<AgentTaskWait> {
    const scheduledWait = await this.waits.schedule({ ...wait, state: 'scheduled' });
    this.scheduler.schedule(scheduledWait);
    return scheduledWait;
  }

  private async scheduleWait(jobId: string, taskIndex: number, request: AgentWaitRequest): Promise<AgentTaskWait> {
    const wait = { jobId, taskIndex, wakeAt: request.wakeAt, reason: request.reason, state: 'scheduled' as const };
    return Number.isFinite(request.seconds) && request.seconds > 0
      ? this.waits.schedule(wait, { delayMs: request.seconds * 1_000 })
      : this.waits.schedule(wait);
  }

  private async scheduleWaitIfAbsent(jobId: string, taskIndex: number, request: AgentWaitRequest): Promise<AgentTaskWait | null> {
    const wait = { jobId, taskIndex, wakeAt: request.wakeAt, reason: request.reason, state: 'scheduled' as const };
    const options = Number.isFinite(request.seconds) && request.seconds > 0 ? { delayMs: request.seconds * 1_000 } : undefined;
    if (typeof this.waits.scheduleIfAbsent === 'function') {
      return options ? this.waits.scheduleIfAbsent(wait, options) : this.waits.scheduleIfAbsent(wait);
    }
    return options ? this.waits.schedule(wait, options) : this.waits.schedule(wait);
  }
}
