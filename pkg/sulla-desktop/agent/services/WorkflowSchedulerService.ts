// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

// WorkflowSchedulerService.ts
//
// Scans production workflows in the Postgres `workflows` table for
// `schedule` trigger nodes, registers cron jobs via node-schedule, and
// fires routine execution directly through the shared `executeRoutine`
// helper when a cron trips.
//
// The old YAML-scan + chat-WebSocket handoff is gone — scheduled
// workflows now execute in-process without any frontend ack round-trip.

import schedule from 'node-schedule';

import { SCHEDULE_TRIGGER } from '@pkg/pages/editor/workflow/types';
import Logging from '@pkg/utils/logging';
import { WorkflowSchedulePolicy, WorkflowScheduleSlotKey } from '../../../../packages/workflow-engine/src/WorkflowSchedule';

// Persisted logger: with plain console, cron fires and scheduled-run failures
// never reached a log file, so a routine that silently stopped running (e.g.
// refused by singleton admission) left no trace anywhere.
const console = Logging.background;

// ── Types ──

interface ScheduleNode {
  id:    string;
  data?: {
    category?: string;
    subtype?:  string;
    label?:    string;
    config?:   Record<string, unknown>;
  };
}

interface ScheduledWorkflowJob {
  workflowId:     string;
  workflowName:   string;
  nodeId:         string;
  cronExpression: string;
  timezone:       string;
  job:            schedule.Job;
}

interface ProductionRow {
  attributes: {
    id:         string;
    name:       string;
    enabled?:   boolean;
    definition: Record<string, unknown>;
  };
}

interface InvalidScheduleDiagnostic {
  workflowId: string;
  workflowName: string;
  nodeId: string;
  diagnostic: string;
}

// ── Cron builder ──

/**
 * Convert user-friendly schedule config into a cron expression.
 *   every-minutes (1–59) → *\/N * * * *
 *   every-minutes (whole hours dividing the day) → minute 0 at each hour-step
 *   hourly                → M * * * *
 *   daily                 → M H * * *
 *   weekly                → M H * * D
 *   monthly               → M H D * *
 *
 * Exported so tools that reason about schedules (e.g. catch_up_schedules)
 * derive the exact same cron the scheduler arms — one source of truth.
 */
export function buildCronExpression(config: Record<string, unknown>): string | null {
  return new WorkflowSchedulePolicy().build(config).cronExpression;
}

// ── Singleton ──

let instance: WorkflowSchedulerService | null = null;

export function getWorkflowSchedulerService(): WorkflowSchedulerService {
  if (!instance) {
    instance = new WorkflowSchedulerService();
  }
  return instance;
}

// ── Service ──

export class WorkflowSchedulerService {
  private initialized = false;
  private scheduledJobs = new Map<string, ScheduledWorkflowJob>();
  private invalidSchedules: InvalidScheduleDiagnostic[] = [];
  private containerOwned = false;
  private recoveryMonitor: ReturnType<typeof setInterval> | null = null;
  private readonly schedulePolicy = new WorkflowSchedulePolicy();

  async initialize(): Promise<void> {
    if (this.initialized) return;

    this.initialized = true;
    await this.refresh();
    if (this.containerOwned) {
      try {
        const { getWorkflowManagerClient } = await import('./WorkflowManagerClient');
        await getWorkflowManagerClient().request('POST', '/v1/schedules/catch-up', {});
      } catch (err) {
        this.cancelAll();
        console.error('[WorkflowSchedulerService] Workflow manager refused catch-up; schedules remain fail-closed:', err);
      }
    } else {
      await this.catchUpMissedFires();
    }
    this.recoveryMonitor = setInterval(() => void this.takeContainerOwnershipIfHealthy(), 5_000);
    this.recoveryMonitor.unref();
  }

