// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import type { AgentTaskWaitState } from '../app/Repositories/AgentTaskWaitRepository';
import type { AgentJob, AgentJobTask } from '../tools/agents/jobRegistry';
import { AgentWaitRequest } from './AgentWaitRequest';
import { DelegatedSilentTurnPolicy } from './DelegatedSilentTurnPolicy';
import { NoProgressParkDeadline } from './NoProgressParkDeadline';

/** Identifies one parked task checked by optional wake-audit ports. */
export interface ParkedTaskRef {
  jobId: string;
  taskIndex: number;
  threadId: string;
  channelId?: string;
}

/** What the restart audit needs from the rest of Sulla; injected so tests run without a database. */
export interface ParkedTaskWakeAuditPorts {
  liveJobs(): Promise<AgentJob[]>;
  /** The task's durable wait row while it is still scheduled or being delivered ('claimed'). */
  pendingWait(jobId: string, taskIndex: number): Promise<{ wakeAt: Date; reason: string; state?: AgentTaskWaitState } | null>;
  /** Open work below the thread that settles on its own (DelegatedDescendantCounter). */
  openDescendants(threadId: string): Promise<number>;
  /** True when a pending decision card or human-input wait will wake this thread. */
  waitingForDecision(threadId: string): Promise<boolean>;
  /**
   * Optional: true when this task already has a queued or in-flight wake (e.g.
   * completion inbox entry, active wake flight, inbox flush, or running turn)
   * and must be skipped rather than scheduled for a recovery wake.
   */
  hasPendingWake?(task: ParkedTaskRef): Promise<boolean> | boolean;
  /**
   * Compare-and-set: schedules a durable timed wait only while the task is still
   * parked and open on its latest state. False when it already resumed or settled.
   */
  park(jobId: string, taskIndex: number, request: AgentWaitRequest): Promise<boolean>;
  /** Compare-and-set: writes the wakeAt/waitReason mirror only while the task is still parked and open. */
  restoreMirror(jobId: string, taskIndex: number, wakeAt: number, waitReason: string): Promise<boolean>;
  warn(message: string): void;
}

export type ParkedTaskWakeVerdict = 'timer' | 'timer_mirror_restored' | 'children' | 'decision' | 'woken' | 'skipped';

interface AuditCandidate {
  job: AgentJob;
  taskIndex: number;
  task: AgentJobTask;
  key: string;
  ref: ParkedTaskRef;
  order: number;
}

/**
 * After a restart, makes sure every parked delegated task has a real way to
 * wake: its durable wait row, open work below it, or a pending decision.
 *
 * A park only lives as long as what will wake it. Two things are lost on a
 * restart: the in-process 45-minute safety deadline of a no_progress_park
 * (DelegatedSilentTurnTracker), and the children a child_park was waiting on
 * when they ended or were stopped across the restart. Such a task sat parked
 * with wakeAt null forever. This audit gives it a durable timer instead: the
 * rest of the no_progress deadline, or a short recovery wake otherwise.
 * It also repairs a task whose wakeAt mirror was dropped while its wait row
 * is still scheduled, so stall policies see the timer.
 *
 * Recovery resumes work (wake scheduler, inbox replay, decision retries)
 * before this audit runs, so the job snapshot can be stale: every write is a
 * compare-and-set on the task's latest state, and a task that resumed or has
 * a queued/in-flight wake is skipped. A wait row that is 'claimed' is being
 * delivered right now and is left alone. Tab jobs are skipped like the rest
 * of recovery.
 *
 * Runs in two passes so children always get their timers before parents check
 * openDescendants: Pass 1 inspects pending waits and restores missing wakeAt
 * mirrors across all parked tasks; Pass 2 audits the remaining orphaned parks
 * deepest-first (and reverse creation order).
 */
export class ParkedTaskWakeAudit {
  static readonly RECOVERY_SECONDS = 60;
  static readonly RECOVERY_REASON = 'Restart recovery: nothing below you is still running and no wait timer survived the restart. '
    + 'Read your children\'s results (agents/check_agent_jobs), then continue or return your result.';
  static readonly NO_PROGRESS_REASON = 'Restart recovery: your no-progress park lost its safety deadline in the restart. '
    + 'Make progress with a tool call or return your result now.';
  static readonly RECOVERY_REASONS: readonly string[] = [
    ParkedTaskWakeAudit.RECOVERY_REASON,
    ParkedTaskWakeAudit.NO_PROGRESS_REASON,
  ];
  private static readonly MAX_TREE_DEPTH = 16;

