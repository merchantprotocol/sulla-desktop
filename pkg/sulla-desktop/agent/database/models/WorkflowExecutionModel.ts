// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { BaseModel } from '../BaseModel';
import { postgresClient } from '../PostgresClient';
import { randomUUID } from 'node:crypto';
import type { PoolClient } from 'pg';

interface WorkflowExecutionAttributes {
  execution_id:     string;
  workflow_id:      string;
  workflow_name:    string;
  workflow_slug:    string;
  status:           'running' | 'suspended' | 'completed' | 'failed';
  auto_restart:     boolean;
  trigger_input:    string | null;
  scope_task_id:    string | null;
  scope_generation: number | null;
  started_at:       Date;
  completed_at:     Date | null;
  error:            string | null;
  created_at:       Date;
  updated_at:       Date;
  owner_id:         string | null;
  lease_token:      string | null;
  leased_at:        Date | null;
  heartbeat_at:     Date | null;
  lease_expires_at: Date | null;
  attempt_count:    number;
  max_attempts:     number;
  terminal_at:      Date | null;
  terminal_reason:  string | null;
}

export interface WorkflowExecutionAdmission {
  /** False means another scheduler/owner already claimed this trigger slot. */
  admitted: boolean;
  /** Empty when rejected as a duplicate, to avoid disclosing another owner's execution ID. */
  executionId: string;
}

export class WorkflowExecutionModel extends BaseModel<WorkflowExecutionAttributes> {
  protected readonly tableName = 'workflow_executions';
  protected readonly primaryKey = 'execution_id';
  protected readonly timestamps = false;

  protected readonly fillable = [
    'execution_id',
    'workflow_id',
    'workflow_name',
    'workflow_slug',
    'status',
    'auto_restart',
    'trigger_input',
    'scope_task_id',
    'scope_generation',
    'started_at',
    'completed_at',
    'error',
    'owner_id', 'lease_token', 'leased_at', 'heartbeat_at', 'lease_expires_at',
    'attempt_count', 'max_attempts', 'terminal_at', 'terminal_reason',
  ];

  protected readonly casts: Record<string, string> = {
    auto_restart: 'boolean',
    started_at:   'timestamp',
    completed_at: 'timestamp',
    created_at:   'timestamp',
    updated_at:   'timestamp',
    leased_at: 'timestamp', heartbeat_at: 'timestamp', lease_expires_at: 'timestamp', terminal_at: 'timestamp',
    attempt_count: 'integer', max_attempts: 'integer',
  };

  /** Record a new execution as running. Safe to call multiple times — upserts. */
  static async markRunning(params: {
    executionId:      string;
    workflowId:       string;
    workflowName:     string;
    workflowSlug:     string;
    autoRestart?:     boolean;
    triggerInput?:    string;
    scopeTaskId?:     string;
    scopeGeneration?: number;
  }, client: PoolClient = postgresClient as unknown as PoolClient): Promise<void> {
    await client.query(
      `INSERT INTO workflow_executions
         (execution_id, workflow_id, workflow_name, workflow_slug, status, auto_restart, trigger_input,
          scope_task_id, scope_generation, started_at, updated_at)
       VALUES ($1, $2, $3, $4, 'running', $5, $6, $7, $8, NOW(), NOW())
       ON CONFLICT (execution_id) DO UPDATE
         SET workflow_id = EXCLUDED.workflow_id,
             workflow_name = EXCLUDED.workflow_name,
             workflow_slug = EXCLUDED.workflow_slug,
             status = 'running', auto_restart = EXCLUDED.auto_restart,
             trigger_input = EXCLUDED.trigger_input,
             scope_task_id = EXCLUDED.scope_task_id,
             scope_generation = EXCLUDED.scope_generation,
             started_at = NOW(), completed_at = NULL, error = NULL, updated_at = NOW()`,
      [
        params.executionId,
        params.workflowId,
        params.workflowName,
        params.workflowSlug,
        params.autoRestart ?? true,
        params.triggerInput ?? null,
        params.scopeTaskId ?? null,
        params.scopeGeneration ?? null,
      ],
    );
  }

