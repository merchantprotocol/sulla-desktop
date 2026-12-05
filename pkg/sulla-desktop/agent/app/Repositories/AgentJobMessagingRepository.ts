// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import * as crypto from 'crypto';
import { Repository } from '@sulla/foundation';

import { AgentJobMessage as AgentJobMessageModel } from '../Models/AgentJobMessage';
import type { AgentJobTaskTarget, AgentJobTaskIdentity, AgentJobMessage, AgentJobMessageKind, AgentJobCheckin, AgentJobCheckinReceipt, AgentJobTaskTelemetry } from '../../database/models/AgentJobMessagingModel';

export class AgentJobMessagingRepository extends Repository<AgentJobMessageModel> {
  protected readonly model = AgentJobMessageModel;
  private static readonly TELEMETRY_TTL_MS = 5_000;
  private telemetryVersion = 0;
  private readonly telemetryReads = new Map<string, { expiresAt: number; version: number; value: Record<string, Record<number, AgentJobTaskTelemetry>> }>();
  private readonly telemetryInFlight = new Map<string, Promise<Record<string, Record<number, AgentJobTaskTelemetry>>>>();
  private telemetryClock: () => number = Date.now;
  /** Test seam for the telemetry cache clock. */
  setClock(clock: () => number): void { this.telemetryClock = clock; }
  /** Every check-in/message write goes through this repository; each one invalidates the telemetry cache. */
  private telemetryChanged(): void { this.telemetryVersion++; this.telemetryReads.clear(); }
  private rowToTarget(row: any): AgentJobTaskTarget { return { jobId: row.job_id, taskIndex: Number(row.task_index), jobStatus: row.job_status, taskStatus: row.task_status, threadId: row.thread_id || undefined, parentChannel: row.parent_channel || undefined, parentThreadId: row.parent_thread_id || undefined, label: row.label || undefined, agentId: row.agent_id || undefined, spawnMode: row.spawn_mode === 'sync' ? 'sync' : row.spawn_mode === 'async' ? 'async' : undefined, parentJobId: row.parent_job_id ?? null }; }
  private rowToMessage(row: any): AgentJobMessage { return { id: row.id, jobId: row.job_id, taskIndex: Number(row.task_index), message: row.message, messageKind: row.message_kind ?? 'orchestrator', createdAt: new Date(row.created_at).getTime(), deliveredAt: row.delivered_at ? new Date(row.delivered_at).getTime() : undefined }; }
  private rowToCheckin(row: any): AgentJobCheckin { return { step: row.step, summary: row.summary, filesTouched: Array.isArray(row.files_touched) ? row.files_touched : [], blockers: Array.isArray(row.blockers) ? row.blockers : [], percent: row.percent == null ? undefined : Number(row.percent), createdAt: new Date(row.created_at).getTime() }; }

  async taskForThread(threadId: string): Promise<AgentJobTaskTarget | null> {
    const rows = await this.connection.select<any>(
      `WITH candidate_tasks AS MATERIALIZED (
         SELECT job_id, task_index, thread_id, label, agent_id
           FROM agent_job_tasks
          WHERE thread_id = $1 AND thread_id IS NOT NULL
       )
       SELECT j.job_id, j.status AS job_status, j.parent_channel, j.parent_thread_id, j.parent_job_id,
              candidate.task_index AS task_index, (j.tasks -> candidate.task_index)->>'status' AS task_status,
              candidate.thread_id AS thread_id, candidate.label AS label, candidate.agent_id AS agent_id,
              (j.tasks -> candidate.task_index)->>'spawnMode' AS spawn_mode
         FROM candidate_tasks candidate
         JOIN agent_jobs j ON j.job_id = candidate.job_id
        ORDER BY j.created_at DESC, candidate.task_index ASC
        LIMIT 1`,
      [threadId],
    );

    return rows?.[0] ? this.rowToTarget(rows[0]) : null;
  }

  async targetsForJob(jobId: string, requestedTaskIndex?: number): Promise<AgentJobTaskTarget[]> {
    const rows = await this.connection.select<any>(
      `SELECT j.job_id, j.status AS job_status, j.parent_channel, j.parent_thread_id, j.parent_job_id,
              task.ordinality - 1 AS task_index,
              task.value->>'status' AS task_status,
              task.value->>'threadId' AS thread_id,
              task.value->>'label' AS label,
              task.value->>'agentId' AS agent_id,
              task.value->>'spawnMode' AS spawn_mode
         FROM agent_jobs j
         CROSS JOIN LATERAL jsonb_array_elements(j.tasks) WITH ORDINALITY AS task(value, ordinality)
        WHERE j.job_id = $1
        ORDER BY task.ordinality`,
      [jobId],
    );
    const targets = (rows ?? []).map(row => this.rowToTarget(row));

    return targets.filter(target =>
      (requestedTaskIndex === undefined || target.taskIndex === requestedTaskIndex) &&
      ['queued', 'running', 'parked'].includes(target.taskStatus),
    );
  }

