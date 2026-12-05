// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import parser from 'cron-parser';

import { WorkflowSchedulePolicy, WorkflowScheduleSlotKey } from '../../../../packages/workflow-engine/src/WorkflowSchedule';

export interface WorkflowScheduleCatchUpInput {
  dryRun?: boolean;
  lookbackDays?: number;
}

export interface WorkflowScheduleCatchUpResult {
  lines: string[];
  missedCount: number;
  dispatchedCount: number;
}

export interface WorkflowScheduleRow {
  attributes: {
    id: string;
    name: string;
    enabled?: boolean;
    definition?: Record<string, unknown>;
  };
}

export interface WorkflowScheduleCatchUpPorts {
  listProductionWorkflows(): Promise<WorkflowScheduleRow[]>;
  getTriggerKeyWorkflowId(triggerKey: string): Promise<string | null>;
  hasActiveByWorkflow(workflowId: string): Promise<boolean>;
  dispatch(workflowId: string, triggerInput: string, triggerKey: string): Promise<{ skipped?: string } | void>;
  now(): Date;
}

/** Catches up the latest eligible cron slot through injected durable repositories and dispatcher. */
export class WorkflowScheduleCatchUpService {
  constructor(
    private readonly ports: WorkflowScheduleCatchUpPorts,
    private readonly policy: WorkflowSchedulePolicy,
    private readonly defaultTimezone: string,
  ) {}

  async run(input: WorkflowScheduleCatchUpInput = {}): Promise<WorkflowScheduleCatchUpResult> {
    const dryRun = input.dryRun === true;
    const rawLookbackDays = Number(input.lookbackDays ?? 7);
    const lookbackDays = Number.isFinite(rawLookbackDays) ? Math.min(Math.max(rawLookbackDays, 1), 31) : 7;
    const lookbackMs = lookbackDays * 24 * 60 * 60 * 1000;
    const now = this.ports.now();
    const rows = await this.ports.listProductionWorkflows();
    const lines: string[] = [];
    let missedCount = 0;
    let dispatchedCount = 0;

    for (const row of rows) {
      if (row.attributes.enabled === false) continue;
      const { id, name } = row.attributes;
      const definition = row.attributes.definition ?? {};
      const nodes = Array.isArray(definition.nodes) ? definition.nodes as any[] : [];

      for (const node of nodes) {
        if (node?.data?.category !== 'trigger' || node?.data?.subtype !== 'schedule') continue;
        const config = node.data.config ?? {};
        const built = this.policy.build(config);
        if (!built.cronExpression) {
          lines.push(`  • ${ name } — SKIP: ${ built.diagnostic ?? 'invalid schedule configuration' }`);
          continue;
        }
        const resolvedTimezone = this.policy.resolveTimezone(config, this.defaultTimezone);
        if (!resolvedTimezone.timezone) {
          lines.push(`  • ${ name } — SKIP: ${ resolvedTimezone.diagnostic ?? 'invalid schedule timezone' }`);
          continue;
        }

        let previousFire: Date;
        try {
          previousFire = parser.parseExpression(built.cronExpression, {
            tz: resolvedTimezone.timezone,
            currentDate: now,
          }).prev().toDate();
        } catch (error) {
          lines.push(`  • ${ name } — SKIP: cron "${ built.cronExpression }" unparsable (${ (error as Error).message })`);
          continue;
        }

        if (now.getTime() - previousFire.getTime() > lookbackMs) {
          lines.push(`  • ${ name } — ok: last expected fire ${ previousFire.toISOString() } is outside the ${ lookbackDays }d lookback`);
          continue;
        }
        const triggerKey = new WorkflowScheduleSlotKey(id, String(node.id), previousFire, config).value();
        const claimedWorkflowId = await this.ports.getTriggerKeyWorkflowId(triggerKey);
        if (claimedWorkflowId === id) {
          lines.push(`  • ${ name } — ok: slot ${ previousFire.toISOString() } already claimed; no duplicate dispatch`);
          continue;
        }
        if (claimedWorkflowId) {
          lines.push(`  • ${ name } — skipped: schedule slot key conflicts with another workflow`);
          continue;
        }

        missedCount++;
        const hasActiveExecution = await this.ports.hasActiveByWorkflow(id);
        if (hasActiveExecution) {
          lines.push(`  • ${ name } — MISSED ${ previousFire.toISOString() } but an execution is already active — skipped`);
          continue;
        }
        if (dryRun) {
          lines.push(`  • ${ name } — MISSED: expected ${ previousFire.toISOString() } (dry-run, not dispatched)`);
          continue;
        }

        try {
          const result = await this.ports.dispatch(
            id,
            `Catch-up: the scheduled run of "${ name }" expected at ${ previousFire.toISOString() } was missed (app offline or scheduler dormant). Run it now.`,
            triggerKey,
          );
          if (result?.skipped === 'duplicate_schedule_slot') {
            lines.push(`  • ${ name } — ok: slot ${ previousFire.toISOString() } was claimed by another owner before dispatch`);
            continue;
          }
          if (result?.skipped) {
            lines.push(`  • ${ name } — skipped: ${ result.skipped } (no AI started)`);
            continue;
          }
          dispatchedCount++;
          lines.push(`  • ${ name } — MISSED ${ previousFire.toISOString() } → DISPATCHED (verify via workflow_executions)`);
        } catch (error) {
          lines.push(`  • ${ name } — MISSED ${ previousFire.toISOString() } but dispatch failed: ${ (error as Error).message }`);
        }
      }
    }

    return { lines, missedCount, dispatchedCount };
  }
}
