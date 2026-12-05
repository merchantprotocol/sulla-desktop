// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import type { Pool } from 'pg';

import { identityParams, identitySql, type RequestIdentity } from '../identityScope.js';
import { WorkflowConcurrencyLimitError } from '../WorkflowConcurrencyLimitError.js';

export interface ManagerWorkflowRunAdmissionRepositoryInput {
  executionId: string;
  workflowId: string;
  workflowName: string;
  workflowSlug: string;
  autoRestart: boolean;
  triggerInput: string | null;
  parentExecutionId: string | null;
  triggerKey: string | null;
  playbookState: unknown;
  maxConcurrentRuns: number;
  identity: RequestIdentity;
}

export type ManagerWorkflowRunAdmissionRepositoryResult =
  | { admitted: true; executionId: string; deduplicated?: false }
  | { admitted: false; executionId: string; runnerId: string | null; deduplicated: true };

/** Owns the workflow-manager execution persistence and durable-slot boundary. */
export class ManagerWorkflowRunAdmissionRepository {
  constructor(private readonly pool: Pick<Pool, 'connect' | 'query'>) {}

  async releasePreDispatchClaim(executionId: string, error: unknown): Promise<void> {
    await this.pool.query(
      `UPDATE workflow_executions
          SET status='failed', trigger_key=NULL, completed_at=NOW(), terminal_at=NOW(),
              terminal_reason='workflow_started event failed before dispatch', error=$2, updated_at=NOW()
        WHERE execution_id=$1 AND status='running' AND runner_id IS NULL AND owner_id IS NULL`,
      [executionId, error instanceof Error ? error.message : String(error)],
    ).catch(releaseError => console.error('[workflow-manager] Could not release pre-dispatch schedule claim:', releaseError));
  }

  async admit(input: ManagerWorkflowRunAdmissionRepositoryInput): Promise<ManagerWorkflowRunAdmissionRepositoryResult> {
    const client = await this.pool.connect();
    let inserted: { rowCount: number | null } | undefined;
    const scopedIdentity = identityParams(input.identity);

    try {
      await client.query('BEGIN');
      await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [`workflow-admission:${ input.workflowId }`]);

      if (input.triggerKey) {
        const scopedExisting = await client.query<{ execution_id: string; runner_id: string | null; workflow_id: string }>(
          `SELECT execution_id,runner_id,workflow_id FROM workflow_executions
            WHERE trigger_key=$5 AND ${ identitySql }`,
          [...scopedIdentity, input.triggerKey],
        );
        if (scopedExisting.rows[0]) {
          if (scopedExisting.rows[0].workflow_id !== input.workflowId) {
            throw new Error('Schedule trigger key conflicts with another workflow.');
          }
          await client.query('COMMIT');
          return {
            admitted: false,
            executionId: scopedExisting.rows[0].execution_id,
            runnerId: scopedExisting.rows[0].runner_id,
            deduplicated: true,
          };
        }

        // The slot is globally unique, but a retry owned by another identity
        // must not reveal that identity's execution or runner identifier.
        const crossOwnerExisting = await client.query<{ workflow_id: string }>(
          'SELECT workflow_id FROM workflow_executions WHERE trigger_key=$1', [input.triggerKey],
        );
        if (crossOwnerExisting.rows[0]) {
          if (crossOwnerExisting.rows[0].workflow_id !== input.workflowId) {
            throw new Error('Schedule trigger key conflicts with another workflow.');
          }
          await client.query('COMMIT');
          return { admitted: false, executionId: '', runnerId: '', deduplicated: true };
        }
      }

      const active = await client.query<{
        execution_id: string;
        owner_issuer: string | null;
        owner_subject: string | null;
        authority_id: string | null;
        organization_id: string | null;
      }>(
        `SELECT execution_id,owner_issuer,owner_subject,authority_id,organization_id FROM workflow_executions
          WHERE workflow_id=$1 AND status IN ('running','suspended')
          ORDER BY started_at ASC LIMIT $2`,
        [input.workflowId, input.maxConcurrentRuns],
      );
      if (active.rows.length >= input.maxConcurrentRuns) {
        const visibleExecutionIds = active.rows.filter(row =>
          row.owner_issuer === input.identity.issuer &&
          row.owner_subject === input.identity.subject &&
          row.authority_id === input.identity.authorityId &&
          row.organization_id === input.identity.organizationId,
        ).map(row => row.execution_id);
        throw new WorkflowConcurrencyLimitError(input.maxConcurrentRuns, visibleExecutionIds);
      }

      inserted = await client.query(
        `INSERT INTO workflow_executions
           (execution_id, workflow_id, workflow_name, workflow_slug, status, auto_restart,
            trigger_input, parent_execution_id, trigger_key, playbook_state,
            owner_issuer,owner_subject,authority_id,organization_id,started_at,updated_at)
         VALUES ($1,$2,$3,$4,'running',$13,$5,$6,$7,$8::jsonb,$9,$10,$11,$12,NOW(),NOW())
         ON CONFLICT (trigger_key) WHERE trigger_key IS NOT NULL DO NOTHING
         RETURNING execution_id`,
        [input.executionId, input.workflowId, input.workflowName, input.workflowSlug,
          input.triggerInput, input.parentExecutionId, input.triggerKey, JSON.stringify(input.playbookState),
          ...scopedIdentity, input.autoRestart],
      );
      await client.query('COMMIT');
    } catch (error) {
      await client.query('ROLLBACK');
      throw error;
    } finally {
      client.release();
    }

    if (input.triggerKey && !inserted?.rowCount) {
      // Close the race where a different owner claimed the slot after the
      // transactional read. This read intentionally omits execution_id.
      const crossOwnerWinner = await this.pool.query<{ workflow_id: string }>(
        'SELECT workflow_id FROM workflow_executions WHERE trigger_key=$1', [input.triggerKey],
      );
      if (crossOwnerWinner.rows[0]?.workflow_id === input.workflowId) {
        return { admitted: false, executionId: '', runnerId: '', deduplicated: true };
      }
      throw new Error('Schedule trigger key conflicts with another workflow.');
    }

    return { admitted: true, executionId: input.executionId };
  }
}
