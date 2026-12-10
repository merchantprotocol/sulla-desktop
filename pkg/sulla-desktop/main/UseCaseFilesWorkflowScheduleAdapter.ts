// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

export interface UseCaseWorkflowScheduleRefresher {
  archiveWorkflow(workflowId: string): Promise<void>;
  refresh(): Promise<void>;
}

/** Routes archive side effects through the workflow manager and reuses the runtime scheduler refresh. */
export class UseCaseFilesWorkflowScheduleAdapter implements UseCaseWorkflowScheduleRefresher {
  async archiveWorkflow(workflowId: string): Promise<void> {
    const { getWorkflowManagerClient } = await import('@pkg/agent/services/WorkflowManagerClient');
    const manager = getWorkflowManagerClient();
    if (!await manager.isHealthy(true)) throw new Error('Workflow manager is unavailable; active runner archival was not confirmed');
    await manager.request('PATCH', `/v1/workflows/${ encodeURIComponent(workflowId) }/status`, { status: 'archive' });
  }

  async refresh(): Promise<void> {
    const { getWorkflowSchedulerService } = await import('@pkg/agent/services/WorkflowSchedulerService');
    await getWorkflowSchedulerService().refresh();
  }
}
