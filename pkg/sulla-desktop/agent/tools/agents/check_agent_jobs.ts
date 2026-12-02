// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { BaseTool, ToolResponse } from '../base';
import { agentJobProvider } from '../../app/Providers/AgentJobServiceProvider';
import type { AgentFleetProjectionService } from '../../app/Services/AgentFleetProjectionService';
import type { FleetJobView } from '../../app/Services/AgentFleetTypes';
import { AgentFleetTreeFormatter } from '../../app/Formatters/AgentFleetTreeFormatter';
import { PullRequestReferenceExtractor } from '../../app/Formatters/PullRequestReferenceExtractor';

export class CheckAgentJobsWorker extends BaseTool {
  name = '';
  description = '';

  constructor(
    private readonly fleet: AgentFleetProjectionService = agentJobProvider.fleet,
    private readonly tree = new AgentFleetTreeFormatter(new PullRequestReferenceExtractor()),
  ) { super(); }

  /** Container admission is process-local, so project it only into this read response. */
  private async withContainerAdmissionStatus(job: FleetJobView): Promise<FleetJobView> {
    const { agentContainerSlotOwnerKey, getAgentContainerSlotAdmission } = await import('../../services/AgentContainerSlotAdmission');
    const admission = getAgentContainerSlotAdmission();
    if (!admission) return job;

    return {
      ...job,
      tasks: job.tasks.map(task => {
        const statusText = admission.status(agentContainerSlotOwnerKey(job.jobId, task.taskIndex));

        return statusText ? { ...task, statusText } : task;
      }),
    };
  }

  protected async _validatedCall(input: any): Promise<ToolResponse> {
    const jobId = String(input.jobId ?? '').trim();
    const callerThreadId = String((this.state as any)?.metadata?.threadId ?? '').trim() || undefined;
    if (input.view === 'implementation_source') {
      const { productOwnerWorkflow } = await import('../../services/ProductOwnerWorkflow');
      const source = !jobId && callerThreadId && await productOwnerWorkflow.readAssignedImplementationSource(callerThreadId);
      return source
        ? { successBoolean: true, responseString: JSON.stringify(source) }
        : { successBoolean: false, responseString: 'No saved implementation is assigned to this review or acceptance task.' };
    }
    if (jobId) {
      // Explicit history lookup remains global for backwards compatibility.
      const projectedJob = await this.fleet.job(jobId);
      if (!projectedJob) {
        return {
          successBoolean: false,
          responseString: `Job "${ jobId }" not found. It may not exist or may have been explicitly pruned after the retention period.`,
        };
      }
      // The read succeeded: a failed/stopped job status is data in the payload, not a tool failure.
      const job = await this.withContainerAdmissionStatus(projectedJob);
      return { successBoolean: true, responseString: JSON.stringify(job, null, 2) };
    }

    const scope = input.scope === 'all' ? 'all' : 'mine';
    const projectedJobs = await this.fleet.list({
      scope,
      callerThreadId,
      limit: Math.min(100, Math.max(1, Math.trunc(Number(input.limit)) || 25)),
      includeFinished: input.includeFinished !== false,
    });
    if (projectedJobs.length === 0) return { successBoolean: true, responseString: 'No active or recent async agent jobs.' };
    const jobs = await Promise.all(projectedJobs.map(job => this.withContainerAdmissionStatus(job)));
    if (input.view === 'tree') return { successBoolean: true, responseString: JSON.stringify(this.tree.format(jobs), null, 2) };
    return { successBoolean: true, responseString: JSON.stringify({ count: jobs.length, jobs }, null, 2) };
  }
}
