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

  constructor(
    private readonly waits: AgentTaskWaitRepository,
    private readonly parkTask: ParkTaskHandler,
    private readonly scheduler: AgentWakeScheduler,
    private readonly settleReturnedTask: ReturnedTaskSettleHandler = async() => false,
  ) {}

  async park(jobId: string, taskIndex: number, request: AgentWaitRequest): Promise<AgentTaskWait> {
    const wait = { jobId, taskIndex, wakeAt: request.wakeAt, reason: request.reason, state: 'scheduled' as const };
    const scheduledWait = Number.isFinite(request.seconds) && request.seconds > 0
      ? await this.waits.schedule(wait, { delayMs: request.seconds * 1_000 })
      : await this.waits.schedule(wait);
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

  /** Re-schedules a still-wanted wait (same identity) without parking the task, e.g. after a resume retry displaced it. */
  async restore(wait: AgentTaskWait): Promise<AgentTaskWait> {
    const scheduledWait = await this.waits.schedule({ ...wait, state: 'scheduled' });
    this.scheduler.schedule(scheduledWait);
    return scheduledWait;
  }
}
