// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { postgresClient, type PostgresClient } from '../../database/PostgresClient';

export interface WorkflowExecutionCounts {
  running: number;
  queued: number;
}

interface WorkflowExecutionCountRow {
  running: number | string | null;
  queued: number | string | null;
}

/** Reads the live top-level workflow-job counts shown by Budgeter. */
export class WorkflowExecutionCountRepository {
  constructor(private readonly database: Pick<PostgresClient, 'query'> = postgresClient) {}

  async count(): Promise<WorkflowExecutionCounts> {
    const [row] = await this.database.query<WorkflowExecutionCountRow>(`
      SELECT
        COUNT(*) FILTER (WHERE status = 'running' AND parent_execution_id IS NULL)::int AS running,
        COUNT(*) FILTER (WHERE status = 'queued')::int AS queued
      FROM workflow_executions
    `);

    return {
      running: Number(row?.running ?? 0),
      queued: Number(row?.queued ?? 0),
    };
  }
}
