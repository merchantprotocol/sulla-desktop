// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import type { AgentJobCheckinReceipt, AgentJobTaskIdentity, AgentJobTaskTarget } from '../../database/models/AgentJobMessagingModel';

export interface BlockerParentTaskResolver {
  taskForThread(threadId: string): Promise<AgentJobTaskTarget | null>;
}

export interface BlockerParentMessageSender {
  send(input: { jobId: string; taskIndex: number; message: string; waitForWake: false; messageKind: 'decision-fyi'; expectedTarget: AgentJobTaskIdentity }): Promise<{ successBoolean: boolean; responseString: string }>;
}

/** Routes non-empty child blocker updates and retries only to the task owning the parent thread. */
export class BlockerParentNotifier {
  constructor(
    private readonly tasks: BlockerParentTaskResolver,
    private readonly messages: BlockerParentMessageSender,
  ) {}

  async notify(receipt: AgentJobCheckinReceipt): Promise<void> {
    const { target, checkin } = receipt;
    const { parentJobId, parentThreadId } = target;
    if (checkin.blockers.length === 0 || !parentJobId || !parentThreadId) return;

    const parent = await this.tasks.taskForThread(parentThreadId);
    if (!parent || parent.jobId !== parentJobId || parent.threadId !== parentThreadId ||
      !['running', 'parked'].includes(parent.jobStatus) || !['queued', 'running', 'parked'].includes(parent.taskStatus)) return;

    const label = target.label || target.agentId || `task ${ target.taskIndex }`;
    const response = await this.messages.send({
      jobId: parent.jobId,
      taskIndex: parent.taskIndex,
      message: `[Blocker update from ${ label } (${ target.jobId } task ${ target.taskIndex })] is blocked:\n${ checkin.blockers.map(blocker => `- ${ blocker }`).join('\n') }`,
      waitForWake: false,
      messageKind: 'decision-fyi',
      expectedTarget: { jobId: parent.jobId, taskIndex: parent.taskIndex, threadId: parentThreadId },
    });
    if (!response.successBoolean) throw new Error(response.responseString || 'The parent task could not be notified.');
  }
}