  /**
   * Serialize admission across processes; an active row is never stolen —
   * except the one execution this admission is explicitly resuming, which is
   * superseded in the same transaction. Without that exception every resume
   * of a singleton was refused by its own interrupted predecessor, so boot
   * recovery burned all its attempts and failed the run
   * ("recovery attempt ceiling exceeded").
   */
  static async admit(
    params: Parameters<typeof WorkflowExecutionModel.markRunning>[0] & { triggerKey?: string },
    options: { maxConcurrentRuns: number; supersedesExecutionId?: string },
  ): Promise<WorkflowExecutionAdmission> {
    const maxConcurrentRuns = Math.max(1, Math.floor(options.maxConcurrentRuns));
    return postgresClient.transaction(async(client) => {
      await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [`workflow-admission:${ params.workflowId }`]);
      if (params.triggerKey) {
        const existing = (await client.query(
          'SELECT workflow_id FROM workflow_executions WHERE trigger_key = $1', [params.triggerKey],
        )).rows[0];
        if (existing) {
          if (existing.workflow_id !== params.workflowId) throw new Error('Schedule trigger key conflicts with an execution from another workflow.');
          return { admitted: false, executionId: '' };
        }
      }
      if (options.supersedesExecutionId) {
        await WorkflowExecutionModel.supersede(options.supersedesExecutionId, params.executionId, client);
      }
      const active = await client.query<{ execution_id: string }>(`SELECT execution_id FROM workflow_executions
        WHERE workflow_id = $1 AND status IN ('running', 'suspended')
        ORDER BY started_at ASC LIMIT $2`, [params.workflowId, maxConcurrentRuns]);
      if (active.rows.length >= maxConcurrentRuns) {
        throw new Error(`Workflow has reached its ${ maxConcurrentRuns } concurrent run limit; active executions: ${ active.rows.map(row => row.execution_id).join(', ') }.`);
      }
      if (params.triggerKey) {
        const inserted = await client.query<{ execution_id: string }>(
          `INSERT INTO workflow_executions
             (execution_id, workflow_id, workflow_name, workflow_slug, status, auto_restart, trigger_input,
              scope_task_id, scope_generation, started_at, updated_at, trigger_key)
           VALUES ($1, $2, $3, $4, 'running', $5, $6, $7, $8, NOW(), NOW(), $9)
           ON CONFLICT (trigger_key) WHERE trigger_key IS NOT NULL DO NOTHING
           RETURNING execution_id`,
          [params.executionId, params.workflowId, params.workflowName, params.workflowSlug,
            params.autoRestart ?? true, params.triggerInput ?? null, params.scopeTaskId ?? null,
            params.scopeGeneration ?? null, params.triggerKey],
        );
        if (!inserted.rowCount) {
          const existing = (await client.query<{ workflow_id: string }>(
            'SELECT workflow_id FROM workflow_executions WHERE trigger_key = $1', [params.triggerKey],
          )).rows[0];
          if (existing?.workflow_id === params.workflowId) return { admitted: false, executionId: '' };
          throw new Error('Schedule trigger key conflicted with an execution from another workflow.');
        }
      } else {
        await WorkflowExecutionModel.markRunning(params, client);
      }
      return { admitted: true, executionId: params.executionId };
    });
  }

  /** Backward-compatible name for callers and tests written for singleton admission. */
  static async admitSingleton(
    params: Parameters<typeof WorkflowExecutionModel.markRunning>[0],
    options: { supersedesExecutionId?: string } = {},
  ): Promise<WorkflowExecutionAdmission> {
    return WorkflowExecutionModel.admit({ ...params, autoRestart: false }, { ...options, maxConcurrentRuns: 1 });
  }

  static async countActiveByWorkflow(workflowId: string): Promise<number> {
    const row = await postgresClient.queryOne<{ count: string }>(
      `SELECT COUNT(*)::text AS count FROM workflow_executions
       WHERE workflow_id = $1 AND status IN ('running', 'suspended')`,
      [workflowId],
    );
    return Number(row?.count ?? 0);
  }

  /** Graceful shutdown: mark as suspended so boot recovery can find it. */
  static async markSuspended(executionId: string): Promise<void> {
    await postgresClient.query(
      `UPDATE workflow_executions SET status = 'suspended', lease_expires_at = NOW(), updated_at = NOW() WHERE execution_id = $1`,
      [executionId],
    );
  }

  /** Suspend every execution that is still in 'running' state. Called during app shutdown. */
  static async suspendAllRunning(): Promise<string[]> {
    const rows = await postgresClient.queryAll(
      `UPDATE workflow_executions
       SET status = 'suspended', updated_at = NOW()
           , lease_expires_at = NOW()
       WHERE status = 'running'
       RETURNING execution_id`,
      [],
    );
    return rows.map((r: any) => r.execution_id as string);
  }

  static async markCompleted(executionId: string): Promise<void> {
    await WorkflowExecutionModel.settle(executionId, 'completed');
  }

  private static hydrate(row: any): WorkflowExecutionModel {
    const model = new WorkflowExecutionModel();
    model.databaseFill(row);
    return model;
  }

  /** Atomically claim an unowned or expired execution. */
  static async acquireLease(executionId: string, ownerId: string, ttlMs: number, token = randomUUID()): Promise<WorkflowExecutionModel | null> {
    const row = await postgresClient.queryOne<any>(`UPDATE workflow_executions
      SET owner_id = $2, lease_token = $4, leased_at = COALESCE(leased_at, NOW()), heartbeat_at = NOW(),
          lease_expires_at = NOW() + ($3 * INTERVAL '1 millisecond'), updated_at = NOW()
      WHERE execution_id = $1 AND status IN ('running', 'suspended')
        AND (owner_id IS NULL OR lease_expires_at IS NULL OR lease_expires_at <= NOW() OR (owner_id = $2 AND lease_token = $4))
      RETURNING *`, [executionId, ownerId, ttlMs, token]);
    return row ? WorkflowExecutionModel.hydrate(row) : null;
  }

  /** Renew only the lease held by this owner/token pair. */
  static async renewHeartbeat(executionId: string, ownerId: string, token: string, ttlMs: number): Promise<WorkflowExecutionModel | null> {
    const row = await postgresClient.queryOne<any>(`UPDATE workflow_executions
      SET heartbeat_at = NOW(), lease_expires_at = NOW() + ($4 * INTERVAL '1 millisecond'), updated_at = NOW()
      WHERE execution_id = $1 AND owner_id = $2 AND lease_token = $3 AND status IN ('running', 'suspended') RETURNING *`, [executionId, ownerId, token, ttlMs]);
    return row ? WorkflowExecutionModel.hydrate(row) : null;
  }

  static async releaseLease(executionId: string, ownerId: string, token: string): Promise<void> {
    await postgresClient.query(`UPDATE workflow_executions SET owner_id = NULL, lease_token = NULL, lease_expires_at = NULL, updated_at = NOW() WHERE execution_id = $1 AND owner_id = $2 AND lease_token = $3`, [executionId, ownerId, token]);
  }

  static async findStaleExecutions(now = new Date()): Promise<WorkflowExecutionModel[]> {
    const rows = await postgresClient.queryAll<any>(`SELECT * FROM workflow_executions WHERE status IN ('running', 'suspended') AND auto_restart = TRUE AND scope_task_id IS NULL AND workflow_id <> 'core-routine-plan-project-task' AND NOT EXISTS (SELECT 1 FROM workflows WHERE workflows.id = workflow_executions.workflow_id AND workflows.status = 'archive') AND lease_expires_at IS NOT NULL AND lease_expires_at <= $1 ORDER BY lease_expires_at ASC`, [now]);
    return rows.map(WorkflowExecutionModel.hydrate);
  }

  /**
   * Retire executions that can no longer be owned by a live worker. These
   * rows predate lease ownership (or were created before activation finished)
   * and otherwise remain permanently eligible for recovery/concurrency scans.
   * A multi-hour age guard keeps this from touching a slow startup.
   */
  static async reapStaleLeaselessExecutions(staleHours = 4): Promise<string[]> {
    const hours = Math.max(1, Math.floor(staleHours));
    const rows = await postgresClient.queryAll<{ execution_id: string }>(`
        UPDATE workflow_executions
           SET status = 'failed', completed_at = COALESCE(completed_at, NOW()),
               terminal_at = COALESCE(terminal_at, NOW()),
               terminal_reason = 'stale_leaseless_execution',
               error = COALESCE(error, 'stale execution had no lease or heartbeat'),
               updated_at = NOW()
         WHERE status IN ('running', 'suspended')
           AND auto_restart = TRUE
           AND scope_task_id IS NULL AND workflow_id <> 'core-routine-plan-project-task'
           AND NOT EXISTS (SELECT 1 FROM workflows WHERE workflows.id = workflow_executions.workflow_id AND workflows.status = 'archive')
           AND owner_id IS NULL
           AND lease_token IS NULL
           AND lease_expires_at IS NULL
           AND heartbeat_at IS NULL
           AND started_at <= NOW() - ($1 * INTERVAL '1 hour')
        RETURNING execution_id`, [hours]);
    return rows.map(row => row.execution_id);
  }

  /**
   * Earliest lease expiry among executions boot recovery can actually claim.
   * MUST use the same predicate as findStaleExecutions: a task-scoped row
   * (never recovered here; the dispatcher that owned them was removed) with an expired
   * lease used to make this return a past time forever, re-arming recovery
   * every second (57k passes/day observed in production).
   */
  static async nextLeaseExpiry(): Promise<Date | null> {
    const row = await postgresClient.queryOne<{ next_expiry: Date | null }>(`
      SELECT MIN(lease_expires_at) AS next_expiry
      FROM workflow_executions
      WHERE status IN ('running', 'suspended') AND auto_restart = TRUE AND scope_task_id IS NULL AND workflow_id <> 'core-routine-plan-project-task' AND NOT EXISTS (SELECT 1 FROM workflows WHERE workflows.id = workflow_executions.workflow_id AND workflows.status = 'archive') AND lease_expires_at IS NOT NULL`);
    return row?.next_expiry ? new Date(row.next_expiry) : null;
  }

  /**
   * Close an interrupted execution that is being resumed under a new id.
   * Boot recovery leases the original row before resuming it; nothing else
   * ever settled that row, so its lease expired and recovery resumed it
   * AGAIN (duplicate runs) until the attempt ceiling failed it.
   */
  static async supersede(originalExecutionId: string, newExecutionId: string, client?: { query: (sql: string, params: unknown[]) => Promise<unknown> }): Promise<void> {
    const sql = `UPDATE workflow_executions
      SET status = 'failed', completed_at = COALESCE(completed_at, NOW()), terminal_at = COALESCE(terminal_at, NOW()),
          terminal_reason = 'resumed', error = $2,
          owner_id = NULL, lease_token = NULL, lease_expires_at = NULL, updated_at = NOW()
      WHERE execution_id = $1 AND execution_id <> $3 AND status IN ('running', 'suspended')`;
    const params = [originalExecutionId, `Interrupted; resumed as ${ newExecutionId }`, newExecutionId];
    if (client) await client.query(sql, params);
    else await postgresClient.query(sql, params);
  }

  /** Claim one stale execution for recovery and return its last checkpoint. */
  static async recover(executionId: string, ownerId = `runtime-${ process.pid }`, ttlMs = 60000): Promise<{ execution: WorkflowExecutionModel; checkpoint: any | null } | null> {
    return postgresClient.transaction(async(client) => {
      // Deterministic across the recovery handoff: the first controller tick
      // must be able to renew the lease claimed by this recovery worker.
      const token = `${ ownerId }:${ executionId }`;
      const row = (await client.query(`UPDATE workflow_executions
        SET owner_id = $2, lease_token = $3, leased_at = NOW(), heartbeat_at = NOW(), lease_expires_at = NOW() + ($4 * INTERVAL '1 millisecond'), attempt_count = attempt_count + 1, updated_at = NOW()
        WHERE execution_id = $1 AND scope_task_id IS NULL AND workflow_id <> 'core-routine-plan-project-task' AND NOT EXISTS (SELECT 1 FROM workflows WHERE workflows.id = workflow_executions.workflow_id AND workflows.status = 'archive') AND status IN ('running', 'suspended') AND auto_restart = TRUE AND lease_expires_at <= NOW() AND attempt_count < max_attempts RETURNING *`, [executionId, ownerId, token, ttlMs])).rows[0];
      if (!row) {
        await client.query(`UPDATE workflow_executions SET status = 'failed', completed_at = NOW(), terminal_at = NOW(),
            terminal_reason = 'recovery_attempt_ceiling', error = 'recovery attempt ceiling exceeded',
            owner_id = NULL, lease_token = NULL, lease_expires_at = NULL, updated_at = NOW()
          WHERE execution_id = $1 AND scope_task_id IS NULL AND workflow_id <> 'core-routine-plan-project-task' AND NOT EXISTS (SELECT 1 FROM workflows WHERE workflows.id = workflow_executions.workflow_id AND workflows.status = 'archive') AND status IN ('running', 'suspended')
            AND auto_restart = TRUE AND lease_expires_at <= NOW() AND attempt_count >= max_attempts`, [executionId]);
        return null;
      }
      const checkpoint = (await client.query(`SELECT * FROM workflow_checkpoints WHERE execution_id = $1 ORDER BY sequence DESC LIMIT 1`, [executionId])).rows[0] ?? null;
      return { execution: WorkflowExecutionModel.hydrate(row), checkpoint };
    });
  }

  /** Terminal settlement is compare-and-set; repeated calls are no-ops. */
  static async settle(executionId: string, outcome: 'completed' | 'failed', error?: string, workflowOutcome?: unknown): Promise<WorkflowExecutionModel | null> {
    void workflowOutcome;
    const row = await postgresClient.queryOne<any>(`
      WITH settled AS (
        UPDATE workflow_executions
        SET status = $2::text, completed_at = COALESCE(completed_at, NOW()), terminal_at = COALESCE(terminal_at, NOW()), terminal_reason = CASE WHEN $2::text = 'failed' THEN COALESCE($3::text, terminal_reason) ELSE terminal_reason END, error = CASE WHEN $2::text = 'failed' THEN COALESCE($3::text, error) ELSE error END, owner_id = NULL, lease_token = NULL, lease_expires_at = NULL, updated_at = NOW()
        WHERE execution_id = $1 AND status IN ('running', 'suspended') RETURNING *
      ), removed_checkpoints AS (
        DELETE FROM workflow_checkpoints
        WHERE execution_id IN (SELECT execution_id FROM settled) AND $2::text = 'completed'
        RETURNING id
      )
      SELECT * FROM settled`, [executionId, outcome, error ?? null]);
    return row ? WorkflowExecutionModel.hydrate(row) : null;
  }

  static async markFailed(executionId: string, error?: string): Promise<void> {
    await WorkflowExecutionModel.settle(executionId, 'failed', error);
  }

  /** Settle only a run that never established runtime ownership. */
  static async settleUnlaunched(executionId: string, reason: string): Promise<WorkflowExecutionModel | null> {
    const row = await postgresClient.queryOne<any>(`
      UPDATE workflow_executions
         SET status = 'failed', auto_restart = FALSE,
             completed_at = COALESCE(completed_at, NOW()), terminal_at = COALESCE(terminal_at, NOW()),
             terminal_reason = $2, error = COALESCE(error, $2), runner_id = NULL,
             owner_id = NULL, lease_token = NULL, lease_expires_at = NULL, updated_at = NOW()
       WHERE execution_id = $1 AND status IN ('running', 'suspended')
         AND owner_id IS NULL AND lease_token IS NULL AND heartbeat_at IS NULL
       RETURNING *`, [executionId, reason]);
    return row ? WorkflowExecutionModel.hydrate(row) : null;
  }

  /**
   * Permanently settle every active run when its workflow is archived.
   * Historical rows remain intact, but they can no longer be recovered.
   */
  static async retireActiveByWorkflow(workflowId: string, reason = 'workflow_archived'): Promise<string[]> {
    const rows = await postgresClient.queryAll<{ execution_id: string }>(`
      UPDATE workflow_executions
         SET status = 'failed', auto_restart = FALSE,
             completed_at = COALESCE(completed_at, NOW()),
             terminal_at = COALESCE(terminal_at, NOW()),
             terminal_reason = $2, error = COALESCE(error, $2),
             owner_id = NULL, lease_token = NULL, lease_expires_at = NULL,
             updated_at = NOW()
       WHERE workflow_id = $1 AND status IN ('running', 'suspended')
       RETURNING execution_id`,
    [workflowId, reason]);
    return rows.map(row => row.execution_id);
  }

  /** Retire a source run only when it is still active. Restart must not
   * rewrite completed/failed history, but it also must not leave a zombie
   * eligible for the concurrent-run guard or boot recovery. */
  static async markSupersededIfActive(executionId: string): Promise<void> {
    await postgresClient.query(
      `UPDATE workflow_executions
       SET status = 'failed', completed_at = NOW(), error = 'superseded_by_checkpoint_restart', updated_at = NOW()
       WHERE execution_id = $1 AND status IN ('running', 'suspended') AND auto_restart = TRUE`,
      [executionId],
    );
  }

  /** Find all suspended executions, newest first. Used by boot recovery. */
  static async findSuspended(): Promise<WorkflowExecutionModel[]> {
    const rows = await postgresClient.queryAll(
      `SELECT * FROM workflow_executions
       WHERE status = 'suspended' AND scope_task_id IS NULL AND workflow_id <> 'core-routine-plan-project-task'
         AND NOT EXISTS (SELECT 1 FROM workflows WHERE workflows.id = workflow_executions.workflow_id AND workflows.status = 'archive')
         AND (lease_expires_at IS NULL OR lease_expires_at <= NOW())
       ORDER BY started_at DESC`,
      [],
    );
    return rows.map((row: any) => {
      const m = new WorkflowExecutionModel();
      m.databaseFill(row);
      return m;
    });
  }

  /**
   * Find the most recent execution for a workflow, regardless of status.
   * Used by catch_up_schedules to decide whether a scheduled fire was missed.
   */
  static async findLatestByWorkflow(workflowId: string): Promise<WorkflowExecutionModel | null> {
    const row = await postgresClient.queryOne(
      `SELECT * FROM workflow_executions
       WHERE workflow_id = $1
       ORDER BY started_at DESC LIMIT 1`,
      [workflowId],
    );
    if (!row) return null;
    const m = new WorkflowExecutionModel();
    m.databaseFill(row);
    return m;
  }

  /** Existence-only slot lookup for catch-up, which must not disclose foreign execution IDs. */
  static async getTriggerKeyWorkflowId(triggerKey: string): Promise<string | null> {
    const row = await postgresClient.queryOne<{ workflow_id: string }>(
      'SELECT workflow_id FROM workflow_executions WHERE trigger_key = $1', [triggerKey],
    );
    return row?.workflow_id ?? null;
  }

  /**
   * Find any active (running or suspended) execution for a workflow.
   * Used for concurrent-run guard.
   */
  static async findActiveByWorkflow(workflowId: string): Promise<WorkflowExecutionModel | null> {
    const row = await postgresClient.queryOne(
      `SELECT * FROM workflow_executions
       WHERE workflow_id = $1 AND status IN ('running', 'suspended')
       ORDER BY started_at DESC LIMIT 1`,
      [workflowId],
    );
    if (!row) return null;
    const m = new WorkflowExecutionModel();
    m.databaseFill(row);
    return m;
  }

  /**
   * Find a conflicting active execution for a lane-scoped activation.
   * A different task/generation is allowed to run concurrently, while an
   * ordinary unscoped run retains exclusive ownership of the workflow.
   */
  static async findActiveByLaneScope(workflowId: string, taskId: string, generation: number):
  Promise<WorkflowExecutionModel | null> {
    const row = await postgresClient.queryOne(
      `SELECT * FROM workflow_executions
       WHERE workflow_id = $1 AND status IN ('running', 'suspended')
         AND (scope_task_id IS NULL OR (scope_task_id = $2 AND scope_generation = $3))
       ORDER BY started_at DESC LIMIT 1`,
      [workflowId, taskId, generation],
    );
    if (!row) return null;
    const m = new WorkflowExecutionModel();
    m.databaseFill(row);
    return m;
  }
}