  static isRestartRecoveryReason(reason: string | undefined | null): boolean {
    return typeof reason === 'string' && ParkedTaskWakeAudit.RECOVERY_REASONS.includes(reason);
  }

  constructor(private readonly ports: ParkedTaskWakeAuditPorts, private readonly now: () => number = Date.now) {}

  /** Audits every parked task once; never throws (one bad task never skips the rest). */
  async run(): Promise<Map<string, ParkedTaskWakeVerdict>> {
    const verdicts = new Map<string, ParkedTaskWakeVerdict>();
    let jobs: AgentJob[] = [];
    try { jobs = await this.ports.liveJobs() } catch (error) { this.ports.warn(`[ParkedTaskWakeAudit] could not list live jobs: ${ this.describe(error) }`); return verdicts }

    const candidates: AuditCandidate[] = [];
    let order = 0;
    for (const job of jobs) {
      if (job.visibility === 'tab') continue;
      for (const [taskIndex, task] of (job.tasks ?? []).entries()) {
        if (!this.isParkedOpen(task)) continue;
        candidates.push({
          job,
          taskIndex,
          task,
          key: `${ job.jobId }#${ taskIndex }`,
          ref: {
            jobId: job.jobId,
            taskIndex,
            threadId: task.threadId ?? '',
            ...(task.agentId ? { channelId: task.agentId } : job.parentChannel ? { channelId: job.parentChannel } : {}),
          },
          order: order++,
        });
      }
    }

    // Pass 1: skip tasks with pending real wakes and restore missing wakeAt mirrors
    // on tasks that already have a durable wait row before any parent checks descendants.
    const orphaned: AuditCandidate[] = [];
    const wakingThreads = new Set<string>();
    for (const candidate of candidates) {
      try {
        if (await this.hasPendingWake(candidate.ref)) {
          verdicts.set(candidate.key, 'skipped');
          if (candidate.ref.threadId) wakingThreads.add(candidate.ref.threadId);
          continue;
        }
        const wait = await this.ports.pendingWait(candidate.job.jobId, candidate.taskIndex);
        if (wait) {
          // A claimed row is being delivered right now: never rewrite the mirror from it or schedule another wake.
          if (wait.state === 'claimed' || candidate.task.wakeAt === wait.wakeAt.getTime()) {
            verdicts.set(candidate.key, 'timer');
            if (candidate.ref.threadId) wakingThreads.add(candidate.ref.threadId);
          } else {
            const restored = await this.ports.restoreMirror(candidate.job.jobId, candidate.taskIndex, wait.wakeAt.getTime(), wait.reason);
            verdicts.set(candidate.key, restored ? 'timer_mirror_restored' : 'skipped');
            if (restored && candidate.ref.threadId) wakingThreads.add(candidate.ref.threadId);
          }
          continue;
        }
        orphaned.push(candidate);
      } catch (error) {
        verdicts.set(candidate.key, 'skipped');
        this.ports.warn(`[ParkedTaskWakeAudit] ${ candidate.key } audit failed: ${ this.describe(error) }`);
      }
    }

    // Pass 2: audit orphaned parks deepest-first (children before parents, then newest-first)
    // so a child's newly scheduled recovery wake is visible when its parent runs openDescendants.
    const depths = this.computeJobDepths(jobs);
    orphaned.sort((left, right) => {
      const depthDiff = (depths.get(right.job.jobId) ?? 0) - (depths.get(left.job.jobId) ?? 0);
      if (depthDiff !== 0) return depthDiff;
      const taskDepthDiff = (right.task.depth ?? 0) - (left.task.depth ?? 0);
      if (taskDepthDiff !== 0) return taskDepthDiff;
      const createdDiff = (right.job.createdAt ?? 0) - (left.job.createdAt ?? 0);
      if (createdDiff !== 0) return createdDiff;
      return right.order - left.order;
    });

    for (const candidate of orphaned) {
      try {
        const verdict = await this.auditOrphan(candidate, jobs, wakingThreads);
        verdicts.set(candidate.key, verdict);
        if (verdict === 'woken' && candidate.ref.threadId) wakingThreads.add(candidate.ref.threadId);
      } catch (error) {
        verdicts.set(candidate.key, 'skipped');
        this.ports.warn(`[ParkedTaskWakeAudit] ${ candidate.key } audit failed: ${ this.describe(error) }`);
      }
    }
    return verdicts;
  }

