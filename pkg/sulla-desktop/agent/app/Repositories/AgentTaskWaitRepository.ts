// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import type { PostgresClient } from '../../database/PostgresClient';

export type AgentTaskWaitState = 'scheduled' | 'claimed' | 'cancelled';
export interface AgentTaskWait {
  jobId: string;
  taskIndex: number;
  wakeAt: Date;
  reason: string;
  state: AgentTaskWaitState;
  claimedUntil?: Date | null;
}

export class AgentTaskWaitRepository {
  static readonly CLAIM_LEASE_MS = 5 * 60_000;

  constructor(private readonly database: PostgresClient) {}

  private map(row: any): AgentTaskWait {
    return {
      jobId: String(row.job_id), taskIndex: Number(row.task_index), wakeAt: new Date(row.wake_at), reason: String(row.reason), state: row.state,
      claimedUntil: row.claimed_until == null ? null : new Date(row.claimed_until),
    };
  }

  async schedule(wait: AgentTaskWait): Promise<void> {
    await this.database.query(`INSERT INTO agent_task_waits (job_id, task_index, wake_at, reason, state, claimed_until) VALUES ($1,$2,$3,$4,'scheduled',NULL)
      ON CONFLICT (job_id, task_index) DO UPDATE SET wake_at=EXCLUDED.wake_at, reason=EXCLUDED.reason, state='scheduled', claimed_until=NULL, updated_at=now()`,
    [wait.jobId, wait.taskIndex, wait.wakeAt, wait.reason]);
  }

  async pending(jobId: string, taskIndex: number): Promise<AgentTaskWait | null> {
    const rows = await this.database.query<any>(`SELECT * FROM agent_task_waits WHERE job_id=$1 AND task_index=$2 AND state='scheduled'`, [jobId, taskIndex]);
    return rows[0] ? this.map(rows[0]) : null;
  }

  async claim(jobId: string, taskIndex: number): Promise<AgentTaskWait | null> {
    const rows = await this.database.query<any>(`UPDATE agent_task_waits
      SET state='claimed', claimed_until=now() + ($3 * interval '1 millisecond'), updated_at=now()
      WHERE job_id=$1 AND task_index=$2 AND (state='scheduled' OR (state='claimed' AND claimed_until <= now()))
      RETURNING *`, [jobId, taskIndex, AgentTaskWaitRepository.CLAIM_LEASE_MS]);
    return rows[0] ? this.map(rows[0]) : null;
  }

  /** Hand a claimed wake that could not be delivered back to the schedule. Never revives a cancelled or replaced wait. */
  async release(jobId: string, taskIndex: number, wakeAt: Date, claimedUntil: Date): Promise<AgentTaskWait | null> {
    const rows = await this.database.query<any>(`UPDATE agent_task_waits SET state='scheduled', wake_at=$3, claimed_until=NULL, updated_at=now()
      WHERE job_id=$1 AND task_index=$2 AND state='claimed' AND claimed_until=$4 RETURNING *`, [jobId, taskIndex, wakeAt, claimedUntil]);
    return rows[0] ? this.map(rows[0]) : null;
  }

  /** Acknowledge delivery only for the exact lease that made the claim. */
  async completeClaim(jobId: string, taskIndex: number, claimedUntil: Date): Promise<boolean> {
    const rows = await this.database.query<any>(`UPDATE agent_task_waits SET claimed_until=NULL, updated_at=now()
      WHERE job_id=$1 AND task_index=$2 AND state='claimed' AND claimed_until=$3 RETURNING job_id`, [jobId, taskIndex, claimedUntil]);
    return rows.length > 0;
  }

  async cancel(jobId: string, taskIndex: number): Promise<boolean> {
    const rows = await this.database.query<any>(`UPDATE agent_task_waits SET state='cancelled', updated_at=now() WHERE job_id=$1 AND task_index=$2 AND state='scheduled' RETURNING job_id`, [jobId, taskIndex]);
    return rows.length > 0;
  }

  async scheduled(): Promise<AgentTaskWait[]> {
    return (await this.database.query<any>(`SELECT * FROM agent_task_waits
      WHERE state='scheduled' OR (state='claimed' AND claimed_until <= now()) ORDER BY wake_at`)).map(row => this.map(row));
  }
}
