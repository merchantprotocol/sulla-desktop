// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import crypto from 'node:crypto';

import type { Pool } from 'pg';

import { issueCapabilityToken } from '../../../packages/runtime-protocol/src/capabilityToken.js';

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
}

export class PostgresWorkflowRunTokenRepository implements WorkflowRunTokenRepository {
  constructor(private readonly pool: Pick<Pool, 'query'>) {}

  async create(tokenHash: string, executionId: string): Promise<void> {
    await this.pool.query(
      'INSERT INTO workflow_run_tokens (token_hash, execution_id) VALUES ($1, $2)',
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
}

export class WorkflowRunCredentials {
  constructor(
    private readonly repository: WorkflowRunTokenRepository,
    private readonly capabilitySigningKey: string | Buffer,
  ) {}

  async issueRunnerCredential(executionId: string): Promise<string> {
    const token = crypto.randomBytes(32).toString('base64url');
    await this.repository.create(this.hash(token), executionId);
    return token;
  }

  authenticateRunner(token: string): Promise<WorkflowRunnerIdentity | null> {
    return token ? this.repository.findActive(this.hash(token)) : Promise.resolve(null);
  }

  issueToolCapability(identity: WorkflowRunnerIdentity, scope: string): string {
    if (!this.capabilitySigningKey) throw new Error('Workflow manager requires SULLA_CAPABILITY_SIGNING_KEY or SULLA_API_TOKEN');
    return issueCapabilityToken({
      sub:                   identity.subject,
      org_id:                identity.organizationId ?? undefined,
      agent_id:              `workflow:${ identity.executionId }`,
      workflow_execution_id: identity.executionId,
      scopes:                [scope],
      expiresInSeconds:      3600,
    }, this.capabilitySigningKey, 'sulla-workflow-manager');
  }

  private hash(token: string): string {
    return crypto.createHash('sha256').update(token).digest('hex');
  }
}