  private async auditOrphan(
    candidate: AuditCandidate,
    jobs: readonly AgentJob[],
    wakingThreads: ReadonlySet<string>,
  ): Promise<ParkedTaskWakeVerdict> {
    const { job, taskIndex, task, ref } = candidate;
    const threadId = ref.threadId;
    if (!threadId) return 'skipped';
    if (this.hasWakingDescendant(threadId, jobs, wakingThreads) || await this.ports.openDescendants(threadId) > 0) return 'children';
    if (await this.ports.waitingForDecision(threadId)) return 'decision';
    if (await this.hasPendingWake(ref)) return 'skipped';
    const noProgress = task.waitReason === DelegatedSilentTurnPolicy.WAIT_REASON;
    const seconds = noProgress ? this.remainingNoProgressSeconds(task) : ParkedTaskWakeAudit.RECOVERY_SECONDS;
    const parked = await this.ports.park(job.jobId, taskIndex,
      AgentWaitRequest.create(seconds, noProgress ? ParkedTaskWakeAudit.NO_PROGRESS_REASON : ParkedTaskWakeAudit.RECOVERY_REASON));
    // The task resumed (or settled, or already gained a wait row) after the snapshot was taken: nothing to wake.
    if (!parked) return 'skipped';
    this.ports.warn(`[ParkedTaskWakeAudit] ${ job.jobId }#${ taskIndex } was parked with no wake source after restart; scheduled a wake in ${ Math.round(seconds) }s`);
    return 'woken';
  }

  private async hasPendingWake(ref: ParkedTaskRef): Promise<boolean> {
    if (!this.ports.hasPendingWake || !ref.threadId) return false;
    return Boolean(await this.ports.hasPendingWake(ref));
  }

  private computeJobDepths(jobs: readonly AgentJob[]): Map<string, number> {
    const threadToJob = new Map<string, AgentJob>();
    const jobById = new Map<string, AgentJob>();
    for (const job of jobs) {
      jobById.set(job.jobId, job);
      for (const task of job.tasks ?? []) {
        if (task?.threadId) threadToJob.set(task.threadId, job);
      }
    }
    const depths = new Map<string, number>();
    for (const job of jobs) {
      let depth = 0;
      let current: AgentJob | undefined = job;
      const visited = new Set<string>([job.jobId]);
      while (depth < ParkedTaskWakeAudit.MAX_TREE_DEPTH && current) {
        const parent: AgentJob | undefined = (current.parentThreadId ? threadToJob.get(current.parentThreadId) : undefined)
          ?? (current.parentJobId ? jobById.get(current.parentJobId) : undefined);
        if (!parent || visited.has(parent.jobId)) break;
        visited.add(parent.jobId);
        depth += 1;
        current = parent;
      }
      depths.set(job.jobId, depth);
    }
    return depths;
  }

  private hasWakingDescendant(threadId: string, jobs: readonly AgentJob[], wakingThreads: ReadonlySet<string>): boolean {
    if (wakingThreads.size === 0) return false;
    const visited = new Set<string>([threadId]);
    let frontier = [threadId];
    for (let depth = 0; depth < ParkedTaskWakeAudit.MAX_TREE_DEPTH && frontier.length > 0; depth++) {
      const parents = new Set(frontier);
      frontier = [];
      for (const job of jobs) {
        if (!job.parentThreadId || !parents.has(job.parentThreadId)) continue;
        for (const task of job.tasks ?? []) {
          if (!task?.threadId) continue;
          if (wakingThreads.has(task.threadId)) return true;
          if (!visited.has(task.threadId)) {
            visited.add(task.threadId);
            frontier.push(task.threadId);
          }
        }
      }
    }
    return false;
  }

  /** The rest of the 45-minute no_progress deadline, measured from when the park alerted its manager. */
  private remainingNoProgressSeconds(task: AgentJobTask): number {
    const parkedAt = typeof task.noProgressBlockerPostedAt === 'number' ? task.noProgressBlockerPostedAt : this.now();
    const remainingMs = parkedAt + NoProgressParkDeadline.DEFAULT_MS - this.now();
    return Math.max(ParkedTaskWakeAudit.RECOVERY_SECONDS, remainingMs / 1000);
  }

  private isParkedOpen(task: AgentJobTask | undefined): task is AgentJobTask {
    return task?.status === 'parked' && task.returnedAt === undefined && !task.completion;
  }

  private describe(error: unknown): string { return (error as Error)?.message || String(error) }
}
