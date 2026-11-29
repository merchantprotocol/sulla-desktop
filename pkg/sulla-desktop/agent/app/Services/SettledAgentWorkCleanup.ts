// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import type { AgentJob, AgentJobTask } from '../../tools/agents/jobRegistry';
import type { AgentStateService } from './AgentStateService';
import type { JobRuntimeRegistry } from './JobRuntimeRegistry';

export interface SettledRunActivity { settle(key: string): void }

const TERMINAL_JOB_STATUSES: ReadonlyArray<AgentJob['status']> = ['completed', 'failed', 'stopped'];
const UNSETTLED_TASK_STATUSES: ReadonlyArray<AgentJobTask['status']> = ['queued', 'running', 'parked'];

/**
 * Releases process-local run state when durable work settles: per-task and per-job activity
 * clocks and in-flight tool records, and the job's abort scope. Reacts only to settlement;
 * it never decides that live work is dead.
 */
export class SettledAgentWorkCleanup {
  private readonly unsubscribe: () => void;

  constructor(
    states: Pick<AgentStateService, 'onJobChange'>,
    private readonly activity: SettledRunActivity,
    private readonly runtime: Pick<JobRuntimeRegistry, 'releaseAbortScope'>,
  ) {
    this.unsubscribe = states.onJobChange((previous, next) => this.jobChanged(previous, next));
  }

  dispose(): void { this.unsubscribe() }

  private jobChanged(previous: AgentJob, next: AgentJob): void {
    next.tasks.forEach((task, taskIndex) => {
      const before = previous === next ? undefined : previous.tasks[taskIndex];
      if (this.taskSettled(task) && (!before || !this.taskSettled(before) || before.generation !== task.generation)) {
        this.activity.settle(`${ next.jobId }#${ taskIndex }`);
      }
    });
    const jobSettled = TERMINAL_JOB_STATUSES.includes(next.status);
    if (jobSettled && (previous === next || !TERMINAL_JOB_STATUSES.includes(previous.status))) {
      this.activity.settle(next.jobId);
      this.runtime.releaseAbortScope(next.jobId, next.status === 'stopped');
    }
  }

  private taskSettled(task: AgentJobTask): boolean {
    if (UNSETTLED_TASK_STATUSES.includes(task.status)) return false;
    // An open blocker is still owned by its runner; it settles once it returns or finishes.
    return task.status !== 'blocked' || Boolean(task.returnedAt || task.finishedAt);
  }
}
