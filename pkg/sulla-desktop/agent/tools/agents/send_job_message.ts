// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { AgentJobMessagingModel } from '../../database/models/AgentJobMessagingModel';
import { PendingReturnedTaskMessage } from '../../app/Services/PendingReturnedTaskMessage';
import type { AgentJobMessageKind, AgentJobTaskIdentity } from '../../database/models/AgentJobMessagingModel';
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
export async function sendJobMessage(input: { jobId: string; taskIndex?: number; message: string; waitForWake?: boolean; messageKind?: AgentJobMessageKind; expectedTarget?: AgentJobTaskIdentity; reviewItems?: string[]; closeReviewItems?: Array<{ id: string; status: 'wont_fix'; reason: string }> }): Promise<ToolResponse> {
  const { jobId, taskIndex, message, expectedTarget } = input;
  if (!jobId || !message) {
    return { successBoolean: false, responseString: 'jobId and a non-empty message are required.' };
  }
  if (taskIndex !== undefined && (!Number.isInteger(taskIndex) || taskIndex < 0)) {
    return { successBoolean: false, responseString: 'taskIndex must be a non-negative integer.' };
  }
  const statusOnly = (reason: string): ToolResponse => ({
    successBoolean: true,
    responseString: JSON.stringify({
      jobId,
      targetedTasks: [],
      deliveredLive: 0,
      queuedForNextBoundary: 0,
      statusOnly: [{ taskIndex: expectedTarget?.taskIndex ?? taskIndex ?? null, reason }],
    }, null, 2),
  });
  if (expectedTarget && (expectedTarget.jobId !== jobId || expectedTarget.taskIndex !== taskIndex || !expectedTarget.threadId)) {
    return statusOnly('the expected parent task identity no longer matches the requested target');
  }

  const targets = await AgentJobMessagingModel.targetsForJob(jobId, taskIndex);
  if (targets.length === 0) {
    if (expectedTarget) return statusOnly('the expected parent task is no longer open');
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
    if (expectedTarget) return statusOnly('the expected parent job has closed');
    return { successBoolean: false, responseString: `Job "${ jobId }" is no longer running.` };
  }
  if (expectedTarget && (targets.length !== 1 || targets[0].threadId !== expectedTarget.threadId)) {
    return statusOnly('the expected parent task has been rebound to another thread');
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
  const queued = await Promise.all(targets.map(async(target) => {
    const contents = reviewMessageByTask.get(target.taskIndex) ?? message;
    const record = expectedTarget
      ? await AgentJobMessagingModel.queueMessageForCurrentTarget(target, expectedTarget, contents, messageKind)
      : await AgentJobMessagingModel.queueMessage(target, contents, messageKind);
    return { target, record };
  }));
  if (expectedTarget && (queued.length !== 1 || !queued[0].record)) {
    return statusOnly('the parent task changed before its status message could be queued');
  }
  if (expectedTarget) {
    // Scoped routine notices belong only in the exact task's durable mailbox.
    // The task identity is stronger than any live steer/wake/tab recipient
    // lookup, so let the existing prompt boundary consume the queued row.
    if (!(await AgentJobMessagingModel.isTargetCurrent(expectedTarget))) {
      return statusOnly('the parent task closed or changed after the status message was queued');
    }
    return {
      successBoolean: true,
      responseString: JSON.stringify({
        jobId,
        targetedTasks: queued.map(({ target }) => target.taskIndex),
        deliveredLive: 0,
        queuedForNextBoundary: queued.length,
      }, null, 2),
    };
  }
  let deliveredLive = 0;
  const notWoken: Array<{ taskIndex: number; reason: string }> = [];
  const statusOnlyTargets: Array<{ taskIndex: number; reason: string }> = [];

  for (const { target, record } of queued) {
    if (!record) continue;
    if (!target.threadId) continue;
    const meta = {
      jobId,
      taskIndex:          target.taskIndex,
      jobMessageId:       record.id,
      jobMessageThreadId: target.threadId,
      jobMessageKind:     record.messageKind,
      ...(expectedTarget ? { expectedJobTarget: expectedTarget } : {}),
    };

    if (expectedTarget && !(await AgentJobMessagingModel.isTargetCurrent(expectedTarget))) {
      statusOnlyTargets.push({ taskIndex: target.taskIndex, reason: 'the parent task closed or changed after the message was queued' });
      continue;
    }

    // Queue first (above), then route a live parent through the shared
    // provider-boundary acknowledgement path. Marking the row delivered just
    // because injectSteer accepted it would lose it if the live turn ended
    // before consuming the steer.
    const { getBackendGraphWebSocketService } = await import('../../services/BackendGraphWebSocketService');
    if (await getBackendGraphWebSocketService().steerOrchestratorMessageIfBusy(job?.parentChannel ?? 'sulla-desktop', target.threadId, message, meta)) {
      deliveredLive += 1;
      continue;
    }

    if (job?.visibility === 'tab') {
      const { messageAgentTab } = await import('../../services/AgentTabOpener');
      try {
        const delivered = await messageAgentTab(target.threadId, job.tasks[target.taskIndex]?.agentId ?? '', message, meta);
        if (delivered === false) {
          statusOnlyTargets.push({ taskIndex: target.taskIndex, reason: 'the parent task closed or changed before tab delivery' });
          continue;
        }
        await AgentJobMessagingModel.markMessagesDelivered([record.id], target.threadId);
        deliveredLive += 1;
      } catch (err) {
        console.warn(`[send_job_message] tab delivery failed for ${ jobId }:`, (err as Error).message);
        if (expectedTarget) return { successBoolean: false, responseString: `The expected parent task could not be notified: ${(err as Error).message}` };
      }
      continue;
    }

    if (target.taskStatus === 'parked') {
      // A manager message wins the durable wait race. CAS cancellation makes
      // the later timer a no-op before the existing parked-wake path runs.
      if (expectedTarget && !(await AgentJobMessagingModel.isTargetCurrent(expectedTarget))) {
        statusOnlyTargets.push({ taskIndex: target.taskIndex, reason: 'the parent task closed or changed before its parked wake' });
        continue;
      }
      const { agentWaitProvider } = await import('../../services/AgentWaitServices');
      if (!expectedTarget) await agentWaitProvider.cancel(jobId, target.taskIndex);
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
        // The caller only needs the durable message queued and wake triggered.
        // Waiting here can couple a child check-in to the parent's whole turn.
        void wake.catch(err => console.warn(`[send_job_message] parked wake failed for ${ jobId } task ${ target.taskIndex }:`, (err as Error).message));
      } else {
        try {
          // false means the thread is mid-turn right now: wakeParkedAgent
          // declined to dispatch (so it cannot abort that live run) and the
          // already-queued message stays pending for the task's next turn.
          const woken = await wake;
          if (woken) deliveredLive += 1;
        } catch (err) {
          console.warn(`[send_job_message] parked wake failed for ${ jobId } task ${ target.taskIndex }:`, (err as Error).message);
          notWoken.push({ taskIndex: target.taskIndex, reason: (err as Error).message });
        }
      }
      continue;
    }
    const { GraphRegistry } = await import('../../services/GraphRegistry');
    if (expectedTarget && !(await AgentJobMessagingModel.isTargetCurrent(expectedTarget))) {
      statusOnlyTargets.push({ taskIndex: target.taskIndex, reason: 'the parent task closed or changed before live delivery' });
      continue;
    }
    const running = GraphRegistry.get(target.threadId);
    if (!running) continue;
    const accepted = injectSteer(running.state as any, {
      role:    'user',
      content: record.messageKind === 'decision' || record.messageKind === 'decision-fyi' ? message : `[Message from orchestrator]\n${ message }`,
      metadata: {
        source:       'orchestrator_job_message',
        inputSource:  'system',
        ...meta,
      },
    } as any);
    if (accepted) {
      await AgentJobMessagingModel.markMessagesDelivered([record.id], target.threadId);
      deliveredLive += 1;
    }
  }

  return {
    successBoolean: true,
    responseString: JSON.stringify({
      jobId,
      targetedTasks: queued.map(({ target }) => target.taskIndex),
      deliveredLive,
      queuedForNextBoundary: queued.length - deliveredLive,
      ...(reviewIds.length ? { reviewItemIds: reviewIds, reviewItemIdsByTask: reviewIdsByTask } : {}),
      ...(statusOnlyTargets.length ? { statusOnly: statusOnlyTargets } : {}),
      ...(notWoken.length ? {
        notWoken: notWoken.map(entry => ({
          taskIndex: entry.taskIndex,
          reason: `job is no longer parked, or its agent definition is missing (${ entry.reason }); the message stays queued and will be delivered at the task's next turn`,
        })),
      } : {}),
    }, null, 2),
  };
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
