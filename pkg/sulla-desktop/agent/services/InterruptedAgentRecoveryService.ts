// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import type { AgentJob } from '../tools/agents/jobRegistry';
import { RecoveryScheduler, type RecoveryTask } from './RecoveryScheduler';

type InterruptedClaim = { resumable: AgentJob[]; exhausted: AgentJob[] };

export interface InterruptedJobRepository {
  claimInterruptedJobs?(maxResumes?: number): Promise<InterruptedClaim>;
  recoveryCandidates?(): Promise<AgentJob[]>;
  claimInterruptedJob?(id: string, maxResumes: number, eligible?: (job: AgentJob) => Promise<boolean>): Promise<InterruptedClaim>;
}

/** Re-enters durable hidden-agent threads after a runtime restart, with a bounded retry count. */
export class InterruptedAgentRecoveryService {
  constructor(
    private readonly jobs: InterruptedJobRepository,
    private readonly resume: (job: AgentJob, taskIndex: number) => Promise<void | 'deferred'>,
    private readonly failed: (job: AgentJob, reason: string) => void,
    private readonly maxResumes = 2,
    private readonly launchesPaused: () => Promise<boolean> = async() => (await import('./AgentLaunchPauseService')).agentLaunchPauseService.isPaused(),
    private readonly mayResumeTask: (job: AgentJob, index: number) => Promise<boolean> = () => Promise.resolve(true),
    private readonly scheduler: RecoveryScheduler = new RecoveryScheduler(),
    private readonly onTaskExhausted: (job: AgentJob, index: number) => void = () => undefined,
  ) {}

  async recover(): Promise<void> {
    if (await this.launchesPaused()) return;
    if (this.jobs.recoveryCandidates && this.jobs.claimInterruptedJob) {
      await this.recoverCandidates(await this.jobs.recoveryCandidates());
      return;
    }
    // Compatibility for small repositories that do not expose a candidate
    // query. Production supplies both methods above, so durable claims there
    // are always made lazily inside a dequeued per-task slot.
    if (this.jobs.claimInterruptedJobs) {
      await this.scheduler.runStage({ name: 'resumes', tasks: [{
        id: 'agent-job:legacy-recovery-batch',
        run: async() => this.resumeClaimed(await this.jobs.claimInterruptedJobs!(this.maxResumes)),
      }], concurrency: 3 });
    }
  }

  private async recoverCandidates(candidates: AgentJob[]): Promise<void> {
    const claims = new Map<string, Promise<InterruptedClaim>>();
    const exhaustedJobs = new Set<string>();
    const tasks: RecoveryTask[] = [];

    for (const candidate of [...candidates].sort((left, right) => right.createdAt - left.createdAt || left.jobId.localeCompare(right.jobId))) {
      if (candidate.status !== 'running' || candidate.visibility === 'tab') continue;
      candidate.tasks.forEach((task, taskIndex) => {
        if (task.status !== 'running' || !task.threadId || task.returnedAt) return;
        const threadId = task.threadId;
        const generation = task.generation ?? 1;
        tasks.push({
          id: `agent-job:${ candidate.jobId }:${ taskIndex }`,
          priority: candidate.createdAt,
          run: async() => {
            if (await this.launchesPaused() || !await this.mayResumeTask(candidate, taskIndex)) return;
            let claim = claims.get(candidate.jobId);
            if (!claim) {
              const eligible = async(job: AgentJob): Promise<boolean> => {
                for (let index = 0; index < job.tasks.length; index++) {
                  if (await this.mayResumeTask(job, index)) return true;
                }
                return false;
              };
              claim = this.jobs.claimInterruptedJob!(candidate.jobId, this.maxResumes, eligible);
              claims.set(candidate.jobId, claim);
            }
            let result: InterruptedClaim;
            try {
              result = await claim;
            } catch (error) {
              // A failed read/transaction must be re-attempted after backoff, not cached forever.
              if (claims.get(candidate.jobId) === claim) claims.delete(candidate.jobId);
              throw error;
            }
            for (const job of result.exhausted) {
              if (exhaustedJobs.has(job.jobId)) continue;
              exhaustedJobs.add(job.jobId);
              this.failed(job, job.error ?? 'runtime restart recovery limit exceeded');
            }
            const job = result.resumable.find(value => value.jobId === candidate.jobId);
            const current = job?.tasks[taskIndex];
            if (!job || !current || current.status !== 'running' || current.returnedAt || current.threadId !== threadId || (current.generation ?? 1) !== generation) return;
            if (!await this.mayResumeTask(job, taskIndex)) return;
            if (await this.resume(job, taskIndex) === 'deferred') throw new Error('Interrupted worker recovery dispatch deferred');
          },
          onExhausted: () => this.onTaskExhausted(candidate, taskIndex),
        });
      });
    }

    await this.scheduler.runStage({ name: 'resumes', tasks, concurrency: 3 });
  }

  private async resumeClaimed(claimed: { resumable: AgentJob[]; exhausted: AgentJob[] }): Promise<void> {
    for (const job of claimed.exhausted) this.failed(job, job.error ?? 'runtime restart recovery limit exceeded');
    for (const job of claimed.resumable) {
      for (let index = 0; index < job.tasks.length; index++) {
        const task = job.tasks[index];
        if (task.status !== 'running' || !task.threadId || task.returnedAt) continue;
        if (await this.mayResumeTask(job, index)) await this.resume(job, index);
      }
    }
  }
}
