// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import type { RequestIdentity } from './auth.js';

import type { WorkflowStartRepository } from './Repositories/WorkflowStartRepository.js';

export { PostgresWorkflowStartRepository } from './Repositories/WorkflowStartRepository.js';
export type { WorkflowStartRepository } from './Repositories/WorkflowStartRepository.js';

export class WorkflowStartAuthorization {
  constructor(private readonly workflows: WorkflowStartRepository) {}

  async findStartableWorkflow(identity: RequestIdentity, workflowId: string, parentExecutionId?: string): Promise<any> {
    if (identity.kind === 'runner' && parentExecutionId !== identity.executionId) {
      throw new Error('runner may only start an explicitly linked child workflow');
    }
    const workflow = await this.workflows.findEnabledDesktopWorkflow(identity, workflowId);
    if (!workflow) throw new Error(`Enabled Desktop workflow "${ workflowId }" was not found`);
    return workflow;
  }
}
