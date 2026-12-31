// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Praxeic Inc.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { emitSubAgentExchange } from './jobExchange';
import { BaseTool, ToolResponse } from '../base';
import { agentJobProvider } from '../../app/Providers/AgentJobServiceProvider';
import { authorizeJobStop, getJob, stopJobCascade, stopJobTask } from './jobRegistry';
import { StrandedTaskPolicy } from '../../app/Services/StrandedTaskPolicy';
import { resolveAgentIdentity } from '../../utils/agentIdentity';
import { safeFinishDelegationByRef } from '../../database/models/AgentDelegationModel';
import { StopPrincipal, type StopPrincipalValue } from '../../app/ValueObjects/StopPrincipal';
import type { AgentJob } from './jobRegistry';
import type { AgentJobService } from '../../app/Services/AgentJobService';
import type { AgentJobRemoteLinkRepository } from '../../app/Repositories/AgentJobRemoteLinkRepository';
import { RemoteMirrorAbortScope } from '../../app/Services/remoteJobs/RemoteMirrorAbortScope';
import type { JobRuntimeRegistry } from '../../app/Services/JobRuntimeRegistry';
import { MacLinkPort } from '../../app/Services/remoteJobs/MacLinkPort';

export interface StopAgentJobOptions { taskIndex?: number; mode?: 'hard' | 'wrap_up'; gracePeriodSeconds?: number }

interface RemoteStopPlan {
  jobIds: string[];
  taskTargets: Set<string>;
  remoteTaskTargets: Set<string>;
  taskIndex?: number;
}

/** Queues remote stops only after the local stop has committed. */
class RemoteStopFollowThrough {
  constructor(
    private readonly jobs: Pick<AgentJobService, 'getJob'>,
    private readonly cascades: { cascadeJobs(jobId: string): Promise<AgentJob[]> },
    private readonly links: Pick<AgentJobRemoteLinkRepository, 'listForJobs' | 'findByLocalTask' | 'recordStopSent'>,
    private readonly runtime: Pick<JobRuntimeRegistry, 'abortScopes'>,
    private readonly startRemoteJobs: () => Promise<void>,
  ) {}

  async capture(jobId: string, taskIndex: number | undefined, initialJob: AgentJob | undefined): Promise<RemoteStopPlan> {
    let jobIds = [jobId];
    if (taskIndex === undefined) {
      try { jobIds = (await this.cascades.cascadeJobs(jobId)).map(job => job.jobId) }
      catch { console.warn('[stop_agent_job] Could not enumerate descendants before local stop; cancellation will still proceed.'); }
    }
    if (!jobIds.includes(jobId)) jobIds.unshift(jobId);
    const taskTargets = new Set<string>();
    const remoteTaskTargets = new Set<string>();
    for (const currentJobId of jobIds) {
      const current = currentJobId === jobId ? initialJob : await this.jobs.getJob(currentJobId).catch(() => undefined);
      if (!current) continue;
      for (let index = 0; index < current.tasks.length; index++) {
        if (taskIndex !== undefined && (currentJobId !== jobId || index !== taskIndex)) continue;
        const task = current.tasks[index];
        if (!['queued', 'running', 'parked'].includes(task.status)) continue;
        const key = this.key(currentJobId, index);
        taskTargets.add(key);
        if (task.remote) remoteTaskTargets.add(key);
      }
    }
    return { jobIds, taskTargets, remoteTaskTargets, taskIndex };
  }

  async queue(plan: RemoteStopPlan): Promise<string | undefined> {
    let jobIds = [...plan.jobIds];
    if (plan.taskIndex === undefined) {
      try { jobIds = [...new Set([...jobIds, ...(await this.cascades.cascadeJobs(jobIds[0]).then(jobs => jobs.map(job => job.jobId)))])] }
      catch { /* The pre-stop snapshot still covers every descendant it could read. */ }
    }
    let linkRows: Awaited<ReturnType<AgentJobRemoteLinkRepository['listForJobs']>>;
    let linkReadWarning: string | undefined;
    try { linkRows = await this.links.listForJobs(jobIds) }
    catch {
      linkRows = [];
      if (plan.remoteTaskTargets.size) linkReadWarning = 'The local stop succeeded, but remote-link lookup failed; the remote stop could not be confirmed.';
    }
    const mirrorLinks = linkRows.filter(link => link.role === 'mirror' && (plan.taskIndex === undefined
      ? jobIds.includes(link.localJobId)
      : plan.taskTargets.has(this.key(link.localJobId, link.localTaskIndex))));
    if (!mirrorLinks.length && !plan.remoteTaskTargets.size) return linkReadWarning;

    let startupWarning: string | undefined;
    try { await this.startRemoteJobs() }
    catch { startupWarning = 'Paired-device recovery did not start; the stop intent is being persisted directly for rehydrate to resend.'; }

    const linkedTargets = new Set(mirrorLinks.map(link => this.key(link.localJobId, link.localTaskIndex)));
    const warnings = [linkReadWarning, startupWarning];
    for (const key of plan.remoteTaskTargets) {
      if (!linkedTargets.has(key)) warnings.push(`Remote task ${ key.replace('\u0000', '#') } has no persisted mirror link.`);
    }
    for (const link of mirrorLinks) {
      const current = this.runtime.abortScopes.get(link.localJobId);
      const scope = current instanceof RemoteMirrorAbortScope ? current : new RemoteMirrorAbortScope(
        link.localJobId, link.localTaskIndex, this.links, () => MacLinkPort.instance(),
      );
      if (!(current instanceof RemoteMirrorAbortScope)) this.runtime.abortScopes.set(link.localJobId, scope);
      try { await scope.requestStop(plan.taskIndex === undefined ? undefined : link.localTaskIndex) }
      catch {
        const persisted = await this.links.findByLocalTask(link.localJobId, link.localTaskIndex).catch(() => undefined);
        if (persisted?.stopId && persisted.stopSentAt && !persisted.stopReceipt) {
          warnings.push(`Remote stop for ${ link.localJobId }#${ link.localTaskIndex } was persisted and will be retried.`);
        } else {
          warnings.push(`Remote stop for ${ link.localJobId }#${ link.localTaskIndex } could not be persisted.`);
        }
      }
    }
    const uniqueWarnings = [...new Set(warnings.filter((warning): warning is string => Boolean(warning)))];
    return uniqueWarnings.length ? uniqueWarnings.join(' ') : undefined;
  }

