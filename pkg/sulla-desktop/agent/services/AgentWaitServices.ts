// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import { waitForAutomaticAgentExecution } from './AgentExecutionReadiness';
import { AgentTaskParkingService } from './AgentTaskParkingService';
import { AgentWakeScheduler } from './AgentWakeScheduler';
import { LiveDescendantWaitCounter, type WaitingChildrenCounter } from './LiveDescendantWaitCounter';
import { agentJobProvider } from '../app/Providers/AgentJobServiceProvider';
import { AgentTaskWaitRepository } from '../app/Repositories/AgentTaskWaitRepository';
import { postgresClient } from '../database/PostgresClient';
import { getJob, type AgentJob } from '../tools/agents/jobRegistry';

export interface AgentWaitServiceProviderDependencies {
  waitingCounter?: WaitingChildrenCounter;
  getJob?: (jobId: string) => Promise<AgentJob | undefined>;
  mutateJob?: (jobId: string, updater: (current: AgentJob) => AgentJob | undefined) => Promise<AgentJob | undefined>;
}

/** Composition root for durable delegated-task waits. */
export class AgentWaitServiceProvider {
  readonly repository: AgentTaskWaitRepository;
  readonly scheduler: AgentWakeScheduler;
  readonly parking: AgentTaskParkingService;
  private readonly waitingCounter: WaitingChildrenCounter;
  private readonly loadJob: (jobId: string) => Promise<AgentJob | undefined>;
  private readonly mutateJob: (jobId: string, updater: (current: AgentJob) => AgentJob | undefined) => Promise<AgentJob | undefined>;

  constructor(dependencies: AgentWaitServiceProviderDependencies = {}) {
    this.loadJob = dependencies.getJob ?? getJob;
    this.mutateJob = dependencies.mutateJob ?? ((jobId, updater) => agentJobProvider.states.mutateJob(jobId, updater));
    this.waitingCounter = dependencies.waitingCounter ?? new LiveDescendantWaitCounter(
      () => agentJobProvider.states?.refreshLive?.() ?? Promise.resolve([]),
      jobId => agentJobProvider.states?.hasPendingTerminalWrite?.(jobId) ?? false,
    );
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
      const currentJob = await this.loadJob(wait.jobId);
      const threadId = currentJob?.tasks[wait.taskIndex]?.threadId;
      const waitingOnChildren = threadId ? await this.waitingCounter.countForThread(threadId) : 0;
      return Boolean(await this.mutateJob(wait.jobId, current =>
        AgentTaskParkingService.parkedJob(current, wait, waitingOnChildren)));
    }, this.scheduler);
  }

  /** Cancels the task's wait; with waitId, only that wait (a newer wait for the task is left scheduled). */
  async cancel(jobId: string, taskIndex: number, waitId?: string): Promise<boolean> {
    const cancelled = await this.repository.cancel(jobId, taskIndex, waitId);
    if (cancelled || !waitId) this.scheduler.cancel(jobId, taskIndex);
    return cancelled;
  }
}

export const agentWaitProvider = new AgentWaitServiceProvider();
