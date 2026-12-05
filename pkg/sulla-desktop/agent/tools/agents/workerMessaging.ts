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
  forTarget(messages: AgentJobMessage[], expectedTarget?: AgentJobTaskIdentity): AgentJobMessage[] {
    return messages.filter(message => {
      if (expectedTarget) {
        return message.jobId === expectedTarget.jobId && message.taskIndex === expectedTarget.taskIndex;
      }
      // A scoped routine blocker may only be consumed by a prompt carrying
      // the exact delegated task identity. Human decision FYIs keep their
      // existing thread-bound delivery when no delegated identity is present.
      return !(message.messageKind === 'decision-fyi' && message.message.startsWith('[Blocker update from '));
    });
  }

  present(message: AgentJobMessage): string {
    return message.messageKind === 'decision' || message.messageKind === 'decision-fyi'
      ? message.message : `[Message from orchestrator]\n${ message.message }`;
  }
}

/** Add worker guidance and durable queued messages at a CLI model-call boundary. */
export async function prepareWorkerTurnPrompt(state: any, basePrompt: string): Promise<string> {
  if (!state?.metadata?.isSubAgent) return basePrompt;
  const workerGuidance = new WorkerPromptBuilder().build(state.metadata);
  const threadId = typeof state.metadata.threadId === 'string' ? state.metadata.threadId : '';
  if (!threadId) return `${ CHECKIN_GUIDANCE }\n\n${ REVIEW_GUIDANCE }\n\n${ workerGuidance }\n\n${ basePrompt }`;
  const jobId = state.metadata.delegatedJobId;
  const taskIndex = state.metadata.delegatedTaskIndex;
  const expectedTarget = typeof jobId === 'string' && jobId.length > 0 &&
    Number.isInteger(taskIndex) && taskIndex >= 0
    ? { jobId, taskIndex, threadId }
    : undefined;

  let pending: AgentJobMessage[];
  try {
    const { AgentJobMessagingModel } = await import('../../database/models/AgentJobMessagingModel');
    pending = await AgentJobMessagingModel.pendingMessagesForThread(threadId, expectedTarget);
  } catch (err) {
    console.warn('[workerMessaging] queued-message read failed; continuing worker turn:', (err as Error).message);
    return `${ CHECKIN_GUIDANCE }\n\n${ REVIEW_GUIDANCE }\n\n${ workerGuidance }\n\n${ basePrompt }`;
  }
  const represented = representedMessageIds(state);
  const presenter = new QueuedWorkerMessagePresenter();
  const deliverable = presenter.forTarget(pending, expectedTarget);
  const fresh = deliverable.filter(message => !represented.has(message.id));

  if (deliverable.length > 0) {
    try {
      const { AgentJobMessagingModel } = await import('../../database/models/AgentJobMessagingModel');
      await AgentJobMessagingModel.markMessagesDelivered(deliverable.map(message => message.id), threadId, expectedTarget);
    } catch (err) {
      console.warn('[workerMessaging] delivery receipt write failed; continuing worker turn:', (err as Error).message);
    }
  }

  const orchestratorMessages = fresh.map(message => presenter.present(message)).join('\n\n');

  return [CHECKIN_GUIDANCE, REVIEW_GUIDANCE, workerGuidance, orchestratorMessages, basePrompt].filter(Boolean).join('\n\n');
}

export { CHECKIN_GUIDANCE };