  private key(jobId: string, taskIndex: number): string { return `${ jobId }\u0000${ taskIndex }`; }
}
export async function stopAgentJob(jobId: string, principal: StopPrincipalValue | undefined, reason = 'agent request (no reason given)', options: StopAgentJobOptions = {}): Promise<ToolResponse> {
  if (!jobId) {
    return {
      successBoolean: false,
      responseString: 'jobId is required (the id returned by an async spawn_agent call).',
    };
  }

  if (!principal) return { successBoolean: false, responseString: 'Cannot stop job: cannot verify caller.' };
  const job = await getJob(jobId);
  const taskIndex = options.taskIndex;
  if (taskIndex !== undefined && (!Number.isInteger(taskIndex) || taskIndex < 0)) return { successBoolean: false, responseString: 'taskIndex must be a non-negative integer.' };
  if (options.mode === 'wrap_up') {
    const authorization = await authorizeJobStop(jobId, principal);
    if (authorization === 'forbidden') return { successBoolean: false, responseString: `Cannot stop job "${ jobId }": it is owned by ${ job?.parentAgentId ?? job?.parentChannel ?? 'another agent' }.` };
    if (authorization === 'not-found') return { successBoolean: false, responseString: `Job "${ jobId }" not found.` };
    const targets = taskIndex === undefined ? (job?.tasks ?? []).map((_, index) => index) : [taskIndex];
    const stoppedBy = StopPrincipal.attribution(principal);
    const who = stoppedBy === 'human' ? 'human' : 'agentId' in stoppedBy ? stoppedBy.agentId : stoppedBy.system;
    const message = `[Stop requested by ${ who }] Finish your current step and return your contract now with what you have`;
    const graceSeconds = Math.max(1, options.gracePeriodSeconds ?? 120);
    const receipts = await agentJobProvider.wrapUp.request(jobId, targets, principal, reason, graceSeconds, message);
    const queued = receipts.filter(receipt => receipt.delivery === 'queued').length;
    const delivered = receipts.filter(receipt => receipt.delivery === 'delivered').length;
    const notQueued = receipts.filter(receipt => receipt.delivery === 'not-queued').length;
    return {
      successBoolean: receipts.length > 0 && notQueued === 0,
      responseString: JSON.stringify({
        jobId,
        taskReceipts: receipts,
        gracePeriodSeconds: graceSeconds,
        message: queued > 0
          ? 'Message queued; the grace period starts only after the worker consumes it in a model call.'
          : delivered > 0
            ? 'Message consumed; the grace period has started.'
            : notQueued > 0 ? 'Wrap-up message was not queued, so no grace timer was started.' : 'No tasks were targeted.',
      }, null, 2),
    };
  }
  const remoteStops = new RemoteStopFollowThrough(
    agentJobProvider.service,
    agentJobProvider.jobs,
    agentJobProvider.remoteJobLinks,
    agentJobProvider.runtime,
    () => agentJobProvider.startRemoteJobs(),
  );
  const remoteStopPlan = await remoteStops.capture(jobId, taskIndex, job);
  const outcome = taskIndex === undefined
    ? await stopJobCascade(jobId, principal, reason)
    : await stopJobTask(jobId, taskIndex, principal, reason);

  switch (outcome) {
  case 'stopped': {
    const remoteStopWarning = await remoteStops.queue(remoteStopPlan);
    // A tab child runs as a desktop chat, not under the job's abort signal:
    // stop its live turn directly and close its delegation record.
    if (job?.visibility === 'tab') {
      const { stopAgentTab } = await import('../../services/AgentTabOpener');
      const threadId = job.tasks[0]?.threadId;
      if (threadId) await stopAgentTab(threadId, `The parent agent stopped job ${ jobId }. This tab no longer reports back.`);
      await safeFinishDelegationByRef(jobId, { outcome: 'failed', detail: 'stopped by parent' });
    }
    if (job) {
      // Close the stopped task tabs (thread kept) and free the job's foreground lease.
      const { AgentChatTabCloser } = await import('../../services/AgentChatTabCloser');
      const closer = new AgentChatTabCloser();
      if (taskIndex === undefined) closer.closeJob(job, 'stopped');
      else closer.closeTask(job, taskIndex, 'stopped');
    }
    const killedByHuman = principal.kind === 'human';
    await Promise.all((job?.tasks ?? []).map((task, currentTaskIndex) => taskIndex !== undefined && currentTaskIndex !== taskIndex ? Promise.resolve() : emitSubAgentExchange(
      job?.parentChannel, job?.parentThreadId, {
        direction: 'from_agent', agentId: task.agentId, label: task.label,
        summary: killedByHuman ? `${ task.label } was killed by human` : `${ task.label } was stopped`,
        detail: killedByHuman ? 'Killed by human. Its result will not be delivered.' : `Stop requested for job ${ jobId } before the sub-agent finished.`,
        status: 'stopped', jobId, taskIndex: currentTaskIndex, conversationId: task.threadId,
      },
    )));
    return {
      successBoolean: true,
      responseString: `Stop requested for job "${ jobId }"${ taskIndex === undefined ? '' : ` task ${ taskIndex }`}. The targeted sub-agent(s) will unwind at their next step.${ remoteStopWarning ? ` Warning: ${ remoteStopWarning }` : '' }`,
    };
  }
  case 'forbidden':
    return { successBoolean: false, responseString: `Cannot stop job "${ jobId }": it is owned by ${ job?.parentAgentId ?? job?.parentChannel ?? 'another agent' }. Only its owner, an ancestor, or the human can stop it.` };
  case 'already-finished': {
    const targetedTask = taskIndex !== undefined ? job?.tasks[taskIndex] : undefined;
    const targetedStranded = Boolean(job && (taskIndex === undefined
      ? StrandedTaskPolicy.isStrandedJob(job)
      : targetedTask && (StrandedTaskPolicy.isStrandedTask(job, targetedTask) || StrandedTaskPolicy.isStoppedStrandedTask(job, targetedTask))));
    if (job && targetedStranded) {
      const authorization = await authorizeJobStop(jobId, principal);
      if (authorization === 'forbidden') {
        return { successBoolean: false, responseString: `Cannot stop job "${ jobId }": it is owned by ${ job.parentAgentId ?? job.parentChannel ?? 'another agent' }. Only its owner, an ancestor, or the human can stop it.` };
      }
      return {
        successBoolean: true,
        responseString: `Stranded job "${ jobId }"${ taskIndex === undefined ? '' : ` task ${ taskIndex }` } is already stopped.`,
      };
    }
    return {
      successBoolean: false,
      responseString: `Job "${ jobId }" is not running (already completed, failed, or stopped). Nothing to cancel.`,
    };
  }
  case 'not-found':
  default:
    return {
      successBoolean: false,
      responseString: `Job "${ jobId }" not found. It may have already settled and been cleaned up (jobs are pruned 1 hour after finishing).`,
    };
  }
}