  async queueMessage(target: AgentJobTaskTarget, message: string, messageKind: AgentJobMessageKind = 'orchestrator'): Promise<AgentJobMessage> {
    const id = crypto.randomUUID();
    const rows = await this.connection.select<any>(
      `INSERT INTO agent_job_messages (id, job_id, task_index, message, message_kind)
       VALUES ($1, $2, $3, $4, $5)
       RETURNING *`,
      [id, target.jobId, target.taskIndex, message, messageKind],
    );
    this.telemetryChanged();

    return this.rowToMessage(rows[0]);
  }

  /** Atomically queue a task-scoped message only while its exact open thread identity is still current. */
  async queueMessageForCurrentTarget(target: AgentJobTaskTarget, expected: AgentJobTaskIdentity, message: string,
    messageKind: AgentJobMessageKind = 'orchestrator'): Promise<AgentJobMessage | null> {
    if (target.jobId !== expected.jobId || target.taskIndex !== expected.taskIndex || target.threadId !== expected.threadId || !expected.threadId) return null;
    const id = crypto.randomUUID();
    const rows = await this.connection.select<any>(
      `WITH locked_job AS MATERIALIZED (
         SELECT job_id, status, tasks
           FROM agent_jobs
          WHERE job_id = $2 AND status IN ('running', 'parked')
          FOR UPDATE
       ), current_task AS (
         SELECT job.job_id
           FROM locked_job job
           CROSS JOIN LATERAL jsonb_array_elements(job.tasks) WITH ORDINALITY AS task(value, ordinality)
          WHERE task.ordinality = $3::int + 1
            AND task.value->>'threadId' = $6
            AND task.value->>'status' IN ('queued', 'running', 'parked')
       )
       INSERT INTO agent_job_messages (id, job_id, task_index, message, message_kind, delivery_thread_id)
       SELECT $1, current_task.job_id, $3, $4, $5, $6
         FROM current_task
       RETURNING *`,
      [id, expected.jobId, expected.taskIndex, message, messageKind, expected.threadId],
    );
    if (!rows?.[0]) return null;
    this.telemetryChanged();

    return this.rowToMessage(rows[0]);
  }

  /** Re-check an exact live identity immediately before attempting delivery. */
  async isTargetCurrent(expected: AgentJobTaskIdentity): Promise<boolean> {
    if (!expected.jobId || !Number.isInteger(expected.taskIndex) || !expected.threadId) return false;
    const rows = await this.connection.select<any>(
      `SELECT 1
         FROM agent_jobs j
        WHERE j.job_id = $1
          AND j.status IN ('running', 'parked')
          AND (j.tasks -> $2::int)->>'threadId' = $3
          AND (j.tasks -> $2::int)->>'status' IN ('queued', 'running', 'parked')
        LIMIT 1`,
      [expected.jobId, expected.taskIndex, expected.threadId],
    );
    return rows.length > 0;
  }

  async pendingMessagesForThread(threadId: string, expectedTarget?: AgentJobTaskIdentity): Promise<AgentJobMessage[]> {
    if (expectedTarget && (expectedTarget.threadId !== threadId || !expectedTarget.jobId ||
      !Number.isInteger(expectedTarget.taskIndex) || expectedTarget.taskIndex < 0)) return [];
    const targetFilter = expectedTarget ? 'AND job_id = $2 AND task_index = $3' : '';
    const bindings = expectedTarget ? [threadId, expectedTarget.jobId, expectedTarget.taskIndex] : [threadId];
    const rows = await this.connection.select<any>(
      `WITH candidate_tasks AS MATERIALIZED (
         SELECT job_id, task_index
           FROM agent_job_tasks
          WHERE thread_id = $1 AND thread_id IS NOT NULL ${ targetFilter }
       )
       SELECT m.*
         FROM candidate_tasks candidate
         JOIN agent_job_messages m ON m.job_id = candidate.job_id AND m.task_index = candidate.task_index
         JOIN agent_jobs j ON j.job_id = candidate.job_id
        WHERE m.delivered_at IS NULL
          AND (m.delivery_thread_id IS NULL OR m.delivery_thread_id = $1)
          AND j.status IN ('running', 'parked')
          AND (j.tasks -> candidate.task_index)->>'threadId' = $1
          AND (j.tasks -> candidate.task_index)->>'status' IN ('queued', 'running', 'parked')
        ORDER BY m.created_at ASC`,
      bindings,
    );

    return (rows ?? []).map(row => this.rowToMessage(row));
  }

