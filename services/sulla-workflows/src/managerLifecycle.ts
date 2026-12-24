// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { setTimeout as delay } from 'node:timers/promises';

interface Queryable {
  query(sql: string, params?: unknown[]): Promise<{ rows: any[]; rowCount: number | null }>;
}

interface RunnerLauncher {
  stopRunner(runnerId: string): Promise<void>;
}

interface HandshakeLogger {
  info(message: string): void;
  warn(message: string): void;
}

type Emit = (executionId: string, workflowId: string, eventType: string, payload: Record<string, unknown>) => Promise<void>;

interface RunState {
  status?:           string;
  runner_id?:        string | null;
  owner_id?:         string | null;
  lease_token?:      string | null;
  heartbeat_at?:     Date | string | null;
  lease_expires_at?: Date | string | null;
  wait_kind?:        string | null;
}

function hasCompletedHandshake(row: RunState | undefined, runnerId: string): boolean {
  if (!row) return false;
  if (row.status === 'completed' || row.status === 'failed') return true;
  if (row.status === 'suspended' && row.wait_kind && !row.owner_id && !row.lease_token) return true;
  return Boolean(row.owner_id && row.lease_token && row.heartbeat_at && row.lease_expires_at && row.runner_id === runnerId);
}

export async function settleUnownedRun(
  db: Queryable,
  emit: Emit,
  executionId: string,
  reason: string,
  runnerId?: string | null,
): Promise<boolean> {
  const settled = await db.query(
    `UPDATE workflow_executions
        SET status='failed',auto_restart=FALSE,completed_at=COALESCE(completed_at,NOW()),
            terminal_at=COALESCE(terminal_at,NOW()),terminal_reason=$2,error=COALESCE(error,$2),
            runner_id=NULL,owner_id=NULL,lease_token=NULL,lease_expires_at=NULL,updated_at=NOW()
      WHERE execution_id=$1 AND status IN ('running','suspended')
        AND owner_id IS NULL AND lease_token IS NULL AND lease_expires_at IS NULL
        AND ($3::text IS NULL OR runner_id=$3)
      RETURNING workflow_id`,
    [executionId, reason, runnerId ?? null],
  );
  if (settled.rowCount) await emit(executionId, settled.rows[0].workflow_id, 'workflow_failed', { error: reason });
  return Boolean(settled.rowCount);
}

export async function waitForRunnerHandshake(options: {
  db: Queryable;
  launcher: RunnerLauncher;
  emit: Emit;
  executionId: string;
  runnerId: string;
  timeoutMs?: number;
  pollMs?: number;
  logger?: HandshakeLogger;
}): Promise<void> {
  const { db, launcher, emit, executionId, runnerId } = options;
  const timeoutMs = options.timeoutMs ?? 45_000;
  const startedAt = Date.now();
  const deadline = startedAt + timeoutMs;
  const logger = options.logger ?? console;
  const logHandshake = (outcome: 'ready' | 'timeout') => {
    const entry = JSON.stringify({
      event: 'workflow_runner_handshake',
      outcome,
      elapsed_ms: Date.now() - startedAt,
      timeout_ms: timeoutMs,
    });
    if (outcome === 'ready') logger.info(entry);
    else logger.warn(entry);
  };

  while (Date.now() < deadline) {
    const row: RunState | undefined = (await db.query(
      `SELECT status,runner_id,owner_id,lease_token,heartbeat_at,lease_expires_at,wait_kind
         FROM workflow_executions WHERE execution_id=$1`, [executionId],
    )).rows[0];
    if (!row) throw new Error(`workflow execution ${ executionId } disappeared during runner launch`);
    if (hasCompletedHandshake(row, runnerId)) {
      logHandshake('ready');
      return;
    }
    await delay(options.pollMs ?? 100);
  }

  const settled = await settleUnownedRun(db, emit, executionId, 'runner_handshake_timeout', runnerId);
  if (settled) {
    logHandshake('timeout');
    await launcher.stopRunner(runnerId).catch(() => {});
    throw new Error('runner failed to acquire a workflow lease before launch timeout');
  }
  const outcome: RunState | undefined = (await db.query(
    `SELECT status,runner_id,owner_id,lease_token,heartbeat_at,lease_expires_at,wait_kind
       FROM workflow_executions WHERE execution_id=$1`, [executionId],
  )).rows[0];
  if (hasCompletedHandshake(outcome, runnerId)) {
    logHandshake('ready');
    return;
  }
  logHandshake('timeout');
  throw new Error('runner failed to acquire a workflow lease before launch timeout');
}
