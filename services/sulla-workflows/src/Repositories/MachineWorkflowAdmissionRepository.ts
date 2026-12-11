// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import type { Pool, PoolClient } from 'pg';

export interface WorkflowAdmissionRun {
  execution_id: string;
  workflow_id: string;
  workflow_name: string | null;
}

export interface WorkflowAdmissionCounts {
  running: number;
  queued: number;
}

/** Owns Postgres reads and transitions used by machine-wide workflow admission. */
export class MachineWorkflowAdmissionRepository {
  constructor(private readonly pool: Pool) {}

  /** SullaSettingsModel stores JSON-cast values as serialized text in this table. */
  async readBudgetPolicy(client?: PoolClient): Promise<unknown> {
    let row: { value: string | null } | undefined;
    try {
      const result = client
        ? await client.query<{ value: string | null }>('SELECT value FROM sulla_settings WHERE property=$1', ['budgetPolicy'])
        : await this.pool.query<{ value: string | null }>('SELECT value FROM sulla_settings WHERE property=$1', ['budgetPolicy']);
      row = result.rows[0];
    } catch (error) {
      if ((error as { code?: string })?.code === '42P01') return null;
      throw error;
    }
    if (typeof row?.value !== 'string') return null;
    try { return JSON.parse(row.value) as unknown } catch { return null }
  }

  async counts(): Promise<WorkflowAdmissionCounts> {
    const row = (await this.pool.query<{ running: string | number; queued: string | number }>(
      `SELECT COUNT(*) FILTER (WHERE e.status='running' AND e.parent_execution_id IS NULL)::int AS running,
              COUNT(*) FILTER (WHERE e.status='queued')::int AS queued
         FROM workflow_executions e
         JOIN workflows w ON w.id=e.workflow_id
        WHERE w.location='desktop'`,
    )).rows[0];
    return { running: Number(row?.running ?? 0), queued: Number(row?.queued ?? 0) };
  }

  async lockMachine(client: PoolClient): Promise<void> {
    await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', ['workflow-admission:machine']);
  }

  async countRunningTopLevel(client: PoolClient): Promise<number> {
    const row = (await client.query<{ count: string | number }>(
      `SELECT COUNT(*)::int AS count
         FROM workflow_executions e
         JOIN workflows w ON w.id=e.workflow_id
        WHERE e.status='running' AND e.parent_execution_id IS NULL AND w.location='desktop'`,
    )).rows[0];
    return Number(row?.count ?? 0);
  }

  async hasEligibleQueuedTopLevel(client: PoolClient): Promise<boolean> {
    const row = (await client.query<{ queued: boolean }>(
      `SELECT EXISTS (
         SELECT 1 FROM workflow_executions e
         JOIN workflows w ON w.id=e.workflow_id
        WHERE e.status='queued' AND e.parent_execution_id IS NULL
          AND w.location='desktop' AND w.enabled=TRUE AND w.status <> 'archive'
       ) AS queued`,
    )).rows[0];
    return row?.queued === true;
  }

  async runStatus(executionId: string): Promise<string | null> {
    const row = (await this.pool.query<{ status: string }>(
      'SELECT status FROM workflow_executions WHERE execution_id=$1', [executionId],
    )).rows[0];
    return row?.status ?? null;
  }

  /** A promoted row that failed before ownership/runner assignment must not hold a machine slot. */
  async failUnownedRunnerLaunch(executionId: string): Promise<WorkflowAdmissionRun | null> {
    const row = (await this.pool.query<WorkflowAdmissionRun>(
      `UPDATE workflow_executions
          SET status='failed',auto_restart=FALSE,completed_at=COALESCE(completed_at,NOW()),
              terminal_at=COALESCE(terminal_at,NOW()),terminal_reason='runner_launch_failed',
              error=COALESCE(error,'runner_launch_failed'),updated_at=NOW()
        WHERE execution_id=$1 AND status='running' AND parent_execution_id IS NULL
          AND runner_id IS NULL AND owner_id IS NULL
        RETURNING execution_id,workflow_id,workflow_name`, [executionId],
    )).rows[0];
    return row ?? null;
  }

  async failUnlaunchableQueued(client: PoolClient): Promise<WorkflowAdmissionRun[]> {
    return (await client.query<WorkflowAdmissionRun>(
      `UPDATE workflow_executions e
          SET status='failed',auto_restart=FALSE,completed_at=COALESCE(completed_at,NOW()),
              terminal_at=COALESCE(terminal_at,NOW()),terminal_reason='workflow_unavailable',
              error=COALESCE(error,'workflow_unavailable'),updated_at=NOW()
        WHERE e.status='queued' AND e.parent_execution_id IS NULL
          AND (e.owner_issuer IS NULL OR e.owner_subject IS NULL OR e.runner_id IS NOT NULL
               OR e.owner_id IS NOT NULL OR e.lease_token IS NOT NULL
               OR NOT EXISTS (
                 SELECT 1 FROM workflows w
                  WHERE w.id=e.workflow_id AND w.location='desktop' AND w.enabled=TRUE AND w.status <> 'archive'
               ))
        RETURNING e.execution_id,e.workflow_id,e.workflow_name`,
    )).rows;
  }

  async promoteQueued(client: PoolClient, limit: number): Promise<WorkflowAdmissionRun[]> {
    const candidates = (await client.query<WorkflowAdmissionRun>(
      `SELECT e.execution_id,e.workflow_id,e.workflow_name
         FROM workflow_executions e
         JOIN workflows w ON w.id=e.workflow_id
        WHERE e.status='queued' AND e.parent_execution_id IS NULL
          AND w.location='desktop' AND w.enabled=TRUE AND w.status <> 'archive'
        ORDER BY e.created_at ASC,e.started_at ASC,e.execution_id ASC
        LIMIT $1 FOR UPDATE OF e SKIP LOCKED`, [limit],
    )).rows;
    const promoted: WorkflowAdmissionRun[] = [];
    for (const candidate of candidates) {
      const row = (await client.query<WorkflowAdmissionRun>(
        `UPDATE workflow_executions SET status='running',started_at=NOW(),updated_at=NOW()
          WHERE execution_id=$1 AND status='queued' AND parent_execution_id IS NULL
          RETURNING execution_id,workflow_id,workflow_name`, [candidate.execution_id],
      )).rows[0];
      if (row) promoted.push(row);
    }
    return promoted;
  }

  async withTransaction<T>(action: (client: PoolClient) => Promise<T>): Promise<T> {
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      const result = await action(client);
      await client.query('COMMIT');
      return result;
    } catch (error) {
      await client.query('ROLLBACK');
      throw error;
    } finally {
      client.release();
    }
  }
}
