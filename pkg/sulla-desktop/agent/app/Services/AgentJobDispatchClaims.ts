// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import type { AgentJob } from '../../tools/agents/jobRegistry';

export interface AgentJobDispatchState {
  mutateJob(jobId: string, mutate: (current: AgentJob) => AgentJob | undefined): Promise<AgentJob | undefined>;
}

/** The state-store boundary used to claim exactly one process-local task dispatcher. */
export class AgentJobDispatchClaims {
  private readonly active = new Set<string>();

  constructor(private readonly states: AgentJobDispatchState) {}

  async claimQueued(jobId: string, taskIndex: number, threadId: string): Promise<AgentJob | undefined> {
    return this.claim(jobId, taskIndex, () => this.states.mutateJob(jobId, current => {
      const task = current.tasks[taskIndex];
      if (current.status !== 'running' || task?.status !== 'queued' || (task.threadId && task.threadId !== threadId)) return undefined;
      return { ...current, tasks: current.tasks.map((item, index) => index === taskIndex ? { ...item, status: 'running', threadId } : item) };
    }));
  }

  /** Claim an interrupted queued or running task; the in-memory lease resets on process restart. */
  async claimRecoverable(jobId: string, taskIndex: number, threadId: string): Promise<AgentJob | undefined> {
    return this.claim(jobId, taskIndex, () => this.states.mutateJob(jobId, current => {
      const task = current.tasks[taskIndex];
      if (current.status !== 'running' || !task || !['queued', 'running'].includes(task.status)
          || task.returnedAt || task.finishedAt || (task.threadId && task.threadId !== threadId)) return undefined;
      if (task.status === 'queued') {
        return { ...current, tasks: current.tasks.map((item, index) => index === taskIndex ? { ...item, status: 'running', threadId } : item) };
      }
      return current;
    }));
  }

  isClaimed(jobId: string, taskIndex: number): boolean { return this.active.has(this.key(jobId, taskIndex)); }

  release(jobId: string, taskIndex: number): void { this.active.delete(this.key(jobId, taskIndex)); }

  private async claim(jobId: string, taskIndex: number, operation: () => Promise<AgentJob | undefined>): Promise<AgentJob | undefined> {
    const key = this.key(jobId, taskIndex);
    if (this.active.has(key)) return undefined;
    // Register before the async durable mutation so recovery and fresh dispatch
    // cannot both pass the same unstarted row in this process.
    this.active.add(key);
    try {
      const job = await operation();
      if (!job) this.active.delete(key);
      return job;
    } catch (error) {
      this.active.delete(key);
      throw error;
    }
  }

  private key(jobId: string, taskIndex: number): string { return JSON.stringify([jobId, taskIndex]); }
}
