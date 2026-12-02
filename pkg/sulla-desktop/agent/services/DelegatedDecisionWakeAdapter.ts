// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import type { AgentJobMessagingRepository } from '../app/Repositories/AgentJobMessagingRepository';
import type { DelegatedDecisionCustody } from '../database/models/AgentJobMessagingModel';
import type { AgentJob, AgentJobTask } from '../tools/agents/jobRegistry';
import type { HiddenWorkerResumeResult } from './HiddenAgentWakeRecovery';

export interface DelegatedDecisionWakeRequest {
  readonly mailId: string;
  readonly custody: DelegatedDecisionCustody;
  readonly taskStatus: 'running' | 'parked';
  readonly visibility: 'tab' | 'hidden';
  /**
   * Call under the receiver's run guard after readiness/rehydration and before
   * admitting the wake. Then match this custody against the rehydrated or
   * live receiver's job, slot, thread and generation at the point of use.
   * A false check means defer and let the next retry resolve current ownership.
   * Intake must still claim this exact mail ID and custody before exposing
   * any answer text.
   */
  canDispatch(): Promise<boolean>;
}

type DecisionMail = Pick<AgentJobMessagingRepository, 'decisionMessageState' | 'pendingDecisionMessageIds'>;
type Dispatch = (request: DelegatedDecisionWakeRequest) => Promise<HiddenWorkerResumeResult>;

/**
 * A best-effort, metadata-only wake. The private mailbox is the source of
 * truth; a wake receipt neither claims mail nor implies delivery to a model.
 */
export class DelegatedDecisionWakeAdapter {
  private readonly inFlight = new Map<string, Promise<HiddenWorkerResumeResult>>();

  constructor(
    private readonly mail: DecisionMail,
    private readonly readJob: (jobId: string) => Promise<AgentJob | undefined>,
    private readonly dispatch: Dispatch,
  ) {}

  static receiverVisibility(job: AgentJob, task: AgentJobTask): 'tab' | 'hidden' {
    // Promotion opens the same thread; it does not rewrite declared visibility.
    return task.promotedToTab === true || (task.visibility ?? job.visibility) === 'tab' ? 'tab' : 'hidden';
  }

  /**
   * Post-commit: call from LateDecisionAnswerHandler.handleJobAnswer's durable
   * settlement successor, only for a committed pending receipt. Do not await a
   * worker turn on the decision write queue.
   */
  wake(mailId: string, original: DelegatedDecisionCustody): Promise<HiddenWorkerResumeResult> {
    const custody = Object.freeze({ ...original });
    const key = JSON.stringify([mailId, custody.jobId, custody.taskIndex, custody.threadId, custody.generation]);
    const prior = this.inFlight.get(key);
    if (prior) return prior;
    const attempt = this.tryWake(mailId, custody)
      .catch((): HiddenWorkerResumeResult => 'deferred')
      .finally(() => this.inFlight.delete(key));
    this.inFlight.set(key, attempt);
    return attempt;
  }

  /**
   * Startup: BackendGraphWebSocketService.recoverRuntimeWork, alongside
   * retryDecisionAnswers and before interrupted-job dispatch; use the same
   * path on runtime retries. The caller supplies original stored custodies,
   * not reconstructed targets from current task slots. Retry discovery if
   * it rejects; retain 'deferred' attempts for a later pass.
   */
  async replay(custody: DelegatedDecisionCustody): Promise<HiddenWorkerResumeResult[]> {
    const original = Object.freeze({ ...custody });
    const ids = await this.mail.pendingDecisionMessageIds(original);
    const results: HiddenWorkerResumeResult[] = [];
    for (const id of ids) results.push(await this.wake(id, original));
    return results;
  }

  private async tryWake(mailId: string, custody: DelegatedDecisionCustody): Promise<HiddenWorkerResumeResult> {
    // Check pending before resolving a receiver, and again after asynchronous
    // receiver reads. The durable state query also checks exact open custody.
    if (await this.mail.decisionMessageState(mailId, custody) !== 'pending') return 'stale';
    const job = await this.readJob(custody.jobId);
    if (!job || !this.owns(job, custody)) return 'stale';
    const task = job.tasks[custody.taskIndex];
    const { status: taskStatus } = task;
    if (taskStatus !== 'running' && taskStatus !== 'parked') return 'deferred';
    const visibility = DelegatedDecisionWakeAdapter.receiverVisibility(job, task);
    const canDispatch = async() => {
      const current = await this.readJob(custody.jobId);
      return Boolean(current && this.owns(current, custody)
        && current.tasks[custody.taskIndex].status === taskStatus
        && DelegatedDecisionWakeAdapter.receiverVisibility(current, current.tasks[custody.taskIndex]) === visibility
        && await this.mail.decisionMessageState(mailId, custody) === 'pending');
    };
    if (!await canDispatch()) return 'deferred';

    // The backend port uses ParkedAgentRehydrator for dormant turns and the
    // exact live receiver otherwise. Do not reuse sendJobMessage or its
    // slot-keyed wait cancellation: a replacement can own that timer now.
    return this.dispatch({ mailId, custody, taskStatus, visibility, canDispatch });
  }

  private owns(job: AgentJob, custody: DelegatedDecisionCustody): boolean {
    const task = job.tasks[custody.taskIndex];
    return job.jobId === custody.jobId && (job.status === 'running' || job.status === 'parked')
      && !!task && (task.status === 'running' || task.status === 'parked' || task.status === 'queued') && task.returnedAt == null
      && task.threadId === custody.threadId && (task.generation ?? 1) === custody.generation;
  }
}
