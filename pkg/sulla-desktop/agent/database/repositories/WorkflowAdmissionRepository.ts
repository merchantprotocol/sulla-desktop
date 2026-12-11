// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import type { PoolClient } from 'pg';

/** Owns the SQL reads and advisory locks used by in-process workflow admission. */
export class WorkflowAdmissionRepository {
  async lockWorkflow(client: PoolClient, workflowId: string): Promise<void> {
    await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [`workflow-admission:${ workflowId }`]);
  }

  async lockMachine(client: PoolClient): Promise<void> {
    await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', ['workflow-admission:machine']);
  }

  async readMachineCap(client: PoolClient): Promise<number | null> {
    let row: { value: string | null } | undefined;
    try {
      row = (await client.query<{ value: string | null }>(
        'SELECT value FROM sulla_settings WHERE property=$1', ['budgetPolicy'],
      )).rows[0];
    } catch (error) {
      if ((error as { code?: string })?.code === '42P01') return null;
      throw error;
    }
    if (typeof row?.value !== 'string') return null;

    let policy: unknown;
    try { policy = JSON.parse(row.value) as unknown } catch { return null }
    if (!policy || typeof policy !== 'object' || Array.isArray(policy)) return null;
    const machine = (policy as Record<string, unknown>).machine;
    if (!machine || typeof machine !== 'object' || Array.isArray(machine)) return null;
    const cap = (machine as Record<string, unknown>).max_concurrent_workers;
    return typeof cap === 'number' && Number.isSafeInteger(cap) && cap >= 0 ? cap : null;
  }

  async activeExecutionIds(client: PoolClient, workflowId: string, limit: number, excludingExecutionId?: string): Promise<string[]> {
    const rows = await client.query<{ execution_id: string }>(
      `SELECT execution_id FROM workflow_executions
        WHERE workflow_id=$1 AND status IN ('running','suspended','queued')
          AND ($3::text IS NULL OR execution_id <> $3)
        ORDER BY started_at ASC LIMIT $2`,
      [workflowId, limit, excludingExecutionId ?? null],
    );
    return rows.rows.map(row => row.execution_id);
  }

  async isRunningTopLevelDesktop(client: PoolClient, executionId: string): Promise<boolean> {
    const row = (await client.query<{ running: boolean }>(
      `SELECT EXISTS (
         SELECT 1 FROM workflow_executions e
         JOIN workflows w ON w.id=e.workflow_id
          WHERE e.execution_id=$1 AND e.status='running'
            AND e.parent_execution_id IS NULL AND w.location='desktop'
       ) AS running`, [executionId],
    )).rows[0];
    return row?.running === true;
  }

  async countRunningTopLevelDesktop(client: PoolClient): Promise<number> {
    const row = (await client.query<{ count: string | number }>(
      `SELECT COUNT(*)::int AS count
         FROM workflow_executions e
         JOIN workflows w ON w.id=e.workflow_id
        WHERE e.status='running' AND e.parent_execution_id IS NULL AND w.location='desktop'`,
    )).rows[0];
    return Number(row?.count ?? 0);
  }

  async databaseNow(client: PoolClient): Promise<Date> {
    const row = (await client.query<{ now: Date }>('SELECT NOW() AS now')).rows[0];
    if (!row?.now) throw new Error('Database did not return the admission timestamp.');
    return row.now;
  }

  async hasOlderQueuedTopLevelDesktop(client: PoolClient, requestedAt: Date): Promise<boolean> {
    const row = (await client.query<{ waiting: boolean }>(
      `SELECT EXISTS (
         SELECT 1 FROM workflow_executions e
         JOIN workflows w ON w.id=e.workflow_id
          WHERE e.status='queued' AND e.parent_execution_id IS NULL
            AND w.location='desktop' AND w.enabled=TRUE AND w.status <> 'archive'
            AND e.owner_issuer IS NOT NULL AND e.owner_subject IS NOT NULL
            AND e.runner_id IS NULL AND e.owner_id IS NULL AND e.lease_token IS NULL
            AND e.created_at <= $1
       ) AS waiting`, [requestedAt],
    )).rows[0];
    return row?.waiting === true;
  }
}