  /**
   * Recover fires that were missed while the app was off or the scheduler
   * dormant. node-schedule only fires crons that trip while the process is
   * running, so a cron time that passed during downtime is silently skipped
   * until its next occurrence — a whole week of drift for a weekly routine.
   *
   * This runs the exact same scan the `catch_up_schedules` tool exposes,
   * right after schedules are armed on boot, so recovery is automatic and
   * doesn't depend on an agent remembering to invoke the tool. It relies on
   * the FIRE_GRACE_MS tolerance in runCatchUpScan so an on-time-but-early
   * fire is never misread as missed and re-dispatched. Dispatch is otherwise
   * fire-and-forget and idempotent (a fire already present in
   * workflow_executions since the last expected occurrence is skipped), so
   * re-running on every boot is safe. Never throws into the boot path.
   */
  private async catchUpMissedFires(): Promise<void> {
    try {
      const { runCatchUpScan } = await import('@pkg/agent/tools/workflow/catch_up_schedules');
      const { missedCount, dispatchedCount } = await runCatchUpScan({});

      if (missedCount === 0) {
        console.log('[WorkflowSchedulerService] Catch-up scan: no missed fires');
      } else {
        console.log(`[WorkflowSchedulerService] Catch-up scan: ${ missedCount } missed fire(s), ${ dispatchedCount } dispatched`);
      }
    } catch (err) {
      console.warn('[WorkflowSchedulerService] Catch-up scan failed (schedules still armed):', err);
    }
  }

  /**
   * Re-scan production workflows in Postgres and rebuild the cron
   * registry. Called on `workflow-save` / promotion events.
   */
  async refresh(): Promise<void> {
    const { getWorkflowManagerClient } = await import('./WorkflowManagerClient');
    const manager = getWorkflowManagerClient();
    try {
      if (await manager.isHealthy(true)) {
        this.cancelAll();
        this.invalidSchedules = [];
        const result = await manager.request<{ invalidSchedules?: InvalidScheduleDiagnostic[] }>('POST', '/v1/schedules/refresh', {});
        this.invalidSchedules = result.invalidSchedules ?? [];
        this.containerOwned = true;
        console.log('[WorkflowSchedulerService] Workflow manager is healthy; in-process scheduling is disabled');
        return;
      }
    } catch (err) {
      this.cancelAll();
      this.containerOwned = true;
      throw err;
    }
    await this.enableFallback('workflow scheduling');
  }

  /**
   * Re-arm schedules AND recover any fires missed while the process was
   * suspended. Call this from the power `resume` handler.
   *
   * Boot catch-up (`initialize`) only helps when the app was fully OFF across
   * a cron: on wake from macOS sleep the same process resumes, `initialize`
   * is already `initialized`-guarded, and node-schedule silently recomputes
   * its frozen in-process timers forward — so a weekly cron that tripped while
   * asleep is lost to next week with nothing queued. Re-arming here guarantees
   * forward crons are correctly scheduled post-wake, and the catch-up scan
   * recovers the missed slot. Idempotent via the same FIRE_GRACE_MS +
   * since-last-fire guard as boot catch-up, so an on-time fire is never
   * double-dispatched. Never throws into the resume path.
   */
  async resumeCatchUp(): Promise<void> {
    await this.refresh();
    if (this.containerOwned) {
      try {
        const { getWorkflowManagerClient } = await import('./WorkflowManagerClient');
        await getWorkflowManagerClient().request('POST', '/v1/schedules/catch-up', {});
      } catch (err) {
        this.cancelAll();
        console.error('[WorkflowSchedulerService] Workflow manager refused resume catch-up; schedules remain fail-closed:', err);
      }
    } else {
      await this.catchUpMissedFires();
    }
  }

  /**
   * Cancel all scheduled workflow jobs and tear the service down.
   */
  shutdown(): void {
    this.cancelAll();
    if (this.recoveryMonitor) clearInterval(this.recoveryMonitor);
    this.recoveryMonitor = null;
    this.initialized = false;
    this.containerOwned = false;
    console.log('[WorkflowSchedulerService] Shut down');
  }

