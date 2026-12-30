// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Praxeic Inc.
// SPDX-License-Identifier: GPL-2.0-or-later

import { agentWaitProvider } from '../../services/AgentWaitServices';
import { AgentWaitRequest } from '../../services/AgentWaitRequest';
import { BaseTool, ToolResponse } from '../base';
import { AgentJobMessagingModel } from '../../database/models/AgentJobMessagingModel';

export class AgentWaitWorker extends BaseTool {
  name = '';
  description = '';
  protected async _validatedCall(input: any): Promise<ToolResponse> {
    try {
      const threadId = String((this.state as any)?.metadata?.threadId ?? '').trim();
      if (!threadId) return { successBoolean: false, responseString: 'agents/wait cannot resolve this task: state.metadata.threadId is missing.' };
      const task = await AgentJobMessagingModel.taskForThread(threadId);
      if (!task || task.threadId !== threadId || !['running', 'parked'].includes(task.taskStatus)) {
        return { successBoolean: false, responseString: 'The current thread is not an open delegated task.' };
      }
      const request = AgentWaitRequest.create(input.seconds, input.reason);
      const scheduled = await agentWaitProvider.parking.park(task.jobId, task.taskIndex, request);
      const warning = request.usedDefaultReason
        ? ' Warning: reason is required; next time say what you are waiting on.'
        : '';
      return { successBoolean: true, responseString: `Parked. End your turn now; you will be woken at ${ (scheduled?.wakeAt ?? request.wakeAt).toISOString() } or when your manager messages you.${ warning }` };
    } catch (error) {
      return { successBoolean: false, responseString: (error as Error).message };
    }
  }
}
