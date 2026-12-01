// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import type { AgentJob, AgentJobResult, AgentJobTask } from '../tools/agents/jobRegistry';

type TaskCustody = Pick<AgentJobTask, 'threadId' | 'generation'>;

export interface ReturnedTaskSettlementPorts {
  getJob(jobId: string): Promise<AgentJob | undefined>;
  liveJobs(): Promise<AgentJob[]>;
  resultFor(task: AgentJobTask, label: string, threadId: string): AgentJobResult;
  /** Compare-and-set: records the completion only if none is recorded yet; true when this call recorded it. */
  recordTaskCompletionOnce(jobId: string, taskIndex: number, result: AgentJobResult, expected?: TaskCustody): Promise<boolean>;
  deliver(job: AgentJob, results: AgentJobResult[], taskIndex: number, failureReason?: string): Promise<boolean>;
  completeJob(jobId: string, results: AgentJobResult[]): Promise<void>;
  /** True while a spawn_agent runner in this process still owns the thread and will settle it itself. */
  hasLiveRunner(threadId: string): boolean;
}

const OPEN_TASK_STATUSES: readonly AgentJobTask['status'][] = ['queued', 'running', 'parked', 'blocked'];

/**
 * Settles a hidden delegated task that called return_result after its
 * original spawn_agent runner was gone (a dormant parked task woken by a
 * timer or message, typically after an app restart). The live runner is the
 * normal settlement owner; without one, the recorded return would otherwise
 * sit on a task that is re-parked forever and never reaches the parent.
 */
export class ReturnedTaskSettlement {
  /** One settle per jobId#taskIndex at a time: the reconciler, a wake turn's end and the startup sweep can race. */
  private readonly inFlight = new Map<string, Promise<boolean>>();

  constructor(private readonly ports: ReturnedTaskSettlementPorts) {}

  /** True when the task returned but no completion was ever recorded for it. */
  static isUnsettledReturn(task: AgentJobTask | undefined): boolean {
    return Boolean(task?.returnedAt) && !task?.completion && (task?.status === 'running' || task?.status === 'parked');
  }

  /** Settle one task if it returned and nobody else will; returns true when this call settled it. */
  settle(jobId: string, taskIndex: number, expected?: TaskCustody): Promise<boolean> {
    const key = `${ jobId }#${ taskIndex }`;
    const running = this.inFlight.get(key);
    // A concurrent caller joins the settle in progress but never reports a second settlement.
    if (running) return running.then(() => false, () => false);
    const settling = this.settleOnce(jobId, taskIndex, expected).finally(() => this.inFlight.delete(key));
    this.inFlight.set(key, settling);
    return settling;
  }

  private async settleOnce(jobId: string, taskIndex: number, expected?: TaskCustody): Promise<boolean> {
    const job = await this.ports.getJob(jobId);
    const task = job?.tasks[taskIndex];
    if (!job || !task || job.visibility === 'tab' || !ReturnedTaskSettlement.isUnsettledReturn(task)) return false;
    if (expected && (task.threadId !== expected.threadId || (task.generation ?? 1) !== (expected.generation ?? 1))) return false;
    if (task.threadId && this.ports.hasLiveRunner(task.threadId)) return false;

    const threadId = task.threadId ?? '';
    const result = this.ports.resultFor(task, task.label || task.agentId || `task-${ taskIndex }`, threadId);
    // Another settler (the live runner, the reconciler or a wake turn's end) recorded it first: it delivers, not us.
    // The CAS is atomic only within the Desktop process (in-process per-job mutation queue; only Desktop main
    // writes agent_jobs). It is not a cross-process guarantee.
    const recorded = expected ? await this.ports.recordTaskCompletionOnce(jobId, taskIndex, result, expected)
      : await this.ports.recordTaskCompletionOnce(jobId, taskIndex, result);
    if (!recorded) return false;
    const settled = await this.ports.getJob(jobId);
    if (!settled) return true;
    await this.ports.deliver(settled, [result], taskIndex, result.status === 'error' ? result.output : undefined);

    // The runner that would have called completeJob after every sibling
    // settled is gone too, so close the job once nothing is left open.
    if (['running', 'parked'].includes(settled.status) && settled.tasks.every(sibling => !OPEN_TASK_STATUSES.includes(sibling.status))) {
      const results = settled.tasks.map((sibling, index) => sibling.completion ?? settled.results[index] ?? {
        label: sibling.label || sibling.agentId, status: sibling.status === 'stopped' ? 'stopped' : 'error', output: '', threadId: sibling.threadId ?? '',
      } as AgentJobResult);
      await this.ports.completeJob(jobId, results);
    }
    return true;
  }

  /** Startup sweep: no runner survives a restart, so every unsettled return is settled here. */
  async settleStranded(): Promise<number> {
    let settled = 0;
    for (const job of await this.ports.liveJobs()) {
      for (let index = 0; index < job.tasks.length; index++) {
        if (!ReturnedTaskSettlement.isUnsettledReturn(job.tasks[index])) continue;
        try {
          if (await this.settle(job.jobId, index)) settled++;
        } catch (error) {
          console.warn(`[ReturnedTaskSettlement] Failed to settle returned task ${ job.jobId }#${ index }:`, error);
        }
      }
    }
    return settled;
  }
}
