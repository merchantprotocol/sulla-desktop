// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { AgentJobMessagingModel } from '../../database/models/AgentJobMessagingModel';
import { agentJobProvider } from '../../app/Providers/AgentJobServiceProvider';
import { BaseTool, ToolResponse } from '../base';
import { ReviewItemClosureValidator } from '../../app/Services/ReviewItemClosureValidator';

export class ReportProgressWorker extends BaseTool {
  name = '';
  description = '';

  protected async _validatedCall(input: any): Promise<ToolResponse> {
    // Hidden workers and tab children alike: the thread's job task is the
    // binding, not the isSubAgent flag (a tab child runs as a normal chat).
    const threadId = (this.state as any)?.metadata?.threadId;
    if (typeof threadId !== 'string' || !threadId) {
      return {
        successBoolean: false,
        responseString: 'report_progress is only available inside a delegated agent task (hidden or tab).',
        errorCode:      'task_inactive',
      };
    }
    const step = String(input.step ?? 'progress').trim();
    const summary = String(input.summary ?? '').trim();
    if (!summary) {
      return { successBoolean: false, responseString: 'a non-empty summary is required.', errorCode: 'invalid_tool_input' };
    }
    const percent = input.percent === undefined ? undefined : Number(input.percent);
    if (percent !== undefined && (!Number.isFinite(percent) || percent < 0 || percent > 100)) {
      return { successBoolean: false, responseString: 'percent must be between 0 and 100.', errorCode: 'invalid_tool_input' };
    }

    const target = await AgentJobMessagingModel.taskForThread(threadId);
    if (target && Array.isArray(input.reviewUpdates) && input.reviewUpdates.length) {
      const open = await agentJobProvider.reviewItems.itemsForTask(target.jobId, target.taskIndex, true);
      const updates = input.reviewUpdates;
      const error = new ReviewItemClosureValidator().validate(updates, open.map(item => item.id));
      if (error) return { successBoolean: false, responseString: error, errorCode: 'invalid_tool_input' };
      for (const update of updates) {
        if (update.status === 'acknowledged') await agentJobProvider.reviewItems.acknowledge(target.jobId, target.taskIndex, update.id);
        else await agentJobProvider.reviewItems.close(target.jobId, target.taskIndex, update.id, update.status, update.commit, update.reason, 'worker');
      }
    }
    const result = await AgentJobMessagingModel.appendCheckin(threadId, {
      step,
      summary,
      filesTouched: Array.isArray(input.filesTouched) ? input.filesTouched.map(String) : [],
      blockers: Array.isArray(input.blockers) ? input.blockers.map(String) : [],
      percent,
    });
    if (!result) {
      return { successBoolean: false, responseString: 'No running delegated job task is bound to this thread.', errorCode: 'task_inactive' };
    }

    try {
      await agentJobProvider.blockerDecisions.publish(result, threadId, String((this.state as any)?.metadata?.wsChannel ?? 'sulla-desktop'));
    } catch {
      agentJobProvider.states.notifyPresentationChange();
      return {
        successBoolean: false,
        responseString: 'Check-in recorded, but its blocker decision could not be published. Retry report_progress.',
        errorCode: 'decision_publish_failed',
      };
    }

    agentJobProvider.states.notifyPresentationChange();

    return {
      successBoolean: true,
      responseString: JSON.stringify({
        recorded: true,
        jobId: result.target.jobId,
        taskIndex: result.target.taskIndex,
        checkin: result.checkin,
      }, null, 2),
    };
  }
}
