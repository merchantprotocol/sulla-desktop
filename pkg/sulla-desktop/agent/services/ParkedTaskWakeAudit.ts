// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import type { AgentTaskWaitState } from '../app/Repositories/AgentTaskWaitRepository';
import type { AgentJob, AgentJobTask } from '../tools/agents/jobRegistry';
import { AgentWaitRequest } from './AgentWaitRequest';
import { DelegatedSilentTurnPolicy } from './DelegatedSilentTurnPolicy';
import { NoProgressParkDeadline } from './NoProgressParkDeadline';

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
   * Compare-and-set: schedules a durable timed wait only while the task is still
   * parked and open on its latest state. False when it already resumed or settled.
   */
  park(jobId: string, taskIndex: number, request: AgentWaitRequest): Promise<boolean>;
  /** Compare-and-set: writes the wakeAt/waitReason mirror only while the task is still parked and open. */
  restoreMirror(jobId: string, taskIndex: number, wakeAt: number, waitReason: string): Promise<boolean>;
  warn(message: string): void;
}

export type ParkedTaskWakeVerdict = 'timer' | 'timer_mirror_restored' | 'children' | 'decision' | 'woken' | 'skipped';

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
 * compare-and-set on the task's latest state, and a task that resumed in the
 * meantime is skipped. A wait row that is 'claimed' is being delivered right
 * now and is left alone. Tab jobs are skipped like the rest of recovery.
 */
export class ParkedTaskWakeAudit {
  static readonly RECOVERY_SECONDS = 60;
  static readonly RECOVERY_REASON = 'Restart recovery: nothing below you is still running and no wait timer survived the restart. '
    + 'Read your children\'s results (agents/check_agent_jobs), then continue or return your result.';
  static readonly NO_PROGRESS_REASON = 'Restart recovery: your no-progress park lost its safety deadline in the restart. '
    + 'Make progress with a tool call or return your result now.';

  constructor(private readonly ports: ParkedTaskWakeAuditPorts, private readonly now: () => number = Date.now) {}

  /** Audits every parked task once; never throws (one bad task never skips the rest). */
  async run(): Promise<Map<string, ParkedTaskWakeVerdict>> {
    const verdicts = new Map<string, ParkedTaskWakeVerdict>();
    let jobs: AgentJob[] = [];
    try { jobs = await this.ports.liveJobs() } catch (error) { this.ports.warn(`[ParkedTaskWakeAudit] could not list live jobs: ${ this.describe(error) }`); return verdicts }
    for (const job of jobs) {
      if (job.visibility === 'tab') continue;
      for (const [taskIndex, task] of (job.tasks ?? []).entries()) {
        if (!this.isParkedOpen(task)) continue;
        try {
          verdicts.set(`${ job.jobId }#${ taskIndex }`, await this.audit(job.jobId, taskIndex, task));
        } catch (error) {
          verdicts.set(`${ job.jobId }#${ taskIndex }`, 'skipped');
          this.ports.warn(`[ParkedTaskWakeAudit] ${ job.jobId }#${ taskIndex } audit failed: ${ this.describe(error) }`);
        }
      }
    }
    return verdicts;
  }

  private async audit(jobId: string, taskIndex: number, task: AgentJobTask): Promise<ParkedTaskWakeVerdict> {
    const wait = await this.ports.pendingWait(jobId, taskIndex);
    if (wait) {
      // A claimed row is being delivered right now: never rewrite the mirror from it or schedule another wake.
      if (wait.state === 'claimed' || task.wakeAt === wait.wakeAt.getTime()) return 'timer';
      const restored = await this.ports.restoreMirror(jobId, taskIndex, wait.wakeAt.getTime(), wait.reason);
      return restored ? 'timer_mirror_restored' : 'skipped';
    }
    const threadId = task.threadId ?? '';
    if (!threadId) return 'skipped';
    if (await this.ports.openDescendants(threadId) > 0) return 'children';
    if (await this.ports.waitingForDecision(threadId)) return 'decision';
    const noProgress = task.waitReason === DelegatedSilentTurnPolicy.WAIT_REASON;
    const seconds = noProgress ? this.remainingNoProgressSeconds(task) : ParkedTaskWakeAudit.RECOVERY_SECONDS;
    const parked = await this.ports.park(jobId, taskIndex,
      AgentWaitRequest.create(seconds, noProgress ? ParkedTaskWakeAudit.NO_PROGRESS_REASON : ParkedTaskWakeAudit.RECOVERY_REASON));
    // The task resumed (or settled) after the snapshot was taken: nothing to wake.
    if (!parked) return 'skipped';
    this.ports.warn(`[ParkedTaskWakeAudit] ${ jobId }#${ taskIndex } was parked with no wake source after restart; scheduled a wake in ${ Math.round(seconds) }s`);
    return 'woken';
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
