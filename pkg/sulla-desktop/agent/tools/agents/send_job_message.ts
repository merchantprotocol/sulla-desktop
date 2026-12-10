// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { AgentJobMessagingModel } from '../../database/models/AgentJobMessagingModel';
import { PendingReturnedTaskMessage } from '../../app/Services/PendingReturnedTaskMessage';
import type { AgentJobMessageKind } from '../../database/models/AgentJobMessagingModel';
import { agentJobProvider } from '../../app/Providers/AgentJobServiceProvider';
import { injectSteer } from '../../utils/steerChannel';
import { BaseTool, ToolResponse } from '../base';
import { getJob } from './jobRegistry';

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
  waitForWake?: boolean;
  messageKind?: 'decision';
  reviewItems?: string[];
  closeReviewItems?: Array<{ id: string; status: 'wont_fix'; reason: string }>;
  onQueued?: (message: { id: string; taskIndex: number; threadId: string }) => void | Promise<void>;
}): Promise<ToolResponse> {
  const { jobId, taskIndex, message } = input;
  if (!jobId || !message) {
    return { successBoolean: false, responseString: 'jobId and a non-empty message are required.' };
  }
  if (taskIndex !== undefined && (!Number.isInteger(taskIndex) || taskIndex < 0)) {
    return { successBoolean: false, responseString: 'taskIndex must be a non-negative integer.' };
  }

  const targets = await AgentJobMessagingModel.targetsForJob(jobId, taskIndex);
  if (targets.length === 0) {
    const returnedJob = await agentJobProvider.jobs.job(jobId);
    const pendingTaskMessage = new PendingReturnedTaskMessage();
    const pendingReturnedTask = returnedJob?.tasks.find((task, index) =>
      (taskIndex === undefined || taskIndex === index) && pendingTaskMessage.forTask(task));
    const pendingMessage = pendingReturnedTask && pendingTaskMessage.forTask(pendingReturnedTask);
    if (pendingMessage) {
      return {
        successBoolean: false,
        responseString: pendingMessage,
      };
    }
    return {
      successBoolean: false,
      responseString: taskIndex === undefined
        ? `Job "${ jobId }" has no queued or running tasks.`
        : `Job "${ jobId }" has no task at index ${ taskIndex } (or it has already finished).`,
    };
  }
  if (targets.some(target => !['running', 'parked'].includes(target.jobStatus))) {
    return { successBoolean: false, responseString: `Job "${ jobId }" is no longer running.` };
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
    record: await AgentJobMessagingModel.queueMessage(target, reviewMessageByTask.get(target.taskIndex) ?? message, messageKind),
  })));
  for (const { target, record } of queued) {
    try { await input.onQueued?.({ id: record.id, taskIndex: target.taskIndex, threadId: target.threadId ?? '' }) }
    catch (error) { console.warn(`[send_job_message] queued-message observer failed for ${ jobId }:`, (error as Error).message) }
  }
  // Live routing only confirms that the message entered the current graph. The
  // durable row becomes a receipt only after a provider-boundary acknowledgement.
  let deliveredLive = 0;
  const notWoken: Array<{ taskIndex: number; reason: string }> = [];

  for (const { target, record } of queued) {
    if (!target.threadId) continue;
    const meta = {
      jobId,
      taskIndex:          target.taskIndex,
      jobMessageId:       record.id,
      jobMessageThreadId: target.threadId,
      jobMessageKind:     record.messageKind,
    };

    // Queue first (above), then route a live parent through the shared
    // provider-boundary acknowledgement path. An accepted injection remains
    // queued until the provider includes it in a model call.
    const { getBackendGraphWebSocketService } = await import('../../services/BackendGraphWebSocketService');
    if (target.taskStatus === 'parked') {
      // A real manager input supersedes the timed wait even when it is steered
      // into an already-live graph instead of using the parked dispatch path.
      const { agentWaitProvider } = await import('../../services/AgentWaitServices');
      await agentWaitProvider.cancel(jobId, target.taskIndex);
    }
    if (getBackendGraphWebSocketService().steerOrchestratorMessageIfBusy(job?.parentChannel ?? 'sulla-desktop', target.threadId, message, meta)) {
      continue;
    }

    if (job?.visibility === 'tab') {
      const { messageAgentTab } = await import('../../services/AgentTabOpener');
      try {
        await messageAgentTab(target.threadId, job.tasks[target.taskIndex]?.agentId ?? '', message, meta);
      } catch (err) {
        console.warn(`[send_job_message] tab delivery failed for ${ jobId }:`, (err as Error).message);
      }
      continue;
    }

    if (target.taskStatus === 'parked') {
      const { getBackendGraphWebSocketService } = await import('../../services/BackendGraphWebSocketService');
      // The ack is written by dispatchToAgent itself, only once the woken
      // turn actually consumed this message (graph.execute succeeded) — the
      // same turnConsumedInput gate used for completion steers. Acking here
      // would mark it delivered even if the turn never ran (provider not
      // ready, launch error, abort), losing the message for good.
      //
      // wakeParkedAgent throws when the job is no longer parked by the time
      // it resolves (completed/stopped/failed after targetsForJob read above,
      // or its agent definition went missing) or is left mid-run and declines
      // to dispatch. Either way the message stays queued in agent_job_messages
      // for redelivery — degrade this one target and keep processing the rest.
      const wake = getBackendGraphWebSocketService().wakeParkedAgent(job?.parentChannel ?? 'sulla-desktop', target.threadId, message, job?.tasks[target.taskIndex]?.agentId, meta);
      if (input.waitForWake === false) {
        // Decision routing only needs the message durably queued and the wake
        // triggered. Waiting here would hold the question write queue for the
        // entire parent turn (which may itself ask a question).
        void wake.catch(err => console.warn(`[send_job_message] parked wake failed for ${ jobId } task ${ target.taskIndex }:`, (err as Error).message));
      } else {
        try {
          // false means the thread is mid-turn right now: wakeParkedAgent
          // declined to dispatch (so it cannot abort that live run) and the
          // already-queued message stays pending for the task's next turn.
          await wake;
        } catch (err) {
          console.warn(`[send_job_message] parked wake failed for ${ jobId } task ${ target.taskIndex }:`, (err as Error).message);
          notWoken.push({ taskIndex: target.taskIndex, reason: (err as Error).message });
        }
      }
      continue;
    }
    const { GraphRegistry } = await import('../../services/GraphRegistry');
    const running = GraphRegistry.get(target.threadId);
    if (!running) continue;
    injectSteer(running.state as any, {
      role:    'user',
      content: record.messageKind === 'decision' || record.messageKind === 'decision-fyi' ? message : `[Message from orchestrator]\n${ message }`,
      metadata: {
        source:       'orchestrator_job_message',
        inputSource:  'system',
        ...meta,
      },
    } as any);
  }

  // A provider may consume a message while this tool is routing later targets.
  // Read durable receipts after routing so the response is accurate at return.
  for (const { target, record } of queued) {
    try {
      const messages = await AgentJobMessagingModel.messagesForTask(jobId, target.taskIndex);
      if (messages.some(message => message.id === record.id && message.deliveredAt !== undefined)) deliveredLive += 1;
    } catch (err) {
      console.warn(`[send_job_message] delivery receipt read failed for ${ jobId } task ${ target.taskIndex }:`, (err as Error).message);
    }
  }

  const result = {
      jobId,
      targetedTasks: queued.map(({ target }) => target.taskIndex),
      deliveredLive,
      queuedForNextBoundary: queued.length - deliveredLive,
      messageIdsByTask: queued.map(({ target, record }) => ({ taskIndex: target.taskIndex, id: record.id, threadId: target.threadId ?? '' })),
      ...(reviewIds.length ? { reviewItemIds: reviewIds, reviewItemIdsByTask: reviewIdsByTask } : {}),
      ...(notWoken.length ? {
        notWoken: notWoken.map(entry => ({
          taskIndex: entry.taskIndex,
          reason: `job is no longer parked, or its agent definition is missing (${ entry.reason }); the message stays queued and will be delivered at the task's next turn`,
        })),
      } : {}),
  };
  return { successBoolean: true, result, responseString: JSON.stringify(result, null, 2) };
}

export class SendJobMessageWorker extends BaseTool {
  name = '';
  description = '';

  protected async _validatedCall(input: any): Promise<ToolResponse> {
    return sendJobMessage({
      jobId:     String(input.jobId ?? '').trim(),
      message:   String(input.message ?? '').trim(),
      taskIndex: input.taskIndex === undefined ? undefined : Number(input.taskIndex),
      reviewItems: Array.isArray(input.reviewItems) ? input.reviewItems.map(String) : undefined,
      closeReviewItems: Array.isArray(input.closeReviewItems) ? input.closeReviewItems : undefined,
    });
  }
}
