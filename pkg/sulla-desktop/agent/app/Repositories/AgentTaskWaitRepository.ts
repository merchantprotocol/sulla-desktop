// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import type { DelegatedDecisionCustody } from '../../database/models/AgentJobMessagingModel';
import type { PostgresClient } from '../../database/PostgresClient';

export type AgentTaskWaitState = 'scheduled' | 'claimed' | 'cancelled';
export interface AgentTaskWait { jobId: string; taskIndex: number; wakeAt: Date; reason: string; state: AgentTaskWaitState; decision?: DecisionTimerIdentity; }
export interface DecisionTimerIdentity { token: string; id: string; threadId: string; generation: number }

export class AgentTaskWaitRepository {
  constructor(private readonly database: PostgresClient) {}

  private map(row: any): AgentTaskWait {
    return { jobId: String(row.job_id), taskIndex: Number(row.task_index), wakeAt: new Date(row.wake_at), reason: String(row.reason), state: row.state, ...(row.decision_timer ? { decision: row.decision_timer } : {}) };
  }

  async schedule(wait: AgentTaskWait): Promise<void> {
    await this.database.query(`INSERT INTO agent_task_waits (job_id, task_index, wake_at, reason, state) VALUES ($1,$2,$3,$4,'scheduled')
      ON CONFLICT (job_id, task_index) DO UPDATE SET wake_at=EXCLUDED.wake_at, reason=EXCLUDED.reason, state='scheduled', decision_timer=NULL, updated_at=now()`,
    [wait.jobId, wait.taskIndex, wait.wakeAt, wait.reason]);
  }

  /** The UPDATE takes the job row lock and rechecks custody before either write can commit. */
  async scheduleWithCustody(wait: AgentTaskWait, custody: DelegatedDecisionCustody,
    previousTasks: unknown[], parkedTasks: unknown[], status: string): Promise<boolean> {
    if (!wait.decision || wait.jobId !== custody.jobId || wait.taskIndex !== custody.taskIndex ||
      wait.decision.threadId !== custody.threadId || wait.decision.generation !== custody.generation) return false;
    // Settlement updates this same row. Lock it before the job so a concurrent
    // answer either observes the parked job or prevents the park altogether.
    const rows = await this.database.query(`WITH open_question AS MATERIALIZED (
      SELECT id FROM human_decisions WHERE id=$10
        AND record->>'kind'='question' AND record->'askerCustody'=$11::jsonb
        AND (status IN ('pending','deferred') OR (status='expired' AND record->>'attention'='active'))
        AND COALESCE(record->>'attention','active') NOT IN ('answered','dismissed')
      FOR UPDATE
    ), parked AS (
      UPDATE agent_jobs SET tasks=$7::jsonb, status=$8, waiting_on_children=0
      WHERE job_id=$1 AND status IN ('running','parked') AND tasks=$9::jsonb AND EXISTS (SELECT 1 FROM open_question)
        AND tasks -> $2::int ->> 'status' IN ('running','parked')
        AND tasks -> $2::int ->> 'threadId'=$5
        AND COALESCE(tasks -> $2::int ->> 'generation','1')=$6
        AND tasks -> $2::int ->> 'returnedAt' IS NULL
      RETURNING job_id
    ) INSERT INTO agent_task_waits (job_id, task_index, wake_at, reason, state, decision_timer)
      SELECT job_id,$2::int,$3::timestamptz,$4::text,'scheduled',$12::jsonb FROM parked
      ON CONFLICT (job_id, task_index) DO UPDATE SET wake_at=EXCLUDED.wake_at, reason=EXCLUDED.reason, state='scheduled', decision_timer=EXCLUDED.decision_timer, updated_at=now()
      RETURNING job_id`, [custody.jobId, custody.taskIndex, wait.wakeAt, wait.reason, custody.threadId, String(custody.generation),
      JSON.stringify(parkedTasks), status, JSON.stringify(previousTasks), wait.decision.id, JSON.stringify(custody), JSON.stringify(wait.decision)]);
    return rows.length > 0;
  }

  async pending(jobId: string, taskIndex: number): Promise<AgentTaskWait | null> {
    const rows = await this.database.query<any>(`SELECT * FROM agent_task_waits WHERE job_id=$1 AND task_index=$2 AND state='scheduled'`, [jobId, taskIndex]);
    return rows[0] ? this.map(rows[0]) : null;
  }

