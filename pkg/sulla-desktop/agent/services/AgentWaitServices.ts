// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import { waitForAutomaticAgentExecution } from './AgentExecutionReadiness';
import { AgentTaskParkingService } from './AgentTaskParkingService';
import { AgentWakeScheduler } from './AgentWakeScheduler';
import { agentJobProvider } from '../app/Providers/AgentJobServiceProvider';
import { AgentTaskWaitRepository, type AgentTaskWait } from '../app/Repositories/AgentTaskWaitRepository';
import { postgresClient } from '../database/PostgresClient';
import { getJob } from '../tools/agents/jobRegistry';

/** Composition root for durable delegated-task waits. */
export class AgentWaitServiceProvider {
  readonly repository: AgentTaskWaitRepository;
  readonly scheduler: AgentWakeScheduler;
  readonly parking: AgentTaskParkingService;

  constructor() {
    this.repository = new AgentTaskWaitRepository(postgresClient);
    this.scheduler = new AgentWakeScheduler(this.repository, async(wait) => {
      if (wait.decision) {
        const { getBackendGraphWebSocketService } = await import('./BackendGraphWebSocketService');
        return getBackendGraphWebSocketService().wakeDecisionTimer(wait);
      }
      const job = await getJob(wait.jobId);
      const task = job?.tasks[wait.taskIndex];
      // Nothing left to wake: the task already resumed, settled or was stopped.
      if (!job || !task?.threadId || task.status !== 'parked') return true;
      const { getBackendGraphWebSocketService } = await import('./BackendGraphWebSocketService');
      // false = deferred (a turn is already running); the scheduler retries it.
      return getBackendGraphWebSocketService().wakeParkedAgent(job.parentChannel ?? 'sulla-desktop', task.threadId,
        `[Wait complete]\n${ wait.reason }`, task.agentId, { jobId: wait.jobId, taskIndex: wait.taskIndex, source: 'agent_wait_timer' });
    }, () => Date.now(), waitForAutomaticAgentExecution);
    this.parking = new AgentTaskParkingService(this.repository, async(wait) => Boolean(await agentJobProvider.states.mutateJob(wait.jobId, current =>
      AgentTaskParkingService.parkedJob(current, wait))), this.scheduler, async(wait, custody) => {
      let previousTasks: unknown[] = [];
      return Boolean(await agentJobProvider.states.mutateJob(wait.jobId, current => {
        previousTasks = current.tasks;
        return AgentTaskParkingService.parkedJob(current, wait);
      }, next => this.repository.scheduleWithCustody(wait, custody, previousTasks, next.tasks, next.status)));
    });
  }

  async transitionDecisionWake(wait: AgentTaskWait, from: 'parked' | 'running'): Promise<boolean> {
    let previousTasks: unknown[] = [];
    return Boolean(await agentJobProvider.states.mutateJob(wait.jobId, current => {
      const task = current.tasks[wait.taskIndex];
      if (task?.status !== from || task.threadId !== wait.decision?.threadId ||
        (task.generation ?? 1) !== wait.decision?.generation || task.returnedAt) return undefined;
      previousTasks = current.tasks;
      const status = from === 'parked' ? 'running' : 'parked';
      return { ...current, waitingOnChildren: 0, tasks: current.tasks.map((entry, index) => index === wait.taskIndex ? { ...entry, status } : entry) };
    }, next => this.repository.transitionDecisionWake(wait, previousTasks, next.tasks, next.status, from)));
  }

  async cancel(jobId: string, taskIndex: number): Promise<boolean> {
    const cancelled = await this.repository.cancel(jobId, taskIndex);
    this.scheduler.cancel(jobId, taskIndex);
    return cancelled;
  }
}

export const agentWaitProvider = new AgentWaitServiceProvider();
