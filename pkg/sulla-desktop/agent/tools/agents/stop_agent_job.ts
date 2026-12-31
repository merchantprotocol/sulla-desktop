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

export interface StopAgentJobOptions { taskIndex?: number; mode?: 'hard' | 'wrap_up'; gracePeriodSeconds?: number }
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
  try {
    // Ensure persisted mirror abort scopes are restored before a cascade or
    // task stop mutates local status; otherwise a very early post-restart stop
    // could settle the mirror without ever queuing the remote stop.
    await agentJobProvider.startRemoteJobs();
  } catch (error) {
    return { successBoolean: false, responseString: `Cannot safely stop job while paired-Mac job recovery is unavailable: ${(error as Error).message}` };
  }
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
  const outcome = taskIndex === undefined
    ? await stopJobCascade(jobId, principal, reason)
    : await stopJobTask(jobId, taskIndex, principal, reason);

  switch (outcome) {
  case 'stopped':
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
      responseString: `Stop requested for job "${ jobId }"${ taskIndex === undefined ? '' : ` task ${ taskIndex }`}. The targeted sub-agent(s) will unwind at their next step.`,
    };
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