  async claim(jobId: string, taskIndex: number, decision?: DecisionTimerIdentity): Promise<AgentTaskWait | null> {
    const rows = await this.database.query<any>(`UPDATE agent_task_waits AS wait SET state='claimed', updated_at=now()
      WHERE job_id=$1 AND task_index=$2 AND state='scheduled'
        AND (($3::jsonb IS NULL AND decision_timer IS NULL AND NOT EXISTS (
          SELECT 1 FROM human_decisions d
          WHERE d.id=substring(wait.reason FROM '^Waiting for decision (.+)$') AND d.record->>'kind'='question'
            AND COALESCE(d.record#>>'{askerCustody,jobId}',d.record#>>'{payload,askerJobId}')=wait.job_id
            AND COALESCE(d.record#>>'{askerCustody,taskIndex}',d.record#>>'{payload,askerTaskIndex}')=wait.task_index::text))
          OR (decision_timer=$3::jsonb AND wake_at<=now() AND EXISTS (
            SELECT 1 FROM agent_jobs j WHERE j.job_id=wait.job_id AND j.status IN ('running','parked')
              AND j.tasks -> wait.task_index ->> 'status'='parked'
              AND j.tasks -> wait.task_index ->> 'threadId'=wait.decision_timer->>'threadId'
              AND COALESCE(j.tasks -> wait.task_index ->> 'generation','1')=wait.decision_timer->>'generation'
              AND j.tasks -> wait.task_index ->> 'returnedAt' IS NULL)))
      RETURNING *`, [jobId, taskIndex, decision ? JSON.stringify(decision) : null]);
    return rows[0] ? this.map(rows[0]) : null;
  }

  /** Hand back only the same claimed wait; never revive a cancelled or replaced decision timer. */
  async release(jobId: string, taskIndex: number, wakeAt: Date, decision?: DecisionTimerIdentity): Promise<AgentTaskWait | null> {
    const rows = await this.database.query<any>(`UPDATE agent_task_waits SET state='scheduled', wake_at=$3, updated_at=now()
      WHERE job_id=$1 AND task_index=$2 AND state='claimed'
        AND decision_timer IS NOT DISTINCT FROM $4::jsonb RETURNING *`, [jobId, taskIndex, wakeAt, decision ? JSON.stringify(decision) : null]);
    return rows[0] ? this.map(rows[0]) : null;
  }

  async isCurrentDecisionWake(wait: AgentTaskWait): Promise<boolean> {
    if (!wait.decision) return false;
    const rows = await this.database.query(`SELECT 1 FROM agent_task_waits w
      JOIN agent_jobs j ON j.job_id=w.job_id
      JOIN human_decisions d ON d.id=w.decision_timer->>'id'
      WHERE w.job_id=$1 AND w.task_index=$2 AND w.state='claimed' AND w.decision_timer=$3::jsonb
        AND j.status IN ('running','parked')
        AND j.tasks -> $2::int ->> 'status'='parked'
        AND j.tasks -> $2::int ->> 'threadId'=w.decision_timer->>'threadId'
        AND COALESCE(j.tasks -> $2::int ->> 'generation','1')=w.decision_timer->>'generation'
        AND j.tasks -> $2::int ->> 'returnedAt' IS NULL
        AND d.status IN ('pending','deferred','expired')
        AND COALESCE(d.record->>'attention','active') NOT IN ('answered','dismissed')`,
    [wait.jobId, wait.taskIndex, JSON.stringify(wait.decision)]);
    return rows.length > 0;
  }

  async transitionDecisionWake(wait: AgentTaskWait, previousTasks: unknown[], nextTasks: unknown[], status: string, from: 'parked' | 'running'): Promise<boolean> {
    if (!wait.decision) return false;
    const rows = await this.database.query(`UPDATE agent_jobs SET tasks=$6::jsonb, status=$7, waiting_on_children=0
      WHERE job_id=$1 AND status IN ('running','parked') AND tasks=$5::jsonb
        AND tasks -> $2::int ->> 'status'=$8
        AND tasks -> $2::int ->> 'threadId'=$3
        AND COALESCE(tasks -> $2::int ->> 'generation','1')=$4
        AND tasks -> $2::int ->> 'returnedAt' IS NULL
        AND ($8='running' OR EXISTS (SELECT 1 FROM agent_task_waits w
          JOIN human_decisions d ON d.id=w.decision_timer->>'id'
          WHERE w.job_id=$1 AND w.task_index=$2 AND w.state='claimed' AND w.decision_timer=$9::jsonb
            AND d.status IN ('pending','deferred','expired')
            AND COALESCE(d.record->>'attention','active') NOT IN ('answered','dismissed')))
      RETURNING job_id`, [wait.jobId, wait.taskIndex, wait.decision.threadId, String(wait.decision.generation),
      JSON.stringify(previousTasks), JSON.stringify(nextTasks), status, from, JSON.stringify(wait.decision)]);
    return rows.length > 0;
  }

  async cancel(jobId: string, taskIndex: number): Promise<boolean> {
    const rows = await this.database.query<any>(`UPDATE agent_task_waits SET state='cancelled', updated_at=now() WHERE job_id=$1 AND task_index=$2 AND state='scheduled' RETURNING job_id`, [jobId, taskIndex]);
    return rows.length > 0;
  }

  async scheduled(): Promise<AgentTaskWait[]> {
    return (await this.database.query<any>(`SELECT * FROM agent_task_waits WHERE state='scheduled' ORDER BY wake_at`)).map(row => this.map(row));
  }
}
