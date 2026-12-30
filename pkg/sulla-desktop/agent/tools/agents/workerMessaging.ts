// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Praxeic Inc.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import type { AgentJobMessage } from '../../database/models/AgentJobMessagingModel';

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
Ending a turn with only "[SILENT]" (no tool call, no agents/return_result) gets one reminder; the next one parks your task with no timer until a new event (a new message, a child result) arrives.
For anything longer than a minute, use sulla agents/wait with a finite positive seconds value and a concise plain-English reason (required), then end your turn.
Never use background processes, Monitor, cron, or scheduled wakeups.
Manager messages arrive at your next model step as "[Message from orchestrator]"; acknowledge new direction in your next check-in.
Put questions in report_progress blockers so your manager is alerted.
Use stdin for quote-safe check-ins: sulla agents/report_progress - <<'JSON' (JSON payload on the next line, then JSON on its own line).`;
  }
}

interface WorkerMessageQueue {
  pendingMessagesForThread(threadId: string): Promise<AgentJobMessage[]>;
  markMessagesDelivered(ids: string[], threadId: string): Promise<void>;
}

/** Acknowledges only after the provider has accepted a prompt containing these queued messages. */
export class PreparedWorkerTurnPrompt {
  private acknowledged = false;

  constructor(
    readonly prompt: string,
    private readonly queue: WorkerMessageQueue | undefined,
    private readonly threadId: string,
    private readonly includedMessageIds: string[],
  ) {}

  async acknowledge(): Promise<void> {
    if (this.acknowledged || !this.queue || !this.threadId || this.includedMessageIds.length === 0) return;
    await this.queue.markMessagesDelivered(this.includedMessageIds, this.threadId);
    this.acknowledged = true;
  }
}

class QueuedWorkerMessagePresenter {
  present(message: AgentJobMessage): string {
    return message.messageKind === 'decision' || message.messageKind === 'decision-fyi'
      ? message.message : `[Message from orchestrator]\n${ message.message }`;
  }
}

/** Builds delegated prompts and returns an explicit provider-boundary receipt for their queued messages. */
export class WorkerTurnPromptBuilder {
  constructor(
    private readonly queue: WorkerMessageQueue,
    private readonly workerPrompt = new WorkerPromptBuilder(),
    private readonly presenter = new QueuedWorkerMessagePresenter(),
  ) {}

  async build(state: any, basePrompt: string): Promise<PreparedWorkerTurnPrompt> {
    const metadata = state?.metadata;
    // Domain memory writers are sub-agents with no job: they check in and return nothing.
    if (!metadata?.isSubAgent || metadata.omitWorkerGuidance === true) return new PreparedWorkerTurnPrompt(basePrompt, this.queue, '', []);
    const guidance = [CHECKIN_GUIDANCE, REVIEW_GUIDANCE, this.workerPrompt.build(metadata)];
    const threadId = typeof metadata.threadId === 'string' ? metadata.threadId : '';
    if (!threadId) return new PreparedWorkerTurnPrompt([...guidance, basePrompt].join('\n\n'), this.queue, '', []);

    let pending: AgentJobMessage[];
    try {
      pending = await this.queue.pendingMessagesForThread(threadId);
    } catch (err) {
      console.warn('[workerMessaging] queued-message read failed; continuing worker turn:', (err as Error).message);
      return new PreparedWorkerTurnPrompt([...guidance, basePrompt].join('\n\n'), this.queue, '', []);
    }
    const represented = this.representedMessageIds(state);
    const fresh = pending.filter(message => !represented.has(message.id));
    const prompt = [...guidance, fresh.map(message => this.presenter.present(message)).join('\n\n'), basePrompt].filter(Boolean).join('\n\n');

    // These rows remain queued until the provider confirms this exact prompt crossed its
    // model-call boundary. A prompt build or a failed spawn is not delivery.
    return new PreparedWorkerTurnPrompt(prompt, this.queue, threadId, fresh.map(message => message.id));
  }

  private representedMessageIds(state: any): Set<string> {
    return new Set((state?.messages ?? [])
      .map((message: any) => message?.metadata?.jobMessageId)
      .filter((id: unknown): id is string => typeof id === 'string' && id.length > 0));
  }
}

/** Lazy repository import keeps the agent prompt layer independent during startup. */
export async function prepareWorkerTurnPrompt(state: any, basePrompt: string): Promise<PreparedWorkerTurnPrompt> {
  if (!state?.metadata?.isSubAgent) return new PreparedWorkerTurnPrompt(basePrompt, undefined, '', []);
  const metadata = state.metadata;
  const threadId = typeof metadata.threadId === 'string' ? metadata.threadId : '';
  if (!threadId) {
    const guidance = [CHECKIN_GUIDANCE, REVIEW_GUIDANCE, new WorkerPromptBuilder().build(metadata)];
    return new PreparedWorkerTurnPrompt([...guidance, basePrompt].join('\n\n'), undefined, '', []);
  }
  const { AgentJobMessagingModel } = await import('../../database/models/AgentJobMessagingModel');
  return new WorkerTurnPromptBuilder(AgentJobMessagingModel).build(state, basePrompt);
}

export { CHECKIN_GUIDANCE };
