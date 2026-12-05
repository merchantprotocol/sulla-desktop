// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { identityParams, type RequestIdentity } from './identityScope.js';
import {
  WorkflowScheduleArmer,
  WorkflowSchedulePolicy,
  WorkflowScheduleSlotKey,
  type WorkflowScheduleJob,
  type WorkflowScheduleScheduler,
} from '../../../packages/workflow-engine/src/WorkflowSchedule.js';
import type { ManagerWorkflowScheduleRecord, ManagerWorkflowScheduleRepository } from './Repositories/ManagerWorkflowScheduleRepository.js';

export interface ManagerWorkflowScheduleDiagnostic {
  workflowId: string;
  workflowName: string;
  nodeId: string;
  diagnostic: string;
}

export interface ManagerWorkflowArmedSchedule {
  workflowId: string;
  workflowName: string;
  nodeId: string;
  cronExpression: string;
  timezone: string;
  nextInvocation: string | null;
}

export interface ManagerWorkflowScheduleRunInput {
  workflowId: string;
  message: string;
  triggerKey: string;
}

export interface ManagerWorkflowScheduleServicePorts {
  identityForWorkflow(workflow: ManagerWorkflowScheduleRecord): RequestIdentity;
  startRun(input: ManagerWorkflowScheduleRunInput, identity: RequestIdentity): Promise<unknown>;
  onScheduleError?(registryKey: string, error: unknown): void;
  onInvalidSchedule?(workflowId: string, nodeId: string, diagnostic: string): void;
}

interface ScheduledWorkflowJob {
  job: WorkflowScheduleJob;
  identity: RequestIdentity;
}

interface ScheduleTriggerNode {
  id: string;
  data?: {
    category?: unknown;
    subtype?: unknown;
    label?: unknown;
    config?: Record<string, unknown>;
  };
}

/** Owns the manager's refresh, registration, next-fire reporting and cancellation path. */
export class ManagerWorkflowScheduleService {
  private readonly armer: WorkflowScheduleArmer;
  private readonly jobs = new Map<string, ScheduledWorkflowJob>();

  constructor(
    private readonly repository: Pick<ManagerWorkflowScheduleRepository, 'listProductionWorkflows'>,
    scheduler: WorkflowScheduleScheduler,
    private readonly ports: ManagerWorkflowScheduleServicePorts,
    policy: WorkflowSchedulePolicy = new WorkflowSchedulePolicy(),
  ) {
    this.armer = new WorkflowScheduleArmer(scheduler, policy);
  }

  cancel(visibleTo?: RequestIdentity): void {
    for (const [key, scheduled] of this.jobs) {
      if (!visibleTo || this.sameIdentity(scheduled.identity, visibleTo)) {
        scheduled.job.cancel();
        this.jobs.delete(key);
      }
    }
  }

  async refresh(
    visibleTo?: RequestIdentity,
    invalidSchedules: ManagerWorkflowScheduleDiagnostic[] = [],
  ): Promise<ManagerWorkflowArmedSchedule[]> {
    this.cancel(visibleTo);
    const workflows = await this.repository.listProductionWorkflows(visibleTo);
    const armed: ManagerWorkflowArmedSchedule[] = [];

    for (const workflow of workflows) {
      for (const candidate of workflow.definition?.nodes ?? []) {
        const node = candidate as ScheduleTriggerNode | null;
        if (!node || typeof node.id !== 'string' || node.data?.category !== 'trigger' || node.data?.subtype !== 'schedule') continue;
        const nodeId = node.id;
        const config = node.data.config ?? {};
        const registryKey = WorkflowScheduleSlotKey.registryKey(workflow.id, nodeId);
        const identity = this.ports.identityForWorkflow(workflow);
        const registration = this.armer.arm(config, 'UTC', async(fireDate: Date) => {
          const triggerKey = new WorkflowScheduleSlotKey(workflow.id, nodeId, fireDate, config).value();
          const label = typeof node.data?.label === 'string' ? node.data.label : nodeId;
          try {
            await this.ports.startRun({
              workflowId: workflow.id,
              message: `Scheduled trigger ${ label }`,
              triggerKey,
            }, identity);
          } catch (error) {
            this.ports.onScheduleError?.(registryKey, error);
          }
        });

        if (!registration.job || !registration.cronExpression || !registration.timezone) {
          const diagnostic = registration.diagnostic ?? 'Invalid schedule configuration.';
          invalidSchedules.push({ workflowId: workflow.id, workflowName: workflow.name, nodeId, diagnostic });
          this.ports.onInvalidSchedule?.(workflow.id, nodeId, diagnostic);
          continue;
        }

        this.jobs.set(registryKey, { job: registration.job, identity });
        armed.push({
          workflowId: workflow.id,
          workflowName: workflow.name,
          nodeId,
          cronExpression: registration.cronExpression,
          timezone: registration.timezone,
          nextInvocation: registration.job.nextInvocation()?.toISOString() ?? null,
        });
      }
    }

    return armed;
  }

  private sameIdentity(left: RequestIdentity, right: RequestIdentity): boolean {
    const leftValues = identityParams(left);
    const rightValues = identityParams(right);
    return leftValues.every((value, index) => value === rightValues[index]);
  }
}