  async markMessagesDelivered(ids: string[], threadId: string, expectedTarget?: AgentJobTaskIdentity): Promise<string[]> {
    if (ids.length === 0) return [];
    if (expectedTarget && (expectedTarget.threadId !== threadId || !expectedTarget.jobId ||
      !Number.isInteger(expectedTarget.taskIndex) || expectedTarget.taskIndex < 0)) return [];
    const targetFilter = expectedTarget ? 'AND m.job_id = $3 AND m.task_index = $4' : '';
    const bindings = expectedTarget
      ? [ids as unknown as string, threadId, expectedTarget.jobId, expectedTarget.taskIndex]
      : [ids as unknown as string, threadId];
    const rows = await this.connection.select<any>(
      `UPDATE agent_job_messages AS m
          SET delivered_at = now(), delivery_thread_id = $2
        WHERE m.id = ANY($1::text[])
          AND m.delivered_at IS NULL
          AND (m.delivery_thread_id IS NULL OR m.delivery_thread_id = $2)
          AND EXISTS (
            SELECT 1
              FROM agent_jobs j
              JOIN agent_job_tasks current_task
                ON current_task.job_id = m.job_id AND current_task.task_index = m.task_index
             WHERE j.job_id = m.job_id
               AND j.status IN ('running', 'parked')
               AND current_task.thread_id = $2
               AND current_task.thread_id IS NOT NULL
               AND (j.tasks -> m.task_index)->>'threadId' = $2
               AND (j.tasks -> m.task_index)->>'status' IN ('queued', 'running', 'parked')
          )
          ${ targetFilter }
        RETURNING m.id`,
      bindings,
    );
    this.telemetryChanged();

    return (rows ?? []).map(row => row.id as string);
  }

  async appendCheckin(threadId: string, input: {
    step: string;
    summary: string;
    filesTouched?: string[];
    blockers?: string[];
    percent?: number;
  }): Promise<AgentJobCheckinReceipt | null> {
    const target = await this.taskForThread(threadId);
    // A parked manager's job row only flips back to 'running' when its own
    // run settles (completeJob) — it never un-parks mid-wake. Rejecting
    // 'parked' here would silently drop every check-in a rehydrated manager
    // sends before it finishes, so it is accepted the same as recordTaskReturn
    // and sendJobMessage already do.
    if (!target || !['running', 'parked'].includes(target.jobStatus) || !['queued', 'running', 'parked'].includes(target.taskStatus)) return null;

    const rows = await this.connection.select<any>(
      `WITH previous AS (
         SELECT blockers
           FROM agent_job_checkins
          WHERE job_id = $1 AND task_index = $2
          ORDER BY created_at DESC
          LIMIT 1
       ), inserted AS (
         INSERT INTO agent_job_checkins
         (job_id, task_index, step, summary, files_touched, blockers, percent)
       VALUES ($1, $2, $3, $4, $5::jsonb, $6::jsonb, $7)
       RETURNING *
       )
       SELECT inserted.*,
              NOT EXISTS (SELECT 1 FROM previous WHERE previous.blockers = inserted.blockers) AS blockers_changed
         FROM inserted`,
      [
        target.jobId,
        target.taskIndex,
        input.step,
        input.summary,
        JSON.stringify(input.filesTouched ?? []),
        JSON.stringify(input.blockers ?? []),
        input.percent ?? null,
      ],
    );
    this.telemetryChanged();

    return { target, checkin: this.rowToCheckin(rows[0]), blockersChanged: Boolean(rows[0].blockers_changed) };
  }

  async checkinsForTask(jobId: string, taskIndex: number): Promise<AgentJobCheckin[]> {
    const rows = await this.connection.select<any>(
      'SELECT * FROM agent_job_checkins WHERE job_id = $1 AND task_index = $2 ORDER BY created_at ASC',
      [jobId, taskIndex],
    );
    return (rows ?? []).map(row => this.rowToCheckin(row));
  }

  /** Every message queued to one task, oldest first, word for word. */
  async messagesForTask(jobId: string, taskIndex: number): Promise<AgentJobMessage[]> {
    const rows = await this.connection.select<any>(
      'SELECT * FROM agent_job_messages WHERE job_id = $1 AND task_index = $2 ORDER BY created_at ASC',
      [jobId, taskIndex],
    );
    return (rows ?? []).map(row => this.rowToMessage(row));
  }

