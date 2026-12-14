// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { RoutineReportRepository } from '../../app/Repositories/RoutineReportRepository';
import { postgresClient } from '../../database/PostgresClient';
import { WorkflowScheduleCronBuilder } from '../../../../../packages/workflow-engine/src/WorkflowScheduleCronBuilder.js';
import { BaseTool, ToolResponse } from '../base';
import { SCHEDULE_TRIGGER } from '@pkg/pages/editor/workflow/types';

/**
 * renderReasons — normalize a Postgres text[] that the driver may hand back
 * either as a JS array or as the literal string "{failed,new}".
 */
function renderReasons(raw: any): string {
  if (Array.isArray(raw)) return raw.join(', ');
  const s = String(raw ?? '').replace(/^\{|\}$/g, '').trim();
  return s.length ? s.split(',').map(x => x.replace(/^"|"$/g, '')).join(', ') : '';
}

/**
 * buildRoutinesDigest — the deterministic, zero-LLM digest string.
 *
 * Shared by the `routines_digest` tool (drill-down/on-demand) and the Heartbeat
 * pre-cycle injector (HeartbeatNode), so the standing context the prompt promises
 * and the tool a curious agent can re-run are produced by ONE code path. Reads the
 * routine_exceptions / routine_digest_summary views (migration 0030) and checks
 * production schedule triggers for cron configurations it cannot arm. Throws on DB
 * error — callers decide whether to surface or silently skip.
 */
export async function buildRoutinesDigest(): Promise<string> {
  const { WorkflowModel } = await import('../../database/models/WorkflowModel');
  const repository = new RoutineReportRepository(postgresClient);
  const scheduleScanner = new UnarmableScheduleScanner(
    () => WorkflowModel.listByStatus('production'),
    new WorkflowScheduleCronBuilder(),
  );
  return new RoutinesDigestBuilder(repository, scheduleScanner).build();
}

interface UnarmableSchedule {
  workflowId:   string;
  workflowName: string;
  nodeId:       string;
  reason:       string;
}

interface ProductionWorkflowRow {
  attributes?: {
    id?:        string;
    name?:      string;
    enabled?:   boolean;
    definition?: Record<string, unknown>;
  };
}

class UnarmableScheduleScanner {
  constructor(
    private readonly listProductionWorkflows: () => Promise<ProductionWorkflowRow[]>,
    private readonly cronBuilder: WorkflowScheduleCronBuilder,
  ) {}

  async find(): Promise<UnarmableSchedule[]> {
    const rows = await this.listProductionWorkflows();
    const unarmed: UnarmableSchedule[] = [];

    for (const row of rows) {
      const attributes = row.attributes;
      if (!attributes || attributes.enabled === false) continue;
      const workflowId = String(attributes.id ?? 'unknown');
      const workflowName = String(attributes.name ?? workflowId);
      const nodes = Array.isArray(attributes.definition?.nodes)
        ? attributes.definition.nodes as Array<Record<string, any>>
        : [];

      for (const node of nodes) {
        if (node?.data?.category !== SCHEDULE_TRIGGER.category || node?.data?.subtype !== SCHEDULE_TRIGGER.subtype) continue;
        const result = this.cronBuilder.build(node.data.config ?? {});
        if (!result.ok) {
          unarmed.push({
            workflowId,
            workflowName,
            nodeId: String(node.id ?? 'unknown'),
            reason: result.reason,
          });
        }
      }
    }

    return unarmed;
  }
}

class RoutinesDigestBuilder {
  constructor(
    private readonly repository: RoutineReportRepository,
    private readonly scheduleScanner: UnarmableScheduleScanner,
  ) {}

  async build(): Promise<string> {
    const summaryRows = await this.repository.digestSummary();
    const summary = Array.isArray(summaryRows) ? summaryRows[0] : summaryRows;
    const exceptions = await this.repository.exceptions();
    const rows = Array.isArray(exceptions) ? exceptions : [];
    const unarmedSchedules = await this.scheduleScanner.find();
    const armed = Number(summary?.enabled_count ?? 0);

    if (rows.length === 0 && unarmedSchedules.length === 0) {
      return `ROUTINES: ${ armed } armed, all green, no change.`;
    }

    const unarmedLines = unarmedSchedules.map(schedule =>
      `  • NOT armed: ${ schedule.workflowName } — ${ schedule.reason } (workflow ${ schedule.workflowId }, node ${ schedule.nodeId })`);

    if (rows.length === 0) {
      return [
        `ROUTINES: ${ armed } armed — ${ unarmedSchedules.length } schedule trigger(s) NOT armed:`,
        ...unarmedLines,
      ].join('\n');
    }

    const failed = Number(summary?.failed_count ?? 0);
    const zombie = Number(summary?.zombie_count ?? 0);
    const fresh  = Number(summary?.new_count ?? 0);
    const header = `ROUTINES: ${ armed } armed — ${ rows.length } need a look`
      + ` (${ failed } failed, ${ zombie } zombie, ${ fresh } new)`
      + (unarmedSchedules.length ? `; ${ unarmedSchedules.length } schedule trigger(s) NOT armed` : '')
      + ':';

    const lines = rows.map((r: any) => {
      const reasons = renderReasons(r.reasons);
      return `  • ${ r.routine_slug } [${ reasons }] — last run ${ r.last_run_status ?? 'n/a' } (${ r.last_run_ago })`;
    });

    return [header, ...lines, ...unarmedLines,
      'Pull routine_report(<slug>) for the failing run\'s tool-call trace.'].join('\n');
  }
}

/**
 * routines_digest (issue #499) — the anti-token-burn core.
 *
 * Deterministic, zero-LLM standing context for Heartbeat: a delta + exceptions-
 * ONLY summary of routine health. Successes are suppressed. An all-green cycle
 * with nothing new collapses to a SINGLE line ("N routines armed, all green, no
 * change"), so injecting it every cycle costs almost nothing. Only surfaces
 * routines that deviate — last run failed, a zombie run, or newly created in the
 * last 24h — reading from the `routine_exceptions` / `routine_digest_summary`
 * views (migration 0030) over the 0029 scorecard spine. No LLM to produce.
 *
 * Runs in the main process with DB access (like pg_query) — NOT a function
 * sandbox (those have no DB access).
 */
export class RoutinesDigestWorker extends BaseTool {
  name = 'routines_digest';
  description = 'Deterministic routines health digest (zero-LLM). Lists recent routine failures, zombie runs, newly created routines, and any production schedule triggers that cannot be armed.';

  schemaDef = {};

  protected async _validatedCall(_input: any): Promise<ToolResponse> {
    try {
      return {
        successBoolean: true,
        responseString: await buildRoutinesDigest(),
      };
    } catch (error) {
      return {
        successBoolean: false,
        responseString: `Error building routines digest: ${ (error as Error).message }`,
      };
    }
  }
}
