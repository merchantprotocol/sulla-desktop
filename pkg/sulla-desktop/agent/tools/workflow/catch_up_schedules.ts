// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import parser from 'cron-parser';

import { BaseTool, ToolResponse } from '../base';
import { SCHEDULE_TRIGGER } from '../../../../../packages/workflow-engine/src/definition.js';
import type { UnarmedSchedule } from '../../../../../packages/workflow-engine/src/WorkflowScheduleCronBuilder.js';
import { ScheduledDispatchReadiness } from '../../../../../packages/workflow-engine/src/ScheduledDispatchReadiness.js';
import { ScheduledWorkflowFilesDependencyClassifier } from '../../../../../packages/workflow-engine/src/ScheduledWorkflowFilesDependencyClassifier.js';
import { DesktopFilesMountReadinessProbe } from '../../services/DesktopFilesMountReadinessProbe';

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
export interface CatchUpScanResult {
  lines:           string[];
  missedCount:     number;
  dispatchedCount: number;
  unarmed:         UnarmedSchedule[];
}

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
  scheduledDispatchReadiness = new ScheduledDispatchReadiness(new DesktopFilesMountReadinessProbe()),
): Promise<CatchUpScanResult> {
  const dryRun = input.dryRun === true;
  const lookbackDays = Math.min(Math.max(Number(input.lookbackDays ?? 7), 1), 31);
  const lookbackMs = lookbackDays * 24 * 60 * 60 * 1000;
  const now = new Date();

  // A scheduled fire can land a hair BEFORE its exact cron boundary (timer
  // coalescing / tick granularity): e.g. a Mon-04:00 cron observed firing at
  // 03:59:59.112 — 888ms early. Without a grace window the strict
  // `latestStart >= prevFire` comparison reads that perfectly on-time run as
  // "missed" and (outside dryRun) dispatches a DUPLICATE. Any two legitimate
  // fires of the same schedule are at least an hour apart, so a small grace
  // can never collapse two real fires into one.
  const FIRE_GRACE_MS = 60 * 1000;

  const { WorkflowModel } = await import('../../database/models/WorkflowModel');
  const { WorkflowExecutionModel } = await import('../../database/models/WorkflowExecutionModel');
  const { buildCronExpression } = await import('../../services/WorkflowSchedulerService');

  const rows: any[] = await WorkflowModel.listByStatus('production');
  const filesDependencyClassifier = new ScheduledWorkflowFilesDependencyClassifier();

  const lines: string[] = [];
  const unarmed: UnarmedSchedule[] = [];
  let missedCount = 0;
  let dispatchedCount = 0;
  let filesReadinessChecked = false;
  let filesReadinessFailure: string | undefined;

  for (const row of rows) {
    if (row.attributes.enabled === false) continue;

    const { id, name } = row.attributes;
    const definition = row.attributes.definition || {};
    const workflowUsesFilesMount = filesDependencyClassifier.requiresFilesMount(definition);
    const nodes = Array.isArray((definition as any).nodes) ? (definition as any).nodes : [];

    for (const node of nodes) {
      if (node?.data?.category !== SCHEDULE_TRIGGER.category || node?.data?.subtype !== SCHEDULE_TRIGGER.subtype) continue;

      const config = node.data?.config || {};
      const cronResult = buildCronExpression(config);
      if (!cronResult.ok) {
        const unarmedSchedule = { workflowId: id, workflowName: name, nodeId: node.id, reason: cronResult.reason };
        unarmed.push(unarmedSchedule);
        lines.push(`  • NOT armed: ${ name } — ${ cronResult.reason } (node ${ node.id })`);
        continue;
      }
      const cron = cronResult.cronExpression;
      const tz = (config.timezone as string || '').trim() || Intl.DateTimeFormat().resolvedOptions().timeZone;

      let prevFire: Date;
      try {
        prevFire = parser.parseExpression(cron, { tz, currentDate: now }).prev().toDate();
      } catch (err) {
        lines.push(`  • ${ name } — SKIP: cron "${ cron }" unparsable (${ (err as Error).message })`);
        continue;
      }

      if (now.getTime() - prevFire.getTime() > lookbackMs) {
        lines.push(`  • ${ name } — ok: last expected fire ${ prevFire.toISOString() } is outside the ${ lookbackDays }d lookback`);
        continue;
      }

      const latest = await WorkflowExecutionModel.findLatestByWorkflow(id);
      const latestStartRaw = latest?.attributes.started_at;
      const latestStart = latestStartRaw ? new Date(latestStartRaw) : null;

      if (latestStart && latestStart.getTime() >= prevFire.getTime() - FIRE_GRACE_MS) {
        lines.push(`  • ${ name } — ok: fired ${ latestStart.toISOString() } (expected ${ prevFire.toISOString() })`);
        continue;
      }

      missedCount++;

      const active = await WorkflowExecutionModel.findActiveByWorkflow(id);
      if (active) {
        lines.push(`  • ${ name } — MISSED ${ prevFire.toISOString() } but an execution is already active (${ (active.attributes as any).execution_id }) — skipped`);
        continue;
      }

      if (dryRun) {
        lines.push(`  • ${ name } — MISSED: expected ${ prevFire.toISOString() }, last run ${ latestStart?.toISOString() ?? 'never' } (dry-run, not dispatched)`);
        continue;
      }

      if (workflowUsesFilesMount && !filesReadinessChecked && !filesReadinessFailure) {
        filesReadinessChecked = true;
        try {
          await scheduledDispatchReadiness.waitUntilReady();
        } catch (error) {
          filesReadinessFailure = error instanceof Error ? error.message : String(error);
        }
      }
      if (workflowUsesFilesMount && filesReadinessFailure) {
        lines.push(`  • ${ name } — MISSED ${ prevFire.toISOString() } but dispatch deferred: ${ filesReadinessFailure }`);
        continue;
      }

      try {
        // Same admission path as cron/manual. It returns once the graph is
        // launched, or immediately after a deterministic no-work decision.
        const { executeRoutine } = await import('@pkg/main/sullaRoutineTemplateEvents');

        const result = await executeRoutine(
          id,
          `Catch-up: the scheduled run of "${ name }" expected at ${ prevFire.toISOString() } was missed (app offline or scheduler dormant). Run it now.`,
        );
        if (result.skipped) {
          lines.push(`  • ${ name } — skipped: ${ result.skipped } (no AI started)`);
          continue;
        }
        dispatchedCount++;
        lines.push(`  • ${ name } — MISSED ${ prevFire.toISOString() } → DISPATCHED (verify via workflow_executions)`);
      } catch (err) {
        lines.push(`  • ${ name } — MISSED ${ prevFire.toISOString() } but dispatch failed: ${ (err as Error).message }`);
      }
    }
  }

  return { lines, missedCount, dispatchedCount, unarmed };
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
      const { getWorkflowManagerClient, WorkflowManagerClient } = await import('../../services/WorkflowManagerClient');
      const manager = getWorkflowManagerClient();
      if (await manager.isHealthy(true)) {
        const result = await manager.request<{ results: any[] }>(
          'POST', '/v1/schedules/catch-up', input, WorkflowManagerClient.SCHEDULE_CATCH_UP_TIMEOUT_MS,
        );
        const missed = result.results.filter(
          item => item.status === 'missed' || item.status === 'dispatched' || item.status === 'deferred',
        );
        const dispatched = result.results.filter(item => item.status === 'dispatched');
        const deferred = result.results.filter(item => item.status === 'deferred');
        const lines = result.results.map(item => {
          const name = item.workflowName ?? item.workflowId;
          const node = item.nodeId ? ` (node ${ item.nodeId })` : '';
          const reason = item.reason || item.error ? `: ${ item.reason ?? item.error }` : '';
          const expectedAt = item.expectedAt ? ` (${ item.expectedAt })` : '';
          return `  • ${ name }${ node } — ${ item.status }${ reason }${ expectedAt }`;
        });
        const deferredSummary = deferred.length ? `, ${ deferred.length } deferred` : '';
        return {
          successBoolean: true,
          responseString: `Workflow manager catch-up: ${ missed.length } missed fire(s), ${ dispatched.length } dispatched${ deferredSummary }.${ lines.length ? `\n${ lines.join('\n') }` : '' }`,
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
