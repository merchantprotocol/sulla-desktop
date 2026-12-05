// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import type { AgentJobMessage, AgentJobTaskIdentity } from '../../database/models/AgentJobMessagingModel';

const CHECKIN_GUIDANCE = `[Worker check-ins]
Call report_progress at each meaningful milestone and at least every ~5 minutes while working. Include blockers immediately. Check every new turn for blocks labelled "Message from orchestrator" and treat them as new direction for the current task.`;
const REVIEW_GUIDANCE = `Tracked review items arrive with ids. Acknowledge each in your next check-in; close each with fixed plus a commit sha, or wont_fix plus a reason. return_result is refused while any remain open or acknowledged.`;

/** Builds the short operational contract injected into every delegated turn. */
export class WorkerPromptBuilder {
  build(metadata: Record<string, unknown>): string {
    const jobId = String(metadata.delegatedJobId ?? metadata.jobId ?? 'unknown');
    const taskIndex = String(metadata.delegatedTaskIndex ?? metadata.taskIndex ?? 'unknown');
    const manager = String(metadata.managerAgentId ?? metadata.parentAgentId ?? metadata.workflowParentChannel ?? 'unknown');
    const managerThread = String(metadata.managerThreadId ?? metadata.parentThreadId ?? 'unknown');
    return `[How your job works]
Job: ${ jobId } (task ${ taskIndex })
Manager: ${ manager } (thread ${ managerThread }, job ${ jobId })
Ending your turn without agents/return_result fails your task after one reminder.
For anything longer than a minute, use sulla agents/wait with seconds and reason, then end your turn.
Never use background processes, Monitor, cron, or scheduled wakeups.
Manager messages arrive at your next tool boundary as "[Message from orchestrator]"; prefer short tool calls while waiting.
Put questions in report_progress blockers so your manager is alerted.
Use stdin for quote-safe check-ins: sulla agents/report_progress - <<'JSON' (JSON payload on the next line, then JSON on its own line).`;
  }
}

function representedMessageIds(state: any): Set<string> {
  return new Set((state?.messages ?? [])
    .map((message: any) => message?.metadata?.jobMessageId)
    .filter((id: unknown): id is string => typeof id === 'string' && id.length > 0));
}

class QueuedWorkerMessagePresenter {
  isRoutineScopedStatus(message: AgentJobMessage): boolean {
    return message.messageKind === 'decision-fyi' && message.message.startsWith('[Blocker update from ');
  }

  forTarget(messages: AgentJobMessage[], expectedTarget?: AgentJobTaskIdentity): AgentJobMessage[] {
    return messages.filter(message => {
      if (expectedTarget) {
        return message.jobId === expectedTarget.jobId && message.taskIndex === expectedTarget.taskIndex;
      }
      // A scoped routine blocker may only be consumed by a prompt carrying
      // the exact delegated task identity. Human decision FYIs keep their
      // existing thread-bound delivery when no delegated identity is present.
      return !this.isRoutineScopedStatus(message);
    });
  }

  present(message: AgentJobMessage): string {
    return message.messageKind === 'decision' || message.messageKind === 'decision-fyi'
      ? message.message : `[Message from orchestrator]\n${ message.message }`;
  }
}

/** Add worker guidance and durable queued messages at a CLI model-call boundary. */
export async function prepareWorkerTurnPrompt(state: any, basePrompt: string): Promise<string> {
  const metadata = state?.metadata ?? {};
  const isSubAgent = Boolean(metadata.isSubAgent);
  const threadId = typeof metadata.threadId === 'string' ? metadata.threadId : '';
  const jobId = metadata.delegatedJobId;
  const taskIndex = metadata.delegatedTaskIndex;
  const candidateTarget = threadId && typeof jobId === 'string' && jobId.length > 0 &&
    Number.isInteger(taskIndex) && taskIndex >= 0
    ? { jobId, taskIndex, threadId }
    : undefined;

  let verifiedTarget: AgentJobTaskIdentity | undefined;
  if (candidateTarget) {
    try {
      const { AgentJobMessagingModel } = await import('../../database/models/AgentJobMessagingModel');
      if (await AgentJobMessagingModel.isTargetCurrent(candidateTarget)) verifiedTarget = candidateTarget;
    } catch (err) {
      console.warn('[workerMessaging] delegated task verification failed; continuing with legacy worker behavior:', (err as Error).message);
    }
  }

  // A normal agent tab is not an isSubAgent, but may still be the current,
  // database-verified thread for a delegated task. Only that exact identity
  // may consume its scoped mailbox. Keep legacy sub-agent behavior intact.
  if (!isSubAgent && !verifiedTarget) return basePrompt;

  const workerGuidance = isSubAgent ? new WorkerPromptBuilder().build(metadata) : '';
  if (!threadId) {
    return [isSubAgent ? CHECKIN_GUIDANCE : '', isSubAgent ? REVIEW_GUIDANCE : '', workerGuidance, basePrompt].filter(Boolean).join('\n\n');
  }
  const expectedTarget = verifiedTarget ?? (isSubAgent ? candidateTarget : undefined);

  let pending: AgentJobMessage[];
  try {
    const { AgentJobMessagingModel } = await import('../../database/models/AgentJobMessagingModel');
    pending = await AgentJobMessagingModel.pendingMessagesForThread(threadId, expectedTarget);
  } catch (err) {
    console.warn('[workerMessaging] queued-message read failed; continuing worker turn:', (err as Error).message);
    return [isSubAgent ? CHECKIN_GUIDANCE : '', isSubAgent ? REVIEW_GUIDANCE : '', workerGuidance, basePrompt].filter(Boolean).join('\n\n');
  }
  const represented = representedMessageIds(state);
  const presenter = new QueuedWorkerMessagePresenter();
  const deliverable = presenter.forTarget(pending, expectedTarget);
  let receiptIds: string[] = [];

  if (deliverable.length > 0) {
    try {
      const { AgentJobMessagingModel } = await import('../../database/models/AgentJobMessagingModel');
      receiptIds = await AgentJobMessagingModel.markMessagesDelivered(deliverable.map(message => message.id), threadId, expectedTarget);
    } catch (err) {
      console.warn('[workerMessaging] delivery receipt write failed; continuing worker turn:', (err as Error).message);
    }
  }

  const receiptSet = new Set(receiptIds);
  const orchestratorMessages = deliverable
    .filter(message => !represented.has(message.id))
    .filter(message => !presenter.isRoutineScopedStatus(message) || receiptSet.has(message.id))
    .map(message => presenter.present(message))
    .join('\n\n');

  return [isSubAgent ? CHECKIN_GUIDANCE : '', isSubAgent ? REVIEW_GUIDANCE : '', workerGuidance, orchestratorMessages, basePrompt].filter(Boolean).join('\n\n');
}

export { CHECKIN_GUIDANCE };