  /**
   * Get info about currently scheduled workflow jobs.
   */
  getScheduledJobs(): {
    workflowId:     string;
    workflowName:   string;
    nodeId:         string;
    cronExpression: string;
    timezone:       string;
    nextInvocation: string | null;
  }[] {
    return Array.from(this.scheduledJobs.values()).map(j => ({
      workflowId:     j.workflowId,
      workflowName:   j.workflowName,
      nodeId:         j.nodeId,
      cronExpression: j.cronExpression,
      timezone:       j.timezone,
      nextInvocation: j.job.nextInvocation()?.toISOString() ?? null,
    }));
  }

  getInvalidSchedules(): InvalidScheduleDiagnostic[] {
    return this.invalidSchedules.map(schedule => ({ ...schedule }));
  }

  // ── Private ──

  private async enableFallback(operation: string, err?: unknown): Promise<void> {
    const { getWorkflowManagerClient } = await import('./WorkflowManagerClient');

    getWorkflowManagerClient().logFallback(operation, err);
    this.containerOwned = false;
    await this.scanAndSchedule();
  }

  /**
   * A manager can finish starting after Desktop has already armed its recovery
   * scheduler. Transfer ownership as soon as it is usable, and also call this
   * at fire time so the two schedulers can never dispatch the same tick.
   */
  private async takeContainerOwnershipIfHealthy(): Promise<boolean> {
    if (this.containerOwned) return true;
    const { getWorkflowManagerClient } = await import('./WorkflowManagerClient');
    const manager = getWorkflowManagerClient();
    if (!await manager.isHealthy(true)) return false;
    try {
      const result = await manager.request<{ invalidSchedules?: InvalidScheduleDiagnostic[] }>('POST', '/v1/schedules/refresh', {});
      await manager.request('POST', '/v1/schedules/catch-up', {});
      this.cancelAll();
      this.invalidSchedules = result.invalidSchedules ?? [];
      this.containerOwned = true;
      console.log('[WorkflowSchedulerService] Workflow manager recovered; transferred schedule ownership and disabled in-process jobs');
      return true;
    } catch (err) {
      this.cancelAll();
      this.containerOwned = true;
      console.error('[WorkflowSchedulerService] Healthy workflow manager refused schedule ownership; schedules remain fail-closed:', err);
      return true;
    }
  }

  /**
   * Query the DB for production workflows and (re)register a cron job
   * for each `trigger`/`schedule` node in their definitions. Wipes
   * existing jobs first so refreshes don't double-schedule.
   *
   * Dynamic import keeps the Postgres layer out of the main-process
   * startup bundle — same pattern as sullaWorkflowEvents.ts and
   * sullaRoutineTemplateEvents.ts.
   */
  private async scanAndSchedule(): Promise<void> {
    this.cancelAll();
    this.invalidSchedules = [];

    let rows: ProductionRow[] = [];
    try {
      const { WorkflowModel } = await import('@pkg/agent/database/models/WorkflowModel');
      rows = (await WorkflowModel.listByStatus('production')) as unknown as ProductionRow[];
    } catch (err) {
      console.warn('[WorkflowSchedulerService] Failed to load production workflows from DB:', err);
      return;
    }

    let count = 0;
    for (const row of rows) {
      // listByStatus only filters on status — respect the enabled flag here
      // so disabling a production workflow actually stops its cron.
      if (row.attributes.enabled === false) continue;

      const { id, name } = row.attributes;
      const definition = row.attributes.definition || {};
      const nodes = Array.isArray((definition as any).nodes) ? (definition as any).nodes as ScheduleNode[] : [];

      for (const node of nodes) {
        if (node?.data?.category !== SCHEDULE_TRIGGER.category || node?.data?.subtype !== SCHEDULE_TRIGGER.subtype) continue;
        if (this.registerScheduleNode(id, name, node)) count++;
      }
    }

    console.log(`[WorkflowSchedulerService] Registered ${ count } schedule trigger(s) from ${ rows.length } production workflow(s)`);
  }

