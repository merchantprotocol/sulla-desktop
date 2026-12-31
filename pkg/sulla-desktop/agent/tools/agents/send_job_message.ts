// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Praxeic Inc.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { AgentJobMessagingModel } from '../../database/models/AgentJobMessagingModel';
import { PendingReturnedTaskMessage } from '../../app/Services/PendingReturnedTaskMessage';
import type { AgentJobMessageKind } from '../../database/models/AgentJobMessagingModel';
import { agentJobProvider } from '../../app/Providers/AgentJobServiceProvider';
import { injectSteer } from '../../utils/steerChannel';
import { BaseTool, ToolInputValidationError, ToolResponse } from '../base';
import { getJob } from './jobRegistry';

type MessageWakeOutcome = {
  taskIndex: number;
  disposition: 'woken_now' | 'running_next_step' | 'could_not_wake';
  queued: boolean;
  reason?: string;
};

class SendJobMessageReplyPresenter {
  render(outcomes: MessageWakeOutcome[]): string {
    return outcomes.map(outcome => {
      if (outcome.disposition === 'woken_now') {
        return outcome.reason
          ? `Task ${ outcome.taskIndex }: Woken now. ${ outcome.reason }`
          : `Task ${ outcome.taskIndex }: Woken now; a turn was dispatched. The message is queued for provider-boundary delivery.`;
      }
      if (outcome.disposition === 'running_next_step') {
        return `Task ${ outcome.taskIndex }: Already working;${ outcome.reason ? ` ${ outcome.reason }` : ' the message is queued for its next model step.' }`;
      }
      const reason = outcome.reason?.replace(/[.!?]+$/, '') || 'no wake route was available';
      return `Task ${ outcome.taskIndex }: Could not be woken: ${ reason }. ${ outcome.queued ? 'The message was durably queued.' : 'No message was queued.' }`;
    }).join('\n');
  }

  unavailable(jobId: string, taskIndex: number | undefined, reason: string): ToolResponse {
    if (taskIndex === undefined || !Number.isFinite(taskIndex) || !Number.isInteger(taskIndex) || taskIndex < 0) {
      return {
        successBoolean: false,
        result: { jobId, outcomes: [] },
        responseString: `Could not deliver to job "${ jobId }": ${ reason }. No message was queued.`,
      };
    }
    const outcome: MessageWakeOutcome = { taskIndex, disposition: 'could_not_wake', queued: false, reason };
    return {
      successBoolean: false,
      result: { jobId, outcomes: [outcome] },
      responseString: this.render([outcome]),
    };
  }

  nonblocking(jobId: string, queuedTasks: number[], routingNotes: string[]): string {
    const tasks = queuedTasks.length ? `task${ queuedTasks.length === 1 ? '' : 's' } ${ queuedTasks.join(', ') }` : `job "${ jobId }"`;
    return `Message durably queued for ${ tasks }. Wake outcomes were not awaited.${ routingNotes.length ? ` ${ routingNotes.join(' ') }` : '' }`;
  }
}

/**
 * Persist a message for one or all open tasks of a job and deliver it.
 * Hidden children get it live (steer) or at their next model call. A tab
 * child is a desktop chat: the message steers its live turn, or starts a turn
 * when it is idle, through the same inject path the old message_tab used.
 */
