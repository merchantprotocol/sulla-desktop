// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { BaseTool, ToolResponse } from '../base';
import { WorkflowScheduleCatchUpService } from '../../services/WorkflowScheduleCatchUpService';
import { WorkflowSchedulePolicy } from '../../../../../packages/workflow-engine/src/WorkflowSchedule';

/**
 * catch_up_schedules — detect and recover missed scheduled fires.
 *
 * The scheduler only fires crons while the app is running with the schedule
 * armed. If the app was off (or the scheduler dormant) when a cron time
 * passed, the fire is silently skipped until the next occurrence — for a
 * weekly routine that's a whole week of drift.
 *
 * For every enabled production workflow with a schedule trigger, this tool
 * computes the previous expected fire time from the exact same cron the
 * scheduler arms, checks workflow_executions for a run since then, and
 * dispatches missed ones through the same executeRoutine path the cron
 * callback uses. Dispatch is fire-and-forget (routine runs can take
 * minutes); verify completion via the workflow_executions table.
 */
export type CatchUpScanResult = import('../../services/WorkflowScheduleCatchUpService').WorkflowScheduleCatchUpResult;

/**
 * Core catch-up scan, shared by the `catch_up_schedules` tool and the
 * WorkflowSchedulerService boot path. Computes each armed schedule's
 * previous expected fire, compares against workflow_executions, and
 * (unless dryRun) dispatches any missed fire through executeRoutine.
 *
 * Throws only if the production-workflow list itself can't be loaded;
 * per-workflow problems are reported as lines, never thrown.
 */
export async function runCatchUpScan(
  input: { dryRun?: boolean; lookbackDays?: number } = {},
): Promise<CatchUpScanResult> {
  const { WorkflowModel } = await import('../../database/models/WorkflowModel');
  const { WorkflowExecutionModel } = await import('../../database/models/WorkflowExecutionModel');
  const service = new WorkflowScheduleCatchUpService({
    listProductionWorkflows: async() => await WorkflowModel.listByStatus('production') as any,
    findByTriggerKey: async(triggerKey) => {
      const execution = await WorkflowExecutionModel.findByTriggerKey(triggerKey);

      return execution ? { executionId: execution.attributes.execution_id } : null;
    },
    findActiveByWorkflow: async(workflowId) => {
      const execution = await WorkflowExecutionModel.findActiveByWorkflow(workflowId);

      return execution ? { executionId: execution.attributes.execution_id } : null;
    },
    dispatch: async(workflowId, triggerInput, triggerKey) => {
      const { executeRoutine } = await import('@pkg/main/sullaRoutineTemplateEvents');

      return executeRoutine(workflowId, triggerInput, { triggerKey });
    },
    now: () => new Date(),
  }, new WorkflowSchedulePolicy(), Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC');

  return service.run(input);
}

export class CatchUpSchedulesWorker extends BaseTool {
  name = 'catch_up_schedules';
  description = 'Detect scheduled workflow fires that were missed (app off or scheduler dormant when the cron time passed) and dispatch them through the real executor. Compares each armed schedule\'s previous expected fire time against workflow_executions. Use dryRun to report without firing.';

  schemaDef = {
    dryRun: {
      type:        'boolean' as const,
      optional:    true,
      description: 'Report missed fires without dispatching them. Default: false.',
    },
    lookbackDays: {
      type:        'number' as const,
      optional:    true,
      description: 'Only treat fires missed within this many days as recoverable. Default 7, max 31.',
    },
  };

  protected async _validatedCall(input: { dryRun?: boolean; lookbackDays?: number }): Promise<ToolResponse> {
    try {
      const { getWorkflowManagerClient } = await import('../../services/WorkflowManagerClient');
      const manager = getWorkflowManagerClient();
      if (await manager.isHealthy(true)) {
        const result = await manager.request<{ results: any[] }>('POST', '/v1/schedules/catch-up', input);
        const missed = result.results.filter(item => item.status === 'missed' || item.status === 'dispatched');
        const dispatched = result.results.filter(item => item.status === 'dispatched');
        return {
          successBoolean: true,
          responseString: `Workflow manager catch-up: ${ missed.length } missed fire(s), ${ dispatched.length } dispatched.\n${ result.results.map(item => `  • ${ item.workflowId } — ${ item.status }${ item.reason || item.error ? `: ${ item.reason ?? item.error }` : '' } (${ item.expectedAt })`).join('\n') }`,
        };
      }
      manager.logFallback('schedule catch-up');
    } catch (error) {
      return {
        successBoolean: false,
        responseString: `Workflow manager refused schedule catch-up: ${ error instanceof Error ? error.message : String(error) }`,
      };
    }

    let result: CatchUpScanResult;
    try {
      result = await runCatchUpScan(input);
    } catch (err) {
      return {
        successBoolean: false,
        responseString: `Failed to load production workflows: ${ (err as Error).message }`,
      };
    }

    const { lines, missedCount, dispatchedCount } = result;

    if (lines.length === 0) {
      return {
        successBoolean: true,
        responseString: 'No enabled production workflows with schedule triggers found — nothing to catch up.',
      };
    }

    const header = input.dryRun === true
      ? `Catch-up scan (dry-run): ${ missedCount } missed fire(s) found.`
      : `Catch-up scan: ${ missedCount } missed fire(s) found, ${ dispatchedCount } dispatched.`;

    return {
      successBoolean: true,
      responseString: [header, ...lines].join('\n'),
    };
  }
}
