// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import type { DelegatedDecisionCustody } from '../../database/models/AgentJobMessagingModel';
import type { PostgresClient } from '../../database/PostgresClient';

export type AgentTaskWaitState = 'scheduled' | 'claimed' | 'cancelled';
export interface AgentTaskWait { jobId: string; taskIndex: number; wakeAt: Date; reason: string; state: AgentTaskWaitState; }

export class AgentTaskWaitRepository {
  constructor(private readonly database: PostgresClient) {}

  private map(row: any): AgentTaskWait {
    return { jobId: String(row.job_id), taskIndex: Number(row.task_index), wakeAt: new Date(row.wake_at), reason: String(row.reason), state: row.state };
  }

  async schedule(wait: AgentTaskWait): Promise<void> {
    await this.database.query(`INSERT INTO agent_task_waits (job_id, task_index, wake_at, reason, state) VALUES ($1,$2,$3,$4,'scheduled')
      ON CONFLICT (job_id, task_index) DO UPDATE SET wake_at=EXCLUDED.wake_at, reason=EXCLUDED.reason, state='scheduled', updated_at=now()`,
    [wait.jobId, wait.taskIndex, wait.wakeAt, wait.reason]);
  }

  /** The UPDATE takes the job row lock and rechecks custody before either write can commit. */
  async scheduleWithCustody(wait: AgentTaskWait, custody: DelegatedDecisionCustody,
    previousTasks: unknown[], parkedTasks: unknown[], status: string): Promise<boolean> {
    const rows = await this.database.query(`WITH parked AS (
      UPDATE agent_jobs SET tasks=$7::jsonb, status=$8, waiting_on_children=0
      WHERE job_id=$1 AND status IN ('running','parked') AND tasks=$9::jsonb
        AND tasks -> $2::int ->> 'status' IN ('running','parked')
        AND tasks -> $2::int ->> 'threadId'=$5
        AND COALESCE(tasks -> $2::int ->> 'generation','1')=$6
        AND tasks -> $2::int ->> 'returnedAt' IS NULL
      RETURNING job_id
    ) INSERT INTO agent_task_waits (job_id, task_index, wake_at, reason, state)
      SELECT job_id,$2::int,$3::timestamptz,$4::text,'scheduled' FROM parked
      ON CONFLICT (job_id, task_index) DO UPDATE SET wake_at=EXCLUDED.wake_at, reason=EXCLUDED.reason, state='scheduled', updated_at=now()
      RETURNING job_id`, [custody.jobId, custody.taskIndex, wait.wakeAt, wait.reason, custody.threadId, String(custody.generation),
      JSON.stringify(parkedTasks), status, JSON.stringify(previousTasks)]);
    return rows.length > 0;
  }

  async pending(jobId: string, taskIndex: number): Promise<AgentTaskWait | null> {
    const rows = await this.database.query<any>(`SELECT * FROM agent_task_waits WHERE job_id=$1 AND task_index=$2 AND state='scheduled'`, [jobId, taskIndex]);
    return rows[0] ? this.map(rows[0]) : null;
  }

  async claim(jobId: string, taskIndex: number): Promise<AgentTaskWait | null> {
    const rows = await this.database.query<any>(`UPDATE agent_task_waits SET state='claimed', updated_at=now() WHERE job_id=$1 AND task_index=$2 AND state='scheduled' RETURNING *`, [jobId, taskIndex]);
    return rows[0] ? this.map(rows[0]) : null;
  }

  /** Hand a claimed wake that could not be delivered back to the schedule. Never revives a cancelled or replaced wait. */
  async release(jobId: string, taskIndex: number, wakeAt: Date): Promise<AgentTaskWait | null> {
    const rows = await this.database.query<any>(`UPDATE agent_task_waits SET state='scheduled', wake_at=$3, updated_at=now() WHERE job_id=$1 AND task_index=$2 AND state='claimed' RETURNING *`, [jobId, taskIndex, wakeAt]);
    return rows[0] ? this.map(rows[0]) : null;
  }

  async cancel(jobId: string, taskIndex: number): Promise<boolean> {
    const rows = await this.database.query<any>(`UPDATE agent_task_waits SET state='cancelled', updated_at=now() WHERE job_id=$1 AND task_index=$2 AND state='scheduled' RETURNING job_id`, [jobId, taskIndex]);
    return rows.length > 0;
  }

  async scheduled(): Promise<AgentTaskWait[]> {
    return (await this.database.query<any>(`SELECT * FROM agent_task_waits WHERE state='scheduled' ORDER BY wake_at`)).map(row => this.map(row));
  }
}