/**
 * Kill switch for delegated jobs from spawn_agent, hidden or tab.
 * Fires the job's AbortController, which is threaded into every sub-agent that
 * job spawned via `metadata.options.abort` — the same signal the user's stop
 * button uses — so the sub-agent graphs unwind cooperatively.
 *
 * Cooperative, not preemptive: a sub-agent blocked inside an in-flight LLM or
 * tool call finishes that call first, then sees the aborted signal on its next
 * step and stops. There is no forced process kill (jobs run in-process, not as
 * child processes).
 */
export class StopAgentJobWorker extends BaseTool {
  name = '';
  description = '';

  protected async _validatedCall(input: any): Promise<ToolResponse> {
    const metadata = this.state?.metadata;
    const caller = StopPrincipal.agent(metadata && (resolveAgentIdentity(metadata) || metadata.routedAgentId), metadata?.threadId);
    return stopAgentJob(typeof input.jobId === 'string' ? input.jobId : '', caller, typeof input.reason === 'string' && input.reason.trim() ? input.reason.trim() : 'agent request (no reason given)', {
      taskIndex: input.taskIndex === undefined ? undefined : Number(input.taskIndex),
      mode: input.mode === 'wrap_up' ? 'wrap_up' : 'hard',
      gracePeriodSeconds: input.gracePeriodSeconds === undefined ? undefined : Number(input.gracePeriodSeconds),
    });
  }
}
