// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import { waitForAutomaticAgentExecution } from './AgentExecutionReadiness';
import { AgentTaskParkingService } from './AgentTaskParkingService';
import { AgentWakeScheduler } from './AgentWakeScheduler';
import { ParkedTaskWakeAudit } from './ParkedTaskWakeAudit';
import { WaitingChildrenResolver, type OpenChildrenCounter } from './WaitingChildrenResolver';
import { agentJobProvider } from '../app/Providers/AgentJobServiceProvider';
import { AgentTaskWaitRepository } from '../app/Repositories/AgentTaskWaitRepository';
import { postgresClient } from '../database/PostgresClient';
import { getJob, type AgentJob } from '../tools/agents/jobRegistry';

export interface AgentWaitServiceProviderDependencies {
  waitingChildren?: OpenChildrenCounter;
  waitingResolver?: WaitingChildrenResolver;
  getJob?: (jobId: string) => Promise<AgentJob | undefined>;
  mutateJob?: (jobId: string, updater: (current: AgentJob) => AgentJob | undefined) => Promise<AgentJob | undefined>;
}

/** Composition root for durable delegated-task waits. */
export class AgentWaitServiceProvider {
  readonly repository: AgentTaskWaitRepository;
  readonly scheduler: AgentWakeScheduler;
  readonly parking: AgentTaskParkingService;
  private readonly waitingResolver: WaitingChildrenResolver;
  private readonly loadJob: (jobId: string) => Promise<AgentJob | undefined>;
  private readonly mutateJob: (jobId: string, updater: (current: AgentJob) => AgentJob | undefined) => Promise<AgentJob | undefined>;

  constructor(dependencies: AgentWaitServiceProviderDependencies = {}) {
    this.loadJob = dependencies.getJob ?? getJob;
    this.mutateJob = dependencies.mutateJob ?? ((jobId, updater) => agentJobProvider.states.mutateJob(jobId, updater));
    const waitingChildren: OpenChildrenCounter = dependencies.waitingChildren ?? {
      openChildrenForThread: (threadId: string) => agentJobProvider.jobs?.openChildrenForThread?.(threadId) ?? Promise.resolve(0),
    };
    this.waitingResolver = dependencies.waitingResolver ?? new WaitingChildrenResolver(this.loadJob, waitingChildren);
    this.repository = new AgentTaskWaitRepository(postgresClient);
    this.scheduler = new AgentWakeScheduler(this.repository, async(wait) => {
      const job = await this.loadJob(wait.jobId);
      const task = job?.tasks[wait.taskIndex];
      // Nothing left to wake: the task already resumed, settled or was stopped.
      if (!job || !task?.threadId || task.status !== 'parked') return true;
      const { getBackendGraphWebSocketService } = await import('./BackendGraphWebSocketService');
      // false = deferred (a turn is already running); the scheduler retries it.
      return getBackendGraphWebSocketService().wakeParkedAgent(job.parentChannel ?? 'sulla-desktop', task.threadId,
        `[Wait complete]\n${ wait.reason }`, task.agentId, {
          jobId: wait.jobId, taskIndex: wait.taskIndex, source: 'agent_wait_timer',
          ...(wait.waitId ? { waitId: wait.waitId, inputProducerId: `agent-wait:${ wait.waitId }` } : {}),
        });
    }, () => Date.now(), waitForAutomaticAgentExecution);
    this.parking = new AgentTaskParkingService(this.repository, async(wait) => {
      const waitingOnChildren = await this.waitingResolver.countForTask(wait.jobId, wait.taskIndex);
      return Boolean(await this.mutateJob(wait.jobId, current =>
        AgentTaskParkingService.parkedJob(current, wait, waitingOnChildren)));
    }, this.scheduler, async(jobId, taskIndex) => {
      // The compare-and-set refusal above is terminal for returned work. Resolve
      // settlement lazily to keep lifecycle singletons out of this module's load order.
      const task = (await this.loadJob(jobId))?.tasks[taskIndex];
      if (!task?.returnedAt) return false;
      const { returnedTaskSettlement } = await import('./AgentJobLifecycleService');
      return returnedTaskSettlement.settle(jobId, taskIndex);
    }, {
      // Restart recovery compare-and-set: every check reads the latest durable row
      // so a task that already resumed or re-parked on a real timer is never overwritten.
      isStillParked: async(jobId, taskIndex) => AgentTaskParkingService.isStillParkedWithoutWake((await this.loadJob(jobId))?.tasks[taskIndex]),
      parkIfStillParked: async(wait) => {
        const waitingOnChildren = await this.waitingResolver.countForTask(wait.jobId, wait.taskIndex);
        return Boolean(await this.mutateJob(wait.jobId, current =>
          AgentTaskParkingService.stillParkedJob(current, wait, waitingOnChildren)));
      },
      mirrorIfStillParked: async(jobId, taskIndex, wakeAt, waitReason) => Boolean(await this.mutateJob(jobId, current =>
        AgentTaskParkingService.mirroredJob(current, taskIndex, wakeAt, waitReason))),
    });
  }

  /** Cancels the task's wait; with waitId, only that wait (a newer wait for the task is left scheduled). */
  async cancel(jobId: string, taskIndex: number, waitId?: string): Promise<boolean> {
    const cancelled = await this.repository.cancel(jobId, taskIndex, waitId);
    if (cancelled || !waitId) this.scheduler.cancel(jobId, taskIndex);
    return cancelled;
  }

  /**
   * Cancels any active restart-recovery wait row (and its in-process timer) when a task
   * wakes for real work, without ever touching a normal user-scheduled agents/wait timer.
   */
  async cancelRestartRecoveryWait(jobId: string, taskIndex: number, excludeWaitId?: string): Promise<boolean> {
    const cancelled = await this.repository.cancelIfReasonIn(
      jobId,
      taskIndex,
      ParkedTaskWakeAudit.RECOVERY_REASONS,
      excludeWaitId,
    );
    if (cancelled) this.scheduler.cancel(jobId, taskIndex);
    return cancelled;
  }
}

export const agentWaitProvider = new AgentWaitServiceProvider();
