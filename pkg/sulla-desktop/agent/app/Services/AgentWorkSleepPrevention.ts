// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import type { AgentJob, AgentJobTask } from '../../tools/agents/jobRegistry';
import type { AgentStateService } from './AgentStateService';

export const AGENT_WORK_HOLD_KEY = 'agent-work';

/**
 * One keyed power hold. Production acquires a chat-activity holder, which keeps both
 * caffeinate (system idle sleep) and Electron's prevent-app-suspension (App Nap) on.
 */
export interface AgentWorkPowerHold {
  acquire(key: string): void;
  release(key: string): void;
}

/**
 * Holds the Mac awake only while agent work is actually executing: a live chat/graph
 * turn, or a hidden delegated task whose in-process runner is still driving its graph.
 * A durable 'running' row alone never holds it: queued tasks, open blockers waiting on
 * the human, idle tab jobs and rows left behind by a dead process are not work in flight.
 */
export class AgentWorkSleepPrevention {
  private readonly activeChatRuns = new Set<string>();
  /** jobId -> taskIndex -> live runner count and whether the durable row still says the task is executing. */
  private readonly liveRunners = new Map<string, Map<number, { runners: number; executing: boolean }>>();
  private held = false;
  private readonly unsubscribe: () => void;

  constructor(
    states: Pick<AgentStateService, 'onJobChange'>,
    private readonly hold: AgentWorkPowerHold,
    private readonly holdKey = AGENT_WORK_HOLD_KEY,
  ) {
    this.unsubscribe = states.onJobChange((_previous, next) => this.jobChanged(next));
  }

  chatRunStarted(key: string): void {
    if (!key || this.activeChatRuns.has(key)) return;
    this.activeChatRuns.add(key);
    this.syncHold();
  }

  chatRunEnded(key: string): void {
    if (!this.activeChatRuns.delete(key)) return;
    this.syncHold();
  }

  /** A hidden delegated runner began driving this task's graph in this process. */
  taskRunnerStarted(jobId: string, taskIndex: number): void {
    if (!jobId || !Number.isInteger(taskIndex) || taskIndex < 0) return;
    let runners = this.liveRunners.get(jobId);
    if (!runners) this.liveRunners.set(jobId, runners = new Map());
    const current = runners.get(taskIndex);
    runners.set(taskIndex, { runners: (current?.runners ?? 0) + 1, executing: true });
    this.syncHold();
  }

  /** The runner returned, failed, was stopped or was interrupted (sleep, shutdown). */
  taskRunnerEnded(jobId: string, taskIndex: number): void {
    const runners = this.liveRunners.get(jobId);
    const current = runners?.get(taskIndex);
    if (!runners || !current) return;
    if (current.runners > 1) current.runners--;
    else runners.delete(taskIndex);
    if (!runners.size) this.liveRunners.delete(jobId);
    this.syncHold();
  }

  dispose(): void {
    this.unsubscribe();
    this.activeChatRuns.clear();
    this.liveRunners.clear();
    this.syncHold();
  }

  private jobChanged(job: AgentJob): void {
    const runners = this.liveRunners.get(job.jobId);
    if (!runners) return;
    for (const [taskIndex, runner] of runners) runner.executing = this.isExecuting(job, job.tasks[taskIndex]);
    this.syncHold();
  }

  private isExecuting(job: AgentJob, task: AgentJobTask | undefined): boolean {
    if (!task || job.visibility === 'tab' || (task.visibility ?? job.visibility) === 'tab') return false;
    return task.status === 'running' && !task.returnedAt;
  }

  private hasExecutingRunner(): boolean {
    for (const runners of this.liveRunners.values()) for (const runner of runners.values()) if (runner.executing) return true;
    return false;
  }

  private syncHold(): void {
    const shouldHold = this.activeChatRuns.size > 0 || this.hasExecutingRunner();
    if (shouldHold === this.held) return;
    this.held = shouldHold;
    if (shouldHold) this.hold.acquire(this.holdKey);
    else this.hold.release(this.holdKey);
  }
}
