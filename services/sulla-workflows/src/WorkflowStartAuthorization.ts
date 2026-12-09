// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import type { Pool } from 'pg';

import type { RequestIdentity } from './auth.js';

export interface WorkflowStartRepository {
  findEnabledDesktopWorkflow(identity: RequestIdentity, workflowId: string): Promise<any | null>;
}

export class PostgresWorkflowStartRepository implements WorkflowStartRepository {
  constructor(private readonly pool: Pick<Pool, 'query'>) {}

  async findEnabledDesktopWorkflow(identity: RequestIdentity, workflowId: string): Promise<any | null> {
    return (await this.pool.query(
      `SELECT * FROM workflows
       WHERE (id=$5 OR definition->>'slug'=$5) AND enabled=TRUE AND status <> 'archive' AND location='desktop'
         AND owner_issuer=$1 AND owner_subject=$2
         AND authority_id IS NOT DISTINCT FROM $3::uuid
         AND organization_id IS NOT DISTINCT FROM $4::uuid
       LIMIT 1`,
      [identity.issuer, identity.subject, identity.authorityId, identity.organizationId, workflowId],
    )).rows[0] ?? null;
  }
}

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
