// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import type { Pool } from 'pg';

export interface WorkflowRunnerIdentity {
  executionId:    string;
  issuer:         string;
  subject:        string;
  authorityId:    string | null;
  organizationId: string | null;
}

export interface WorkflowRunTokenRepository {
  create(tokenHash: string, executionId: string): Promise<void>;
  findActive(tokenHash: string): Promise<WorkflowRunnerIdentity | null>;
  findForAdmission?(tokenHash: string): Promise<WorkflowRunnerIdentity | null>;
}

export class PostgresWorkflowRunTokenRepository implements WorkflowRunTokenRepository {
  constructor(private readonly pool: Pick<Pool, 'query'>) {}

  async create(tokenHash: string, executionId: string): Promise<void> {
    await this.pool.query(
      `WITH revoked AS (
         DELETE FROM workflow_run_tokens WHERE execution_id=$2 RETURNING token_hash
       )
       INSERT INTO workflow_run_tokens (token_hash, execution_id) VALUES ($1, $2)`,
      [tokenHash, executionId],
    );
  }

  async findActive(tokenHash: string): Promise<WorkflowRunnerIdentity | null> {
    const row = (await this.pool.query(
      `SELECT e.execution_id,e.owner_issuer,e.owner_subject,e.authority_id,e.organization_id
         FROM workflow_run_tokens t
         JOIN workflow_executions e ON e.execution_id=t.execution_id
        WHERE t.token_hash=$1 AND e.status='running'`,
      [tokenHash],
    )).rows[0] as Record<string, unknown> | undefined;

    if (typeof row?.execution_id !== 'string' || typeof row.owner_issuer !== 'string' || typeof row.owner_subject !== 'string') return null;
    return {
      executionId:    row.execution_id,
      issuer:         row.owner_issuer,
      subject:        row.owner_subject,
      authorityId:    typeof row.authority_id === 'string' ? row.authority_id : null,
      organizationId: typeof row.organization_id === 'string' ? row.organization_id : null,
    };
  }

  /** Resolve a token after its own run suspends/settles, only for slot-release notifications. */
  async findForAdmission(tokenHash: string): Promise<WorkflowRunnerIdentity | null> {
    const row = (await this.pool.query(
      `SELECT e.execution_id,e.owner_issuer,e.owner_subject,e.authority_id,e.organization_id
         FROM workflow_run_tokens t
         JOIN workflow_executions e ON e.execution_id=t.execution_id
        WHERE t.token_hash=$1 AND e.updated_at >= NOW() - INTERVAL '10 minutes'`,
      [tokenHash],
    )).rows[0] as Record<string, unknown> | undefined;
    if (typeof row?.execution_id !== 'string' || typeof row.owner_issuer !== 'string' || typeof row.owner_subject !== 'string') return null;
    return {
      executionId:    row.execution_id,
      issuer:         row.owner_issuer,
      subject:        row.owner_subject,
      authorityId:    typeof row.authority_id === 'string' ? row.authority_id : null,
      organizationId: typeof row.organization_id === 'string' ? row.organization_id : null,
    };
  }
}