  async telemetryForJob(jobId: string): Promise<Record<number, AgentJobTaskTelemetry>> {
    const [checkinRows, messageRows] = await Promise.all([
      this.connection.select<any>(
        // Only the 3 newest per task are ever kept below; do not drag a long-running job's whole history.
        `SELECT * FROM (
           SELECT c.*, row_number() OVER (PARTITION BY task_index ORDER BY created_at DESC) AS rn
             FROM agent_job_checkins c WHERE job_id = $1
         ) recent WHERE rn <= 3
          ORDER BY task_index, created_at DESC`,
        [jobId],
      ),
      this.connection.select<any>(
        `SELECT task_index,
                count(*) FILTER (WHERE delivered_at IS NULL)::int AS count,
                max(delivered_at) AS last_delivered_at
           FROM agent_job_messages
          WHERE job_id = $1
          GROUP BY task_index`,
        [jobId],
      ),
    ]);
    const telemetry: Record<number, AgentJobTaskTelemetry> = {};
    const ensure = (index: number) => telemetry[index] ??= {
      latestCheckin: null,
      checkins: [],
      undeliveredMessages: 0,
      lastMessageDeliveredAt: null,
    };

    for (const row of checkinRows ?? []) {
      const entry = ensure(Number(row.task_index));
      if (entry.checkins.length < 3) entry.checkins.push(this.rowToCheckin(row));
      entry.latestCheckin ??= this.rowToCheckin(row);
    }
    for (const row of messageRows ?? []) {
      const entry = ensure(Number(row.task_index));
      entry.undeliveredMessages = Number(row.count);
      entry.lastMessageDeliveredAt = row.last_delivered_at ? new Date(row.last_delivered_at).getTime() : null;
    }

    return telemetry;
  }

  /** Newest check-in time (ms) for one task: a single (job_id, task_index, created_at DESC) index probe. */
  async latestCheckinAt(jobId: string, taskIndex: number): Promise<number | null> {
    const rows = await this.connection.select<any>(
      `SELECT created_at FROM agent_job_checkins WHERE job_id = $1 AND task_index = $2 ORDER BY created_at DESC LIMIT 1`,
      [jobId, taskIndex],
    );
    return rows?.[0]?.created_at ? new Date(rows[0].created_at).getTime() : null;
  }

  /** Compact telemetry for a job list: one latest check-in and one message count per task. */
  async latestTelemetryForJobs(jobIds: string[]): Promise<Record<string, Record<number, AgentJobTaskTelemetry>>> {
    if (jobIds.length === 0) return {};
    // Polled by several surfaces: serve a recent identical read, and share one query between concurrent callers.
    const key = [...new Set(jobIds)].sort().join('\u0000');
    const cached = this.telemetryReads.get(key);
    if (cached && cached.expiresAt > this.telemetryClock() && cached.version === this.telemetryVersion) return cached.value;
    const running = this.telemetryInFlight.get(key);
    if (running) return running;
    const version = this.telemetryVersion;
    const read = this.queryLatestTelemetry(jobIds).then((value) => {
      if (version === this.telemetryVersion) {
        if (this.telemetryReads.size >= 64) this.telemetryReads.delete(this.telemetryReads.keys().next().value!);
        this.telemetryReads.set(key, { expiresAt: this.telemetryClock() + AgentJobMessagingRepository.TELEMETRY_TTL_MS, version, value });
      }
      return value;
    }).finally(() => { if (this.telemetryInFlight.get(key) === read) this.telemetryInFlight.delete(key); });
    this.telemetryInFlight.set(key, read);
    return read;
  }

  private async queryLatestTelemetry(jobIds: string[]): Promise<Record<string, Record<number, AgentJobTaskTelemetry>>> {
    const [checkinRows, messageRows] = await Promise.all([
      this.connection.select<any>(
        `SELECT DISTINCT ON (job_id, task_index) job_id, task_index, step, summary, files_touched, blockers, percent, created_at
           FROM agent_job_checkins
          WHERE job_id = ANY($1::text[])
          ORDER BY job_id, task_index, created_at DESC`,
        [jobIds as unknown as string],
      ),
      this.connection.select<any>(
        `SELECT job_id, task_index,
                count(*) FILTER (WHERE delivered_at IS NULL)::int AS count,
                max(delivered_at) AS last_delivered_at
           FROM agent_job_messages
          WHERE job_id = ANY($1::text[])
          GROUP BY job_id, task_index`,
        [jobIds as unknown as string],
      ),
    ]);
    const result: Record<string, Record<number, AgentJobTaskTelemetry>> = {};
    const ensure = (jobId: string, index: number) => {
      result[jobId] ??= {};
      return result[jobId][index] ??= { latestCheckin: null, checkins: [], undeliveredMessages: 0, lastMessageDeliveredAt: null };
    };
    for (const row of checkinRows ?? []) ensure(row.job_id, Number(row.task_index)).latestCheckin = this.rowToCheckin(row);
    for (const row of messageRows ?? []) {
      const entry = ensure(row.job_id, Number(row.task_index));
      entry.undeliveredMessages = Number(row.count);
      entry.lastMessageDeliveredAt = row.last_delivered_at ? new Date(row.last_delivered_at).getTime() : null;
    }
    return result;
  }
}
