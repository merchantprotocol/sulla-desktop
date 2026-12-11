// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
import { getUsageSummary } from '../../usage/providerUsage';
import { getRunningWorkerCount } from '../agents/jobRegistry';
import { budgetPolicyService } from '../../services/BudgetPolicyService';
import { WorkflowExecutionCountRepository } from '../../app/Repositories/WorkflowExecutionCountRepository';
import { BaseTool, type ToolResponse } from '../base';

export class BudgetStatusWorker extends BaseTool {
  name = '';
  description = 'Read Budgeter policy, workflow-job counts, running agent count, and provider limits.';

  constructor(private readonly workflowExecutionCounts = new WorkflowExecutionCountRepository()) { super(); }

  protected async _validatedCall(): Promise<ToolResponse> {
    const policy = await budgetPolicyService.read();
    const workflowJobs: { limit: number | null; running: number | null; queued: number | null } = {
      limit: policy?.machine?.max_concurrent_workers ?? null,
      running: null as number | null,
      queued: null as number | null,
    };
    const agents = { running: null as number | null };
    let providerLimits: unknown = null;
    const errors: string[] = [];

    try {
      const counts = await this.workflowExecutionCounts.count();
      workflowJobs.running = counts.running;
      workflowJobs.queued = counts.queued;
    } catch {
      errors.push('Workflow job counts are unavailable because the database read failed.');
    }
    try {
      agents.running = await getRunningWorkerCount();
    } catch {
      errors.push('The running agent count is unavailable because the database read failed.');
    }
    try {
      providerLimits = (await getUsageSummary(168)).limits;
    } catch {
      errors.push('Provider limits are unavailable because the usage read failed.');
    }

    const payload = {
      policy,
      workflowJobs,
      workflowJobsNote: 'limit caps how many new top-level workflow runs start at once; extra runs wait in order. Child runs and resumed (previously suspended) runs are not held back, so running can briefly read above limit. Agents are never limited by it.',
      agents,
      providerLimits,
      ...(errors.length ? { error: errors.join(' ') } : {}),
    };
    return { successBoolean: true, responseString: JSON.stringify(payload, null, 2), result: payload };
  }
}
