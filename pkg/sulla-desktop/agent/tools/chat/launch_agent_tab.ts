// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { BaseTool, ToolResponse } from '../base';
import { SpawnAgentWorker } from '../agents/spawn_agent';

/**
 * Legacy alias of spawn_agent with `visibility: "tab"`. The tab opens in the
 * BACKGROUND (it never takes the active tab) unless `foreground.reason` wins
 * the one fleet-wide foreground lease; it closes when the child returns or
 * after 30 minutes unused. If a tab can't open, spawn_agent runs it hidden and
 * says why.
 */
export class LaunchAgentTabWorker extends BaseTool {
  name = '';
  description = '';

  protected async _validatedCall(input: any): Promise<ToolResponse> {
    const brief = String(input.brief ?? input.prompt ?? '').trim();
    if (!brief) return { successBoolean: false, responseString: 'Agent-tab brief is required and cannot be empty.' };

    const result = await new SpawnAgentWorker().runValidated({
      tasks: [{
        agentId:       String(input.agentId ?? '').trim(),
        prompt:        brief,
        label:         typeof input.title === 'string' ? input.title : undefined,
        contract:      input.contract,
        projectTaskId: input.projectTaskId,
        visibility:    'tab',
        ...(input.foreground !== undefined ? { foreground: input.foreground } : {}),
        ...(input.foregroundReason !== undefined ? { foregroundReason: input.foregroundReason } : {}),
        ...(input.focus !== undefined ? { focus: input.focus } : {}),
      }],
      async: true,
    }, this.state);
    if (!result.successBoolean) return result;

    const launched = JSON.parse(result.responseString);
    const task = Array.isArray(launched.taskVisibility) ? launched.taskVisibility[0] : undefined;
    return {
      successBoolean: true,
      responseString: JSON.stringify({
        contractId: launched.contractId ?? launched.jobId,
        jobId:      launched.jobId,
        visibility: task?.visibility ?? 'hidden',
        ...(task?.downgradeReason ? { downgradeReason: task.downgradeReason } : {}),
        ...(task?.foreground ? { foreground: task.foreground } : {}),
      }),
    };
  }
}