export async function sendJobMessage(input: {
  jobId: string;
  taskIndex?: number;
  message: string;
  /** Optional transport id for exactly-once ingestion of remote messages. */
  messageId?: string;
  waitForWake?: boolean;
  messageKind?: 'decision';
  reviewItems?: string[];
  closeReviewItems?: Array<{ id: string; status: 'wont_fix'; reason: string }>;
  onQueued?: (message: { id: string; taskIndex: number; threadId: string }) => void | Promise<void>;
}): Promise<ToolResponse> {
  const { jobId, taskIndex, message } = input;
  const reply = new SendJobMessageReplyPresenter();
  if (!jobId || !message) {
    return { successBoolean: false, responseString: 'jobId and a non-empty message are required.' };
  }
  if (taskIndex !== undefined && (!Number.isFinite(taskIndex) || !Number.isInteger(taskIndex) || taskIndex < 0)) {
    return reply.unavailable(jobId, taskIndex, 'taskIndex must be a finite non-negative integer');
  }
  if (input.messageId !== undefined && (!input.messageId.trim() || input.messageId.length > 512)) {
    return reply.unavailable(jobId, taskIndex, 'messageId must be a non-empty string of at most 512 characters');
  }

  const returnedJob = await agentJobProvider.jobs.job(jobId);
  if (!returnedJob) return reply.unavailable(jobId, taskIndex, 'the job was not found');
  const pendingTaskMessage = new PendingReturnedTaskMessage();
  let targets = await AgentJobMessagingModel.targetsForJob(jobId, taskIndex);
  const deliveredReturns = targets.filter(target => pendingTaskMessage.alreadyDelivered(returnedJob.tasks[target.taskIndex], returnedJob));
  if (taskIndex !== undefined && deliveredReturns.length) {
    return reply.unavailable(jobId, taskIndex, pendingTaskMessage.alreadyDelivered(returnedJob.tasks[taskIndex], returnedJob)!);
  }
  targets = targets.filter(target => !pendingTaskMessage.alreadyDelivered(returnedJob.tasks[target.taskIndex], returnedJob));
  if (targets.length === 0) {
    const pendingReturnedTask = returnedJob?.tasks.find((task, index) =>
      (taskIndex === undefined || taskIndex === index) && pendingTaskMessage.forTask(task));
    const pendingMessage = pendingReturnedTask && pendingTaskMessage.forTask(pendingReturnedTask);
    if (pendingMessage) {
      const pendingIndex = returnedJob.tasks.indexOf(pendingReturnedTask!);
      return reply.unavailable(jobId, pendingIndex, pendingMessage);
    }
    if (taskIndex !== undefined) {
      const task = returnedJob.tasks[taskIndex];
      if (!task) return reply.unavailable(jobId, taskIndex, `no task exists at index ${ taskIndex }`);
      const status = String(task.status ?? 'unknown');
      const deliveredReturn = pendingTaskMessage.alreadyDelivered(task, returnedJob);
      const reason = status === 'stopped' || returnedJob.status === 'stopped'
        ? 'the task or job was stopped'
        : deliveredReturn
          ? deliveredReturn
        : task.returnedAt || task.finishedAt || ['completed', 'done', 'failed'].includes(status)
          ? 'the task has already finished'
          : `the task is ${ status } and is not open for messages`;
      return reply.unavailable(jobId, taskIndex, reason);
    }
    if (returnedJob.tasks.some(task => pendingTaskMessage.alreadyDelivered(task, returnedJob))) {
      return reply.unavailable(jobId, undefined, 'all targeted tasks already returned; launch a follow-up with followUpOf');
    }
    const jobStatus = String(returnedJob.status ?? 'unknown');
    const reason = jobStatus === 'stopped'
      ? 'the job was stopped'
      : ['completed', 'done', 'failed'].includes(jobStatus)
        ? `the job has already ${ jobStatus === 'failed' ? 'failed' : 'finished' }`
        : 'the job has no queued or running tasks';
    return reply.unavailable(jobId, undefined, reason);
  }
  if (targets.some(target => !['running', 'parked'].includes(target.jobStatus))) {
    const target = targets.find(entry => !['running', 'parked'].includes(entry.jobStatus))!;
    const reason = target.jobStatus === 'stopped' ? 'the job was stopped' : `the job is ${ target.jobStatus }`;
    return reply.unavailable(jobId, target.taskIndex, reason);
  }

  const reviewIds: string[] = [];
  const reviewIdsByTask: Record<number, string[]> = {};
  const closedReviewIds = new Set<string>();
  const reviewMessageByTask = new Map<number, string>();
  for (const target of targets) {
    for (const close of input.closeReviewItems ?? []) {
      if (!close.id || !close.reason?.trim()) return { successBoolean: false, responseString: 'Manager wont_fix closure requires an item id and non-empty reason.' };
      const open = await agentJobProvider.reviewItems.itemsForTask(jobId, target.taskIndex, true);
      if (open.some(item => item.id === close.id)) {
        await agentJobProvider.reviewItems.close(jobId, target.taskIndex, close.id, 'wont_fix', undefined, close.reason.trim(), 'manager');
        closedReviewIds.add(close.id);
      }
    }
    const texts = input.reviewItems ?? [];
    if (texts.length) {
      const ids = await agentJobProvider.reviewItems.createForTask(jobId, target.taskIndex, texts);
      reviewIds.push(...ids);
      reviewIdsByTask[target.taskIndex] = ids;
      const reviewText = ids.map((id, index) => `${id}: ${texts[index]}`).join('\n');
      reviewMessageByTask.set(target.taskIndex, `${message}\n\nTracked review items (close each one):\n${reviewText}\nAcknowledge each in your next report_progress; close with fixed + commit sha or wont_fix + reason.`);
    }
  }
  const unknownClose = (input.closeReviewItems ?? []).find(item => !closedReviewIds.has(item.id));
  if (unknownClose) return { successBoolean: false, responseString: `Unknown review item "${unknownClose.id}". Valid open ids: ${(await Promise.all(targets.map(target => agentJobProvider.reviewItems.itemsForTask(jobId, target.taskIndex, true)))).flat().map(item => item.id).join(', ') || '(none)'}.` };

  const job = await getJob(jobId);
  const messageKind: AgentJobMessageKind = input.messageKind ?? 'orchestrator';
  const queued = await Promise.all(targets.map(async(target) => ({
    target,
    record: await AgentJobMessagingModel.queueMessage(target, reviewMessageByTask.get(target.taskIndex) ?? message, messageKind,
      input.messageId ? (targets.length === 1 ? input.messageId : `${ input.messageId }:${ target.taskIndex }`) : undefined),
  })));
  for (const { target, record } of queued) {
    try { await input.onQueued?.({ id: record.id, taskIndex: target.taskIndex, threadId: target.threadId ?? '' }) }
    catch (error) { console.warn(`[send_job_message] queued-message observer failed for ${ jobId }:`, (error as Error).message) }
  }
  const outcomes: MessageWakeOutcome[] = [];
  const routingNotes: string[] = deliveredReturns.length
    ? [`Skipped task${ deliveredReturns.length === 1 ? '' : 's' } ${ deliveredReturns.map(target => target.taskIndex).join(', ') }: already returned; launch a follow-up with followUpOf.`]
    : [];
  const nonblocking = input.waitForWake === false;

  for (const { target, record } of queued) {
    const remoteLink = await agentJobProvider.remoteJobLinks.findByLocalTask(jobId, target.taskIndex);
    if (remoteLink?.role === 'mirror') {
      try {
        // Startup normally warms this path; await it here too so an immediate
        // post-restart steer cannot race RemoteJobMirror rehydration.
        await agentJobProvider.startRemoteJobs();
        const mirror = agentJobProvider.remoteJobMirror;
        if (!mirror) throw new Error('paired device job transport is not initialized');
        await mirror.sendMessage(jobId, target.taskIndex, record, job?.parentAgentId ?? job?.parentChannel ?? 'orchestrator');
        outcomes.push({ taskIndex: target.taskIndex, disposition: 'running_next_step', queued: true, reason: 'durably queued for the paired device executor' });
      } catch (error) {
        const reason = (error as Error).message || 'the paired device route rejected the message';
        outcomes.push({ taskIndex: target.taskIndex, disposition: 'could_not_wake', queued: true, reason });
        routingNotes.push(`Task ${ target.taskIndex } remains queued locally; remote delivery failed: ${ reason }.`);
      }
      continue;
    }
    if (!target.threadId) {
      const outcome: MessageWakeOutcome = {
        taskIndex: target.taskIndex, disposition: 'could_not_wake', queued: true,
        reason: 'the task has no thread id to wake',
      };
      outcomes.push(outcome);
      routingNotes.push(`Task ${ target.taskIndex } has no thread id; its message remains queued without a wake target.`);
      continue;
    }
    const meta = {
      jobId,
      taskIndex:          target.taskIndex,
      jobMessageId:       record.id,
      jobMessageThreadId: target.threadId,
      jobMessageKind:     record.messageKind,
    };

    const { getBackendGraphWebSocketService } = await import('../../services/BackendGraphWebSocketService');
    const backend = getBackendGraphWebSocketService();
    // Queue first (above), then route a live parent through the shared
    // provider-boundary acknowledgement path. An accepted injection remains
    // queued until the provider includes it in a model call.
    if (target.taskStatus === 'parked') {
      // A real manager input supersedes the timed wait even when it is steered
      // into an already-live graph instead of using the parked dispatch path.
      const { agentWaitProvider } = await import('../../services/AgentWaitServices');
      try { await agentWaitProvider.cancel(jobId, target.taskIndex) }
      catch (error) { console.warn(`[send_job_message] parked wait cancellation failed for ${ jobId } task ${ target.taskIndex }:`, (error as Error).message) }
    }
    const liveRoute = backend.steerOrchestratorMessageForMessageIfBusy(job?.parentChannel ?? 'sulla-desktop', target.threadId, message, meta);
    if (liveRoute) {
      outcomes.push({ taskIndex: target.taskIndex, disposition: liveRoute.disposition, queued: true, ...(liveRoute.reason ? { reason: liveRoute.reason } : {}) });
      continue;
    }

    if (job?.visibility === 'tab') {
      const { messageAgentTab } = await import('../../services/AgentTabOpener');
      try {
        await messageAgentTab(target.threadId, job.tasks[target.taskIndex]?.agentId ?? '', message, meta);
      } catch (err) {
        console.warn(`[send_job_message] tab delivery failed for ${ jobId }:`, (err as Error).message);
        outcomes.push({ taskIndex: target.taskIndex, disposition: 'could_not_wake', queued: true, reason: 'the tab route could not be reached' });
        routingNotes.push(`Task ${ target.taskIndex } was queued, but its tab route could not be reached.`);
        continue;
      }
      outcomes.push(target.taskStatus === 'running'
        ? { taskIndex: target.taskIndex, disposition: 'running_next_step', queued: true }
        : { taskIndex: target.taskIndex, disposition: 'could_not_wake', queued: true, reason: 'the tab message was sent, but a parked turn did not confirm dispatch' });
      continue;
    }

    if (target.taskStatus === 'parked') {
      // The ack is written by dispatchToAgent itself, only once the woken
      // turn actually consumed this message (graph.execute succeeded) — the
      // same turnConsumedInput gate used for completion steers. Acking here
      // would mark it delivered even if the turn never ran (provider not
      // ready, launch error, abort), losing the message for good.
      //
      const wake = backend.wakeParkedAgentForMessage(job?.parentChannel ?? 'sulla-desktop', target.threadId, message, job?.tasks[target.taskIndex]?.agentId, meta);
      if (nonblocking) {
        // Decision routing only needs the message durably queued and the wake
        // triggered. Waiting here would hold the question write queue for the
        // entire parent turn (which may itself ask a question).
        void wake.then(result => {
          if (result.disposition === 'could_not_wake') console.warn(`[send_job_message] parked wake failed for ${ jobId } task ${ target.taskIndex }:`, result.reason);
        }).catch(err => console.warn(`[send_job_message] parked wake failed for ${ jobId } task ${ target.taskIndex }:`, (err as Error).message));
      } else {
        const result = await wake;
        outcomes.push({ taskIndex: target.taskIndex, disposition: result.disposition, queued: true, ...(result.reason ? { reason: result.reason } : {}) });
      }
      continue;
    }
    if (target.taskStatus === 'running') {
      const { GraphRegistry } = await import('../../services/GraphRegistry');
      const running = GraphRegistry.get(target.threadId);
      if (running) injectSteer(running.state as any, {
        role:    'user',
        content: record.messageKind === 'decision' || record.messageKind === 'decision-fyi' ? message : `[Message from orchestrator]\n${ message }`,
        metadata: {
          source:       'orchestrator_job_message',
          inputSource:  'system',
          ...meta,
        },
      } as any);
      outcomes.push({ taskIndex: target.taskIndex, disposition: 'running_next_step', queued: true });
      continue;
    }
    outcomes.push({ taskIndex: target.taskIndex, disposition: 'could_not_wake', queued: true, reason: 'the task is queued and has not started yet' });
    routingNotes.push(`Task ${ target.taskIndex } has not started; its message is queued for its first model step.`);
  }

  const result = {
    jobId,
    messageQueued: true,
    targetedTasks: queued.map(({ target }) => target.taskIndex),
    ...(nonblocking ? {} : { outcomes }),
    messageIdsByTask: queued.map(({ target, record }) => ({ taskIndex: target.taskIndex, id: record.id, threadId: target.threadId ?? '' })),
    ...(reviewIds.length ? { reviewItemIds: reviewIds, reviewItemIdsByTask: reviewIdsByTask } : {}),
  };
  return {
    successBoolean: true,
    result,
    responseString: nonblocking
      ? reply.nonblocking(jobId, result.targetedTasks, routingNotes)
      : [reply.render(outcomes), ...routingNotes].filter(Boolean).join('\n'),
  };
}