  private registerScheduleNode(
    workflowId:   string,
    workflowName: string,
    node:         ScheduleNode,
  ): boolean {
    const config = node.data?.config || {};
    const { cronExpression, diagnostic } = this.schedulePolicy.build(config);

    if (!cronExpression) {
      const issue = {
        workflowId,
        workflowName,
        nodeId:     node.id,
        diagnostic: diagnostic ?? 'Invalid schedule configuration.',
      };
      this.invalidSchedules.push(issue);
      console.warn(`[WorkflowSchedulerService] Skipping schedule trigger "${ node.data?.label ?? node.id }" in "${ workflowName }" — ${ issue.diagnostic }`);
      return false;
    }

    const defaultTimezone = this.defaultTimezone();
    const { timezone, diagnostic: timezoneDiagnostic } = this.schedulePolicy.resolveTimezone(config, defaultTimezone);
    if (!timezone) {
      const issue = { workflowId, workflowName, nodeId: node.id, diagnostic: timezoneDiagnostic ?? 'Invalid schedule timezone.' };
      this.invalidSchedules.push(issue);
      console.warn(`[WorkflowSchedulerService] Skipping schedule trigger "${ node.data?.label ?? node.id }" in "${ workflowName }" — ${ issue.diagnostic }`);
      return false;
    }
    const jobKey = `${ workflowId }:${ node.id }`;

    const job = schedule.scheduleJob(
      { rule: cronExpression, tz: timezone },
      async(fireDate: Date) => {
        console.log(`[WorkflowSchedulerService] Cron fired for workflow "${ workflowName }" (node ${ node.id })`);
        try {
          const { getModelProviderService } = await import('./ModelProviderService');
          if (!getModelProviderService().getPrimaryProvider().trim()) {
            console.log(`[WorkflowSchedulerService] Skipped scheduled run of "${ workflowName }": no AI provider is connected`);
            return;
          }
          if (await this.takeContainerOwnershipIfHealthy()) {
            console.log(`[WorkflowSchedulerService] Skipped local fire for "${ workflowName }" because the manager owns schedules`);
            return;
          }
          // Dynamic import — avoids a hard cycle between the scheduler
          // (agent-layer) and the routine execution helper (main-layer).
          const { executeRoutine } = await import('@pkg/main/sullaRoutineTemplateEvents');
          const triggerKey = new WorkflowScheduleSlotKey(workflowId, node.id, fireDate).value();
          const result = await executeRoutine(workflowId, `Scheduled trigger fired for routine ${ workflowName }`, { triggerKey });
          if (result?.skipped) {
            console.log(`[WorkflowSchedulerService] Scheduled run of "${ workflowName }" skipped: ${ result.skipped }`);
          }
        } catch (err) {
          console.error(`[WorkflowSchedulerService] Failed to execute scheduled routine "${ workflowName }":`, err);
        }
      },
    );

    if (!job) {
      const issue = { workflowId, workflowName, nodeId: node.id, diagnostic: `Could not arm cron "${ cronExpression }" in timezone "${ timezone }".` };
      this.invalidSchedules.push(issue);
      console.warn(`[WorkflowSchedulerService] Skipping schedule trigger "${ node.data?.label ?? node.id }" in "${ workflowName }" — ${ issue.diagnostic }`);
      return false;
    }

    this.scheduledJobs.set(jobKey, {
      workflowId,
      workflowName,
      nodeId: node.id,
      cronExpression,
      timezone,
      job,
    });

    const next = job.nextInvocation();
    console.log(`[WorkflowSchedulerService] Scheduled "${ workflowName }" (${ cronExpression } ${ timezone }) — next: ${ next?.toISOString() ?? 'none' }`);

    return true;
  }

  private cancelAll(): void {
    for (const [key, { job }] of this.scheduledJobs) {
      job.cancel();
      console.log(`[WorkflowSchedulerService] Cancelled job: ${ key }`);
    }
    this.scheduledJobs.clear();
    this.invalidSchedules = [];
  }

  private defaultTimezone(): string {
    return Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC';
  }
}
