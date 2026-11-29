// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
import { Service } from '@sulla/foundation';
import type { AgentJob } from '../../tools/agents/jobRegistry';
import { JobAbortScope } from './JobAbortScope';
export class JobRuntimeRegistry extends Service {
  static readonly DEFAULT_TERMINAL_CACHE_LIMIT = 100;
  readonly jobs = new Map<string, AgentJob>();
  readonly abortScopes = new Map<string, JobAbortScope>();
  private started = false;
  start(): void { this.started = true; }
  stop(): void { for (const value of this.abortScopes.values()) value.abortJob(); this.reset(); this.started = false; }
  reset(): void { this.jobs.clear(); this.abortScopes.clear(); }
  isStarted(): boolean { return this.started; }

  /** Recovery reuses the same stop path as a newly spawned job. */
  ensureAbortScope(jobId: string): JobAbortScope {
    let scope = this.abortScopes.get(jobId);
    if (!scope) {
      scope = new JobAbortScope();
      this.abortScopes.set(jobId, scope);
    }
    return scope;
  }

  /**
   * The job settled. Its abort scope is no longer needed by any runner; recovered and woken
   * jobs never enter `jobs`, so cache eviction alone would keep their scopes forever. A
   * stopped job's scope is aborted first, so a stop whose abort call runs after the durable
   * write (stopTask, stopCascade) still reaches the runner.
   */
  releaseAbortScope(jobId: string, aborted: boolean): void {
    const scope = this.abortScopes.get(jobId);
    if (!scope) return;
    if (aborted) scope.abortJob();
    this.abortScopes.delete(jobId);
  }

  /** Bounds only settled cache entries; durable rows remain available for rehydration. */
  evictSettledTerminalJobs(limit = JobRuntimeRegistry.DEFAULT_TERMINAL_CACHE_LIMIT): string[] {
    const candidates = Array.from(this.jobs.values())
      .filter(job => job.status !== 'running'
        && !job.tasks.some(task => ['queued', 'running'].includes(task.status))
        && (job.status !== 'completed' || job.tasks.every(task => task.returnedAt || ['stopped', 'error'].includes(task.status))))
      .sort((left, right) => right.createdAt - left.createdAt)
      .slice(Math.max(0, limit));
    for (const job of candidates) {
      this.jobs.delete(job.jobId);
      this.abortScopes.delete(job.jobId);
    }
    return candidates.map(job => job.jobId);
  }
}