export class SendJobMessageWorker extends BaseTool {
  name = '';
  description = '';

  protected parseInput(raw: unknown): Record<string, unknown> {
    let source: any = raw;
    if (typeof source === 'string') {
      try { source = JSON.parse(source) }
      catch { return super.parseInput(raw) }
    }
    if (source && typeof source === 'object' && !Array.isArray(source)) {
      const nested = source.input;
      if (nested && typeof nested === 'object' && !Array.isArray(nested)) {
        const hasTopLevelSchemaFields = Object.keys(this.schemaDef).some(key => source[key] !== undefined);
        const hasNestedSchemaFields = Object.keys(this.schemaDef).some(key => nested[key] !== undefined);
        if (!hasTopLevelSchemaFields && hasNestedSchemaFields) source = nested;
      }
      if (Object.prototype.hasOwnProperty.call(source, 'taskIndex')
          && source.taskIndex !== undefined) {
        const value = source.taskIndex;
        if (typeof value !== 'number' || !Number.isFinite(value) || !Number.isInteger(value) || value < 0) {
          throw new ToolInputValidationError('Could not deliver: taskIndex must be a finite non-negative integer. No message was queued.');
        }
      }
    }
    return super.parseInput(raw);
  }

  protected async _validatedCall(input: any): Promise<ToolResponse> {
    return sendJobMessage({
      jobId:     String(input.jobId ?? '').trim(),
      message:   String(input.message ?? '').trim(),
      taskIndex: input.taskIndex === undefined ? undefined : input.taskIndex as number,
      reviewItems: Array.isArray(input.reviewItems) ? input.reviewItems.map(String) : undefined,
      closeReviewItems: Array.isArray(input.closeReviewItems) ? input.closeReviewItems : undefined,
    });
  }
}
