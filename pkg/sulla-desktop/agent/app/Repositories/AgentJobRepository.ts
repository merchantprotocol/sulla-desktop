// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import { randomUUID } from 'node:crypto';

import { Repository, type Clock, type Connection } from '@sulla/foundation';

import { resultTracking, type ResultActivityRecord } from '../../../shared/agentResults/AgentResultCard';
import { AgentJob as AgentJobModel } from '../Models/AgentJob';
import { AgentJobLiveRowCache } from './AgentJobLiveRowCache';
import type { AgentJob, AgentJobResult, AgentJobTask, OrphanedChildNotice } from '../../tools/agents/jobRegistry';

const JOB_SELECT_COLUMNS = `job_id, status, created_at, finished_at, task_count, results, tasks, error,
  parent_channel, parent_thread_id, parent_agent_id, visibility, parent_job_id, parent_task_index,
  parent_job_detached, project_task_ids, completion_delivered_at, waiting_on_children, restart_resume_count, dismissed_at,
  stopped_by, stop_reason, orphaned_child_notices`;

export class AgentJobRepository extends Repository<AgentJobModel> {
  protected readonly model = AgentJobModel;

  constructor(connection: Connection, clock?: Clock, private readonly liveRows: AgentJobLiveRowCache = new AgentJobLiveRowCache()) {
    super(connection, clock);
  }

  map(row: Record<string, any>): AgentJob {
    return {
      jobId: row.job_id, status: row.status, createdAt: new Date(row.created_at).getTime(),
      finishedAt: row.finished_at ? new Date(row.finished_at).getTime() : null,
      taskCount: Number(row.task_count) || 0, results: Array.isArray(row.results) ? row.results : [],
      tasks: Array.isArray(row.tasks) ? row.tasks : [], error: row.error ?? undefined,
      parentChannel: row.parent_channel ?? undefined, parentThreadId: row.parent_thread_id ?? undefined,
      parentAgentId: row.parent_agent_id ?? undefined, visibility: row.visibility === 'tab' ? 'tab' : 'hidden',
      parentJobId: row.parent_job_id ?? null, parentTaskIndex: row.parent_task_index == null ? null : Number(row.parent_task_index),
      ...(row.parent_job_detached === true || row.parent_job_detached === 't' ? { parentJobDetached: true } : {}),
      projectTaskIds: Array.isArray(row.project_task_ids) ? row.project_task_ids : [],
      completionDeliveredAt: row.completion_delivered_at ? new Date(row.completion_delivered_at).getTime() : null,
      waitingOnChildren: Number(row.waiting_on_children) || 0,
      restartResumeCount: Number(row.restart_resume_count) || 0,
      dismissedAt: row.dismissed_at ? new Date(row.dismissed_at).getTime() : null,
      stoppedBy: row.stopped_by === 'human' ? 'human' : (row.stopped_by?.system
        ? { system: String(row.stopped_by.system) }
        : row.stopped_by ? { agentId: String(row.stopped_by.agentId), threadId: String(row.stopped_by.threadId) } : undefined),
      stopReason: row.stop_reason ?? undefined,
      orphanedChildNotices: Array.isArray(row.orphaned_child_notices) ? row.orphaned_child_notices : [],
    };
  }

  async sweepInterruptedJobs(): Promise<void> { /* recovery is driven by claimInterruptedJobs after channels subscribe */ }


  async insertJob(job: AgentJob): Promise<void> {
    await this.connection.run(`INSERT INTO agent_jobs (job_id, status, task_count, parent_channel, parent_thread_id, created_at, tasks, visibility, parent_agent_id, parent_job_detached) VALUES ($1, 'running', $2, $4, $5, to_timestamp($3 / 1000.0), $6::jsonb, $7, $8, $9) ON CONFLICT (job_id) DO NOTHING`,
      [job.jobId, job.taskCount, job.createdAt, job.parentChannel ?? null, job.parentThreadId ?? null, JSON.stringify(job.tasks), job.visibility ?? 'hidden', job.parentAgentId ?? null, Boolean(job.parentJobDetached)]);
  }

  async replaceState(job: AgentJob): Promise<void> {
    await this.connection.run(`UPDATE agent_jobs SET status = CASE WHEN status = 'stopped' THEN status ELSE $2 END, ${ this.keepIfUnchanged('tasks', '$3') }, ${ this.keepIfUnchanged('results', '$4') },
      error = $5, finished_at = CASE WHEN $6::bigint IS NULL THEN NULL ELSE to_timestamp($6 / 1000.0) END,
      waiting_on_children = $7,
      completion_delivered_at = CASE WHEN $8::bigint IS NULL THEN NULL ELSE to_timestamp($8 / 1000.0) END,
      dismissed_at = CASE WHEN $9::bigint IS NULL THEN NULL ELSE to_timestamp($9 / 1000.0) END,
      restart_resume_count = $10, stopped_by = $11::jsonb, stop_reason = $12
      WHERE job_id = $1`, [job.jobId, job.status, JSON.stringify(job.tasks),
      JSON.stringify(job.results), job.error ?? null, job.finishedAt, job.waitingOnChildren ?? 0,
      job.completionDeliveredAt ?? null, job.dismissedAt ?? null, job.restartResumeCount ?? 0,
      job.stoppedBy ? JSON.stringify(job.stoppedBy) : null, job.stopReason ?? null]);
  }

  async replaceStateIfActivityUnchanged(job: AgentJob, taskIndex: number, observedActivity: number | null): Promise<boolean> {
    const rows = await this.connection.select(`UPDATE agent_jobs SET status = $2, ${ this.keepIfUnchanged('tasks', '$3') }, ${ this.keepIfUnchanged('results', '$4') },
      error = $5, finished_at = CASE WHEN $6::bigint IS NULL THEN NULL ELSE to_timestamp($6 / 1000.0) END,
      waiting_on_children = $7 WHERE job_id = $1 AND COALESCE(
        (SELECT (extract(epoch from max(created_at))*1000)::bigint FROM agent_job_checkins WHERE job_id = $1 AND task_index = $8),
        (tasks->$8->>'startedAt')::bigint, (extract(epoch from created_at)*1000)::bigint) = $9 RETURNING job_id`,
    [job.jobId, job.status, JSON.stringify(job.tasks), JSON.stringify(job.results), job.error ?? null, job.finishedAt,
      job.waitingOnChildren ?? 0, taskIndex, observedActivity ?? job.createdAt]);
    return rows.length === 1;
  }

  async updateTasks(jobId: string, tasks: AgentJobTask[]): Promise<void> {
    await this.connection.run(`UPDATE agent_jobs SET tasks = $2::jsonb WHERE job_id = $1 AND status IN ('running', 'parked')`, [jobId, JSON.stringify(tasks)]);
  }

  /** Acknowledge one consumed task without reopening terminal rows to general task mutation. */
  async markTaskCompletionDelivered(jobId: string, taskIndex: number, deliveredAt: number): Promise<void> {
    await this.connection.run(`UPDATE agent_jobs
      SET tasks = jsonb_set(tasks, ARRAY[$2::text, 'completionDeliveredAt'], to_jsonb($3::bigint), true)
      WHERE job_id = $1
        AND (tasks -> $2::int) IS NOT NULL
        AND (tasks -> $2::int) ->> 'completionDeliveredAt' IS NULL`, [jobId, taskIndex, deliveredAt]);
  }

  async markTaskCompletionFirstDelivered(jobId: string, taskIndex: number, deliveredAt: number): Promise<boolean> {
    const rows = await this.connection.select(`UPDATE agent_jobs
      SET tasks = jsonb_set(tasks, ARRAY[$2::text, 'completionFirstDeliveredAt'], to_jsonb($3::bigint), true)
      WHERE job_id = $1
        AND (tasks -> $2::int) IS NOT NULL
        AND (tasks -> $2::int) ->> 'completionFirstDeliveredAt' IS NULL
      RETURNING job_id`, [jobId, taskIndex, deliveredAt]);
    return rows.length > 0;
  }

  async updateTaskCompletions(jobId: string, taskIndex: number, tasks: AgentJobTask[], results: AgentJobResult[]): Promise<void> {
    const task = tasks[taskIndex];
    const generation = task?.generation ?? 1;
    await this.connection.run(`WITH history AS (
      INSERT INTO agent_job_result_history
        (job_id, task_index, generation, task_status, result, completion, summary, returned_at, finished_at, completion_delivered_at)
      VALUES ($1, $2, $3, $4, $5::jsonb, $6::jsonb, $7,
        CASE WHEN $8::bigint IS NULL THEN NULL ELSE to_timestamp($8 / 1000.0) END,
        CASE WHEN $9::bigint IS NULL THEN NULL ELSE to_timestamp($9 / 1000.0) END,
        CASE WHEN $10::bigint IS NULL THEN NULL ELSE to_timestamp($10 / 1000.0) END)
      ON CONFLICT (job_id, task_index, generation) DO UPDATE SET
        task_status = EXCLUDED.task_status, result = EXCLUDED.result, completion = EXCLUDED.completion,
        summary = EXCLUDED.summary, returned_at = EXCLUDED.returned_at, finished_at = EXCLUDED.finished_at,
        completion_delivered_at = EXCLUDED.completion_delivered_at, recorded_at = now()
    ) UPDATE agent_jobs SET ${ this.keepIfUnchanged('tasks', '$11') }, ${ this.keepIfUnchanged('results', '$12') } WHERE job_id = $1`,
    [jobId, taskIndex, generation, task?.status ?? 'error', JSON.stringify(task?.result ?? null),
      JSON.stringify(task?.completion ?? results[taskIndex] ?? null), task?.summary ?? null, task?.returnedAt ?? null,
      task?.finishedAt ?? null, task?.completionDeliveredAt ?? null, JSON.stringify(tasks), JSON.stringify(results)]);
  }

  /** Atomically archive the settled generation and claim exactly one reopened generation. */
  async claimReopen(jobId: string, taskIndex: number, expectedGeneration: number): Promise<{ generation: number; leaseId: string } | undefined> {
    const leaseId = randomUUID();
    // Seed legacy generation state separately. PostgreSQL data-modifying CTEs
    // share one snapshot, so an UPDATE cannot see a row inserted by a sibling
    // CTE in the same statement. This insert is idempotent and changes no claim.
    await this.connection.run(`INSERT INTO agent_job_task_reopens (job_id, task_index, generation, reopen_count)
      SELECT $1, $2, COALESCE((tasks -> $2::int ->> 'generation')::int, 1),
        COALESCE((tasks -> $2::int ->> 'reopenCount')::int, 0)
      FROM agent_jobs WHERE job_id = $1 AND (tasks -> $2::int) IS NOT NULL
      ON CONFLICT (job_id, task_index) DO NOTHING`, [jobId, taskIndex]);
    const rows = await this.connection.select(`WITH current_task AS (
      SELECT job_id, tasks -> $2::int AS task
      FROM agent_jobs WHERE job_id = $1 FOR UPDATE
    ), eligible AS (
      SELECT current_task.task, state.generation, state.reopen_count
      FROM current_task JOIN agent_job_task_reopens state ON state.job_id = $1 AND state.task_index = $2
      WHERE current_task.task->>'status' IN ('completed', 'blocked')
        AND state.generation = $3 AND state.reopen_count < 5 AND state.lease_id IS NULL
    ), history AS (
      INSERT INTO agent_job_result_history
        (job_id, task_index, generation, task_status, result, completion, summary, returned_at, finished_at, completion_delivered_at)
      SELECT $1, $2, generation, task->>'status', task->'result', task->'completion', task->>'summary',
        CASE WHEN task->>'returnedAt' IS NULL THEN NULL ELSE to_timestamp((task->>'returnedAt')::bigint / 1000.0) END,
        CASE WHEN task->>'finishedAt' IS NULL THEN NULL ELSE to_timestamp((task->>'finishedAt')::bigint / 1000.0) END,
        CASE WHEN task->>'completionDeliveredAt' IS NULL THEN NULL ELSE to_timestamp((task->>'completionDeliveredAt')::bigint / 1000.0) END
      FROM eligible ON CONFLICT (job_id, task_index, generation) DO NOTHING RETURNING generation
    ), claimed AS (
      UPDATE agent_job_task_reopens r SET generation = r.generation + 1, reopen_count = r.reopen_count + 1,
        lease_id = $4, lease_acquired_at = now(), updated_at = now()
      FROM eligible WHERE r.job_id = $1 AND r.task_index = $2 AND r.generation = $3 AND r.lease_id IS NULL
      RETURNING r.generation, r.reopen_count, r.lease_id
    ) UPDATE agent_jobs j SET status = 'running', finished_at = NULL, completion_delivered_at = NULL,
      tasks = jsonb_set(j.tasks, ARRAY[$2::text],
        ((j.tasks -> $2::int) - 'result' - 'summary' - 'returnedAt' - 'completion' - 'completionDeliveredAt' - 'completionFirstDeliveredAt' - 'finishedAt'
          -- A reopened generation starts with fresh "[SILENT]" settlement state (no inherited reminder, park or blocker marker).
          - 'reminderSent' - 'autoParkCount' - 'silentTurnCount' - 'consumedInputIds' - 'noProgressBlockerPostedAt' - 'waitReason') ||
        jsonb_build_object('status', 'running', 'generation', claimed.generation, 'reopenCount', claimed.reopen_count, 'reopenLeaseId', claimed.lease_id), false)
      FROM claimed WHERE j.job_id = $1 RETURNING claimed.generation, claimed.lease_id`, [jobId, taskIndex, expectedGeneration, leaseId]);
    return rows[0] ? { generation: Number(rows[0].generation), leaseId: String(rows[0].lease_id) } : undefined;
  }

  async recentSpawnJob(parentThreadId: string | undefined, parentAgentId: string | undefined, label: string, since: number): Promise<AgentJob | undefined> {
    const rows = await this.connection.select(`SELECT ${ JOB_SELECT_COLUMNS }
      FROM agent_jobs
      WHERE (($1::text IS NOT NULL AND parent_thread_id = $1) OR ($1::text IS NULL AND parent_thread_id IS NULL AND parent_agent_id = $2))
        AND created_at >= to_timestamp($3 / 1000.0)
        AND status IN ('running', 'parked', 'completed')
        AND jsonb_array_length(tasks) = 1
        AND tasks -> 0 ->> 'status' IN ('queued', 'running', 'parked', 'completed')
        AND tasks -> 0 ->> 'label' = $4
      ORDER BY created_at DESC LIMIT 1`, [parentThreadId ?? null, parentAgentId ?? null, since, label]);
    return rows[0] ? this.map(rows[0]) : undefined;
  }

  async findInlineReview(parentThreadId: string, task: AgentJobTask): Promise<AgentJob | undefined> {
    const ref = task.followUpOf;
    const route = task.workerModelRoute;
    if (!ref || !route || !task.inlineReviewDigest) return undefined;
    const rows = await this.connection.select(`SELECT ${ JOB_SELECT_COLUMNS } FROM agent_jobs
      WHERE parent_thread_id = $1 AND dismissed_at IS NULL
        AND status IN ('running', 'parked', 'completed') AND jsonb_array_length(tasks) = 1
        AND tasks -> 0 ->> 'status' IN ('queued', 'running', 'parked', 'completed')
        AND tasks -> 0 ->> 'agentId' = $2
        AND tasks #>> '{0,followUpOf,jobId}' = $3 AND tasks #>> '{0,followUpOf,taskIndex}' = $4
        AND tasks #>> '{0,workerModelRoute,agentId}' = $5 AND tasks #>> '{0,workerModelRoute,revision}' = $6
        AND tasks -> 0 ->> 'inlineReviewDigest' = $7
        AND COALESCE(tasks #>> '{0,workerModelRoute,editToken}', '') = $8
      ORDER BY created_at DESC LIMIT 1`, [
      parentThreadId, task.agentId, ref.jobId, String(ref.taskIndex), route.agentId, String(route.revision), task.inlineReviewDigest,
      // Every saved selection has a fresh token; the numeric revision alone repeats across saves.
      route.editToken ?? '',
    ]);
    return rows[0] ? this.map(rows[0]) : undefined;
  }

  async jobsForParentThread(parentThreadId: string): Promise<AgentJob[]> {
    const rows = await this.connection.select(`SELECT ${ JOB_SELECT_COLUMNS } FROM (
      SELECT ${ JOB_SELECT_COLUMNS } FROM agent_jobs
      WHERE parent_thread_id = $1 AND dismissed_at IS NULL
      ORDER BY created_at DESC LIMIT 100
    ) bounded ORDER BY created_at ASC`, [parentThreadId]);
    return rows.map(row => this.map(row));
  }

  /** User-triggered cleanup authority must retain terminal jobs and workspace recovery receipts. */
  async jobsForStorageAuthority(): Promise<AgentJob[]> {
    const rows = await this.connection.select(`SELECT ${ JOB_SELECT_COLUMNS } FROM agent_jobs ORDER BY created_at ASC`);
    return rows.map(row => this.map(row));
  }

  /** Recover only jobs with durable direct-parent lifecycle outbox entries. */
  async pendingParentLifecycleNoticeJobIds(): Promise<string[]> {
    const rows = await this.connection.select<{ job_id: string }>(`SELECT j.job_id FROM agent_jobs j
      WHERE EXISTS (
        SELECT 1 FROM jsonb_array_elements(j.tasks) AS task(value)
        WHERE jsonb_typeof(task.value->'parentLifecycleNotices') = 'array'
          AND jsonb_array_length(task.value->'parentLifecycleNotices') > 0
      ) ORDER BY j.created_at ASC`);
    return rows.map(row => String(row.job_id));
  }

  /** Small display-only projection; never loads prompts, reports or tool arguments. */
  async resultTrackingForParentThread(owner: string): Promise<ResultActivityRecord[]> {
    const rows = await this.connection.select(`SELECT j.job_id, (t.ordinality - 1)::int AS task_index,
      t.task->>'threadId' AS thread_id,
      CASE WHEN t.task->>'status' = 'error' AND t.task#>>'{completion,status}' = 'completed' THEN 'completed' ELSE t.task->>'status' END AS status,
      t.task->'followUpOf' AS follow_up_of, t.task->'decisionIds' AS decision_ids
      FROM agent_jobs j CROSS JOIN LATERAL jsonb_array_elements(j.tasks) WITH ORDINALITY AS t(task, ordinality)
      WHERE j.parent_thread_id = $1 ORDER BY j.created_at, t.ordinality`, [owner]);
    return rows.map(row => ({
      jobId:     String(row.job_id),
      taskIndex: Number(row.task_index),
      threadId:  row.thread_id == null ? undefined : String(row.thread_id),
      status:    String(row.status),
      ...resultTracking({ followUpOf: row.follow_up_of, decisionIds: row.decision_ids }),
    }));
  }

  /** Direct children and descendant jobs for one conversation; uses the indexed parent_thread_id path. */
  async lineageForParentThread(parentThreadId: string, limit = 100, includeReports = false): Promise<AgentJob[]> {
    // Walk UP from the small live/recent set instead of DOWN through the thread's whole history:
    // cost is bounded by running/parked + last-24h jobs (retention keeps that set small), not by how
    // many jobs a busy thread ever launched. Ancestors are walked regardless of age, so a running
    // grandchild of a long-finished parent still reaches the root thread. Every job on the path must
    // be undismissed, matching the old downward walk. Depth guard stops malformed cycles.
    // An empty saved task slot is returned in place: removing a key from a JSON null is an error
    // that would otherwise fail the whole chat's read.
    const rows = await this.connection.select(`WITH RECURSIVE up AS (
      SELECT c.job_id AS candidate_id, c.created_at, c.parent_thread_id AS thread, 1 AS depth, c.parent_job_detached AS detached
      FROM agent_jobs c
      WHERE c.dismissed_at IS NULL AND c.parent_thread_id IS NOT NULL
        AND (c.status IN ('running', 'parked') OR c.finished_at >= now() - INTERVAL '24 hours')
      UNION ALL
      SELECT up.candidate_id, up.created_at, p.parent_thread_id, up.depth + 1, p.parent_job_detached
      FROM up
      JOIN agent_job_tasks t ON t.thread_id = up.thread
      JOIN agent_jobs p ON p.job_id = t.job_id
      WHERE NOT up.detached AND up.thread <> $1 AND up.depth < 6 AND p.dismissed_at IS NULL AND p.parent_thread_id IS NOT NULL
    ), selected AS (
      SELECT candidate_id AS job_id, created_at, MIN(depth) AS lineage_depth FROM up WHERE thread = $1
      GROUP BY candidate_id, created_at ORDER BY created_at DESC LIMIT $2
    ) SELECT j.job_id,j.status,j.created_at,j.finished_at,j.task_count,
      CASE WHEN $3::boolean THEN j.results ELSE '[]'::jsonb END AS results,
      (SELECT COALESCE(jsonb_agg(CASE WHEN jsonb_typeof(task.value) <> 'object' THEN task.value
        WHEN $3::boolean THEN task.value ELSE task.value - 'result' - 'completion' END
        ORDER BY task.ordinality), '[]'::jsonb)
        FROM jsonb_array_elements(j.tasks) WITH ORDINALITY task(value, ordinality)) AS tasks,
      j.error,j.parent_channel,j.parent_thread_id,j.parent_agent_id,j.visibility,j.parent_job_id,j.parent_task_index,j.parent_job_detached,j.project_task_ids,
      j.completion_delivered_at,j.waiting_on_children,j.restart_resume_count,j.dismissed_at,j.stopped_by,j.stop_reason,j.orphaned_child_notices
      FROM selected JOIN agent_jobs j ON j.job_id = selected.job_id
      ORDER BY j.created_at ASC, selected.lineage_depth ASC, j.job_id ASC`, [parentThreadId, Math.min(100, Math.max(1, limit)), includeReports]);
    return rows.map(row => this.map(row));
  }

  async dismissTasks(jobId: string, parentThreadId: string, tasks: AgentJobTask[], allDismissed: boolean): Promise<void> {
    await this.connection.run(`UPDATE agent_jobs SET tasks = $3::jsonb, dismissed_at = CASE WHEN $4 THEN now() ELSE dismissed_at END WHERE job_id = $1 AND parent_thread_id = $2`, [jobId, parentThreadId, JSON.stringify(tasks), allDismissed]);
  }

  async stop(jobId: string, tasks: AgentJobTask[], stoppedBy: AgentJob['stoppedBy'], reason: string): Promise<void> {
    await this.connection.run(`UPDATE agent_jobs SET status = 'stopped', finished_at = now(), waiting_on_children = 0, completion_delivered_at = now(), tasks = $2::jsonb, stopped_by = $3::jsonb, stop_reason = $4 WHERE job_id = $1 AND status IN ('running', 'parked', 'failed')`, [jobId, JSON.stringify(tasks), JSON.stringify(stoppedBy), reason]);
  }

  /** Read-only deterministic tree discovery. State transitions are owned by AgentStateService.mutateJob. */
  async cascadeJobs(jobId: string): Promise<AgentJob[]> {
    // The mutation loop re-reads each job by id. Tree discovery only needs ids, so walk
    // the normalized thread index instead of transferring each descendant's task/results JSON.
    const rows = await this.connection.select(`WITH RECURSIVE descendants(job_id) AS (
      SELECT job_id FROM agent_jobs WHERE job_id = $1
      UNION
      SELECT child.job_id FROM descendants parent
        JOIN agent_job_tasks task ON task.job_id = parent.job_id AND task.thread_id IS NOT NULL
        JOIN agent_jobs child ON child.parent_thread_id = task.thread_id AND NOT child.parent_job_detached
    )
    SELECT job_id, status, created_at, finished_at, task_count,
      '[]'::jsonb AS results, '[]'::jsonb AS tasks
    FROM agent_jobs WHERE job_id IN (SELECT job_id FROM descendants)
    ORDER BY created_at, job_id LIMIT 1000`, [jobId]);
    return rows.map(row => this.map(row));
  }

  async job(jobId: string): Promise<AgentJob | undefined> {
    const row = await this.connection.first(`SELECT ${ JOB_SELECT_COLUMNS } FROM agent_jobs WHERE job_id = $1 LIMIT 1`, [jobId]);
    return row ? this.map(row) : undefined;
  }

  /**
   * Every running/parked job with full task payloads. The working set is a handful of rows (partial
   * index idx_agent_jobs_projection_active), unlike an all-history read which hydrates every job ever run.
   * This is the refreshLive() poll, re-run after every job write anywhere: rows whose physical
   * version (xmin:ctid) matches the last read come back without their large JSON columns, which are
   * filled from AgentJobLiveRowCache, so a poll transfers only the jobs that actually changed.
   */
  async liveJobs(): Promise<AgentJob[]> {
    const known = this.liveRows.known();
    let merged = this.liveRows.merge(await this.liveJobRows(known.jobIds, known.versions));
    if (merged.missing.length > 0) merged = this.liveRows.merge(await this.liveJobRows([], []));
    return merged.rows.map(row => this.map(row));
  }

  private liveJobRows(knownJobIds: string[], knownVersions: string[]): Promise<Record<string, any>[]> {
    return this.connection.select(`SELECT job_id, status, created_at, finished_at, task_count, error,
        parent_channel, parent_thread_id, parent_agent_id, visibility, parent_job_id, parent_task_index,
        parent_job_detached, project_task_ids, completion_delivered_at, waiting_on_children, restart_resume_count, dismissed_at,
        stopped_by, stop_reason, version.row_version, known.known_version IS NOT NULL AS row_unchanged,
        CASE WHEN known.known_version IS NULL THEN tasks END AS tasks,
        CASE WHEN known.known_version IS NULL THEN results END AS results,
        CASE WHEN known.known_version IS NULL THEN orphaned_child_notices END AS orphaned_child_notices
      FROM agent_jobs
      CROSS JOIN LATERAL (SELECT agent_jobs.xmin::text || ':' || agent_jobs.ctid::text AS row_version) version
      LEFT JOIN unnest($1::text[], $2::text[]) AS known(known_job_id, known_version)
        ON known.known_job_id = agent_jobs.job_id AND known.known_version = version.row_version
      WHERE status IN ('running', 'parked') ORDER BY created_at ASC LIMIT 1000`, [knownJobIds as unknown as string, knownVersions as unknown as string]);
  }

  /** Compact active rows with only the execution/cleanup metadata its operational readers use. */
  async activeJobs(): Promise<AgentJob[]> {
    const rows = await this.connection.select(`SELECT j.job_id, j.status, j.created_at, j.finished_at, j.task_count,
      j.parent_channel, j.parent_thread_id, j.parent_agent_id, j.visibility, j.parent_job_id, j.parent_task_index,
      j.parent_job_detached, j.project_task_ids, j.dismissed_at, '[]'::jsonb AS orphaned_child_notices,
      COALESCE((SELECT jsonb_agg(CASE WHEN result.value IS NULL THEN NULL
        ELSE jsonb_build_object('cleanupReceipt', result.value->'cleanupReceipt') END ORDER BY result.ordinality)
        FROM jsonb_array_elements(j.results) WITH ORDINALITY AS result(value, ordinality)), '[]'::jsonb) AS results,
      COALESCE((SELECT jsonb_agg(jsonb_build_object('agentId', task.value->>'agentId', 'label', task.value->>'label',
        'threadId', task.value->>'threadId', 'status', task.value->>'status', 'taskId', task.value->'taskId',
        'workspacePath', task.value->'workspacePath', 'visibility', task.value->'visibility',
        'completion', CASE WHEN task.value ? 'completion' THEN jsonb_build_object(
          'cleanupReceipt', task.value->'completion'->'cleanupReceipt') ELSE NULL END)
        ORDER BY task.ordinality) FROM jsonb_array_elements(j.tasks) WITH ORDINALITY AS task(value, ordinality)), '[]'::jsonb) AS tasks
      FROM agent_jobs j WHERE j.status IN ('running', 'parked')
      ORDER BY j.created_at DESC LIMIT 1000`);
    return rows.map(row => this.map(row));
  }

  /**
   * Per-turn roster ownership only needs live task identity and status. Unlike the
   * user-facing list, dismissed jobs remain visible while their tasks are live.
   */
  async jobsForRoster(): Promise<AgentJob[]> {
    const rows = await this.connection.select(`SELECT j.job_id, j.status, j.created_at, j.finished_at,
      j.task_count, j.parent_thread_id, j.parent_agent_id, j.dismissed_at, j.parent_channel, j.visibility,
      j.parent_job_id, j.parent_task_index, j.parent_job_detached, j.project_task_ids, '[]'::jsonb AS results,
      COALESCE((SELECT jsonb_agg(jsonb_build_object(
        'agentId', task.agent_id, 'label', task.label, 'threadId', task.thread_id, 'status', task.task_status,
        'finishedAt', task.finished_at_ms,
        'completion', CASE WHEN task.completion_status IS NULL THEN NULL ELSE jsonb_build_object('status', task.completion_status) END
      ) ORDER BY task.task_index) FROM agent_job_tasks task WHERE task.job_id = j.job_id), '[]'::jsonb) AS tasks
      FROM agent_jobs j WHERE j.status IN ('running', 'parked')
      ORDER BY j.created_at DESC LIMIT 1000`);
    return rows.map(row => this.map(row));
  }

  /** Equivalent to the raw task count used by budget/status, without hydrating job/task JSON. */
  async countRunningNonTabTasks(): Promise<number> {
    const row = await this.connection.first(`SELECT count(*)::int AS count
      FROM agent_job_tasks task
      JOIN agent_jobs job ON job.job_id = task.job_id
      WHERE task.task_status = 'running'
        AND COALESCE(job.visibility, 'hidden') <> 'tab'`);
    return Number(row?.count) || 0;
  }

  /**
   * Live Agents projection input: every running/parked job, jobs that ended within `recentMs`, and the
   * ancestor chain of each (so root threads still resolve). Replaces a full-table read of every job
   * ever run, which parsed tens of MB on each state change. `liveChildren` also seeds every direct child
   * of a running/parked job regardless of age: stranded-manager supervision needs a parked manager's
   * long-finished children (idx_agent_jobs_parent_task keeps that a bounded index read).
   */
  async jobsForProjection(recentMs: number, options: { liveChildren?: boolean } = {}): Promise<AgentJob[]> {
    const rows = await this.connection.select(`WITH RECURSIVE seeds AS (
      SELECT job_id FROM agent_jobs WHERE status IN ('running', 'parked')
      UNION
      SELECT job_id FROM agent_jobs
      WHERE finished_at > now() - ($1::bigint * interval '1 millisecond')
        OR (finished_at IS NULL AND created_at > now() - ($1::bigint * interval '1 millisecond'))
      UNION
      SELECT child.job_id FROM agent_jobs parent JOIN agent_jobs child ON child.parent_job_id = parent.job_id
      WHERE $2::boolean AND parent.status IN ('running', 'parked')
    ), related_walk(job_id) AS (
      SELECT job_id FROM seeds
      UNION
      SELECT child_job.parent_job_id FROM related_walk child
      JOIN agent_jobs child_job ON child_job.job_id = child.job_id
      WHERE child_job.parent_job_id IS NOT NULL
    ), related_ids AS MATERIALIZED (
      SELECT DISTINCT job_id FROM related_walk
    ), selected_jobs AS MATERIALIZED (
      SELECT selected.job_id, selected.status, selected.created_at, selected.finished_at,
        selected.task_count, selected.error, selected.parent_channel, selected.parent_thread_id,
        selected.parent_agent_id, selected.parent_job_id, selected.parent_task_index, selected.parent_job_detached,
        selected.visibility,
        selected.project_task_ids, selected.completion_delivered_at, selected.waiting_on_children,
        selected.restart_resume_count, selected.dismissed_at, selected.stopped_by, selected.stop_reason,
        selected.orphaned_child_notices, selected.tasks
      FROM related_ids related
      JOIN LATERAL (
        SELECT job.job_id, job.status, job.created_at, job.finished_at, job.task_count, job.error,
          job.parent_channel, job.parent_thread_id, job.parent_agent_id, job.parent_job_id, job.parent_task_index,
          job.parent_job_detached, job.visibility, job.project_task_ids, job.completion_delivered_at, job.waiting_on_children,
          job.restart_resume_count, job.dismissed_at, job.stopped_by, job.stop_reason,
          job.orphaned_child_notices, job.tasks
        FROM agent_jobs job
        WHERE job.job_id = related.job_id
        OFFSET 0
      ) selected ON TRUE
      ORDER BY selected.created_at, selected.job_id
      LIMIT 2000
    ), task_payloads AS MATERIALIZED (
      SELECT selected.job_id, payload.ordinality - 1 AS task_index, payload.value AS task_json
      FROM selected_jobs selected
      CROSS JOIN LATERAL jsonb_array_elements(COALESCE(selected.tasks, '[]'::jsonb))
        WITH ORDINALITY AS payload(value, ordinality)
    ), projected_tasks AS MATERIALIZED (
      SELECT t.job_id, jsonb_agg(jsonb_build_object(
        'agentId', t.agent_id, 'label', t.label, 'status', t.task_status,
        'taskId', payload.task_json -> 'taskId',
        'followUpOf', payload.task_json -> 'followUpOf',
        'workflowStep', payload.task_json -> 'workflowStep',
        'decisionIds', payload.task_json -> 'decisionIds',
        'responseModels', payload.task_json -> 'responseModels',
        'model', payload.task_json -> 'model', 'provider', payload.task_json -> 'provider',
        'effort', payload.task_json -> 'effort',
        'modelDecision', payload.task_json -> 'modelDecision',
        'modelOverride', payload.task_json -> 'modelOverride',
        'workerModelRoute', payload.task_json -> 'workerModelRoute',
        'threadId', t.thread_id, 'startedAt', t.started_at_ms, 'finishedAt', t.finished_at_ms,
        'returnedAt', t.returned_at_ms, 'wakeAt', t.wake_at_ms, 'dismissed', t.dismissed,
        'visibility', t.visibility, 'summary', t.summary, 'waitReason', t.wait_reason,
        'stoppedBy', t.stopped_by, 'stopReason', t.stop_reason,
        'completion', CASE WHEN t.completion_status IS NULL THEN NULL
          ELSE jsonb_build_object('status', t.completion_status) END
      ) ORDER BY t.task_index) AS tasks
      FROM agent_job_tasks t
      JOIN selected_jobs selected ON selected.job_id = t.job_id
      LEFT JOIN task_payloads payload ON payload.job_id = t.job_id AND payload.task_index = t.task_index
      GROUP BY t.job_id
    )
    SELECT j.job_id, j.status, j.created_at, j.finished_at, j.task_count, j.error,
      j.parent_channel, j.parent_thread_id, j.parent_agent_id, j.parent_job_id, j.parent_task_index,
      j.parent_job_detached, j.visibility, j.project_task_ids,
      j.completion_delivered_at, j.waiting_on_children, j.restart_resume_count, j.dismissed_at,
      j.stopped_by, j.stop_reason, j.orphaned_child_notices, '[]'::jsonb AS results,
      COALESCE(projected_tasks.tasks, '[]'::jsonb) AS tasks
    FROM selected_jobs j LEFT JOIN projected_tasks ON projected_tasks.job_id = j.job_id
    ORDER BY j.created_at, j.job_id LIMIT 2000`, [Math.max(0, Math.trunc(recentMs)), options.liveChildren === true]);
    return rows.map(row => this.map(row));
  }

  async jobsForList(limit: number, includeFinished: boolean, includeReports = false): Promise<AgentJob[]> {
    // An empty saved task slot passes through the trim (removing a key from a JSON null is an error).
    // The compact projection below then yields a field-less entry at the same index.
    const rows = await this.connection.select(`WITH selected AS (
      (SELECT job_id, status, created_at, finished_at, task_count, error, parent_channel, parent_thread_id,
        parent_agent_id, parent_job_id, parent_task_index, parent_job_detached, visibility, project_task_ids, completion_delivered_at,
        dismissed_at, waiting_on_children, orphaned_child_notices, stopped_by, stop_reason,
        (SELECT COALESCE(jsonb_agg(CASE WHEN jsonb_typeof(task.value) <> 'object' THEN task.value
          WHEN $3::boolean THEN task.value ELSE (task.value - 'result' - 'completion') ||
            CASE WHEN task.value ? 'completion' THEN jsonb_build_object('completion', jsonb_build_object('status', task.value->'completion'->>'status')) ELSE '{}'::jsonb END
          END ORDER BY task.ordinality), '[]'::jsonb)
          FROM jsonb_array_elements(tasks) WITH ORDINALITY task(value, ordinality)) AS tasks
       FROM agent_jobs WHERE status IN ('running', 'parked') AND dismissed_at IS NULL
       ORDER BY created_at DESC LIMIT 1000)
      UNION ALL
      (SELECT job_id, status, created_at, finished_at, task_count, error, parent_channel, parent_thread_id,
        parent_agent_id, parent_job_id, parent_task_index, parent_job_detached, visibility, project_task_ids, completion_delivered_at,
        dismissed_at, waiting_on_children, orphaned_child_notices, stopped_by, stop_reason,
        (SELECT COALESCE(jsonb_agg(CASE WHEN jsonb_typeof(task.value) <> 'object' THEN task.value
          WHEN $3::boolean THEN task.value ELSE (task.value - 'result' - 'completion') ||
            CASE WHEN task.value ? 'completion' THEN jsonb_build_object('completion', jsonb_build_object('status', task.value->'completion'->>'status')) ELSE '{}'::jsonb END
          END ORDER BY task.ordinality), '[]'::jsonb)
          FROM jsonb_array_elements(tasks) WITH ORDINALITY task(value, ordinality)) AS tasks
       FROM agent_jobs WHERE status NOT IN ('running', 'parked') AND dismissed_at IS NULL AND $2::boolean ORDER BY created_at DESC LIMIT $1)
    ) SELECT job_id, status, created_at, finished_at, task_count, error, parent_channel, parent_thread_id,
      parent_agent_id, parent_job_id, parent_task_index, parent_job_detached, visibility, project_task_ids, completion_delivered_at, dismissed_at, waiting_on_children,
      orphaned_child_notices, stopped_by, stop_reason, '[]'::jsonb AS results,
      COALESCE((SELECT jsonb_agg(jsonb_build_object('agentId', task.value->>'agentId', 'label', task.value->>'label',
      'threadId', task.value->>'threadId',
      'taskId', task.value->>'taskId', 'status', task.value->>'status', 'visibility', task.value->>'visibility',
      'modelDecision', task.value->'modelDecision', 'modelOverride', task.value->'modelOverride',
      'startedAt', task.value->'startedAt', 'finishedAt', task.value->'finishedAt', 'returnedAt', task.value->'returnedAt',
      'waitReason', task.value->>'waitReason', 'wakeAt', task.value->'wakeAt',
      'completion', CASE WHEN task.value ? 'completion' THEN CASE WHEN $3::boolean THEN task.value->'completion'
        ELSE jsonb_build_object('status', task.value->'completion'->>'status') END ELSE NULL END,
      'contract', CASE WHEN task.value ? 'contract' THEN jsonb_build_object('name', task.value->'contract'->>'name') ELSE NULL END,
      'completionDeliveredAt', task.value->'completionDeliveredAt', 'promotedToTab', task.value->'promotedToTab',
      'requestedVisibility', task.value->'requestedVisibility', 'downgradeReason', task.value->'downgradeReason',
      'followUpOf', task.value->'followUpOf', 'decisionIds', task.value->'decisionIds', 'summary', task.value->'summary')
      || CASE WHEN $3::boolean AND task.value ? 'result' THEN jsonb_build_object('result', task.value->'result') ELSE '{}'::jsonb END
      ORDER BY task.ordinality) FROM jsonb_array_elements(selected.tasks) WITH ORDINALITY AS task(value, ordinality)), '[]'::jsonb) AS tasks
      FROM selected ORDER BY created_at DESC`, [limit, includeFinished, includeReports]);
    return rows.map(row => this.map(row));
  }

  /**
   * `status` is the job-level rollup the caller computed from every task's
   * own status (running if any sibling is still running/queued, else
   * parked) — a second task in the same job can park after the first
   * without the job row already being 'parked' blocking the write.
   */
  async park(jobId: string, tasks: AgentJobTask[], waitingOnChildren: number, status: 'running' | 'parked'): Promise<void> {
    await this.connection.run(`UPDATE agent_jobs SET status = $4, tasks = $2::jsonb, waiting_on_children = $3 WHERE job_id = $1 AND status IN ('running', 'parked')`, [jobId, JSON.stringify(tasks), waitingOnChildren, status]);
  }

  async resume(jobId: string, tasks: AgentJobTask[]): Promise<void> {
    await this.connection.run(`UPDATE agent_jobs SET status = 'running', tasks = $2::jsonb, waiting_on_children = 0 WHERE job_id = $1 AND status IN ('running', 'parked')`, [jobId, JSON.stringify(tasks)]);
  }

  async openChildrenForThread(threadId: string): Promise<number> {
    const row = await this.connection.first(`SELECT count(*)::int AS count
      FROM agent_jobs child
      CROSS JOIN LATERAL jsonb_array_elements(child.tasks) AS task
      WHERE child.parent_thread_id = $1
        AND child.status IN ('running', 'parked')
        AND task->>'status' IN ('queued', 'running', 'parked')`, [threadId]);
    return Number(row?.count) || 0;
  }

  async saveStoppedResults(jobId: string, results: AgentJobResult[], tasks: AgentJobTask[]): Promise<void> {
    await this.connection.run(`UPDATE agent_jobs SET ${ this.keepIfUnchanged('results', '$2') }, ${ this.keepIfUnchanged('tasks', '$3') } WHERE job_id = $1`, [jobId, JSON.stringify(results), JSON.stringify(tasks)]);
  }

  async complete(job: AgentJob): Promise<void> {
    await this.connection.run(`UPDATE agent_jobs SET status = $2, finished_at = now(), waiting_on_children = 0, error = $3, ${ this.keepIfUnchanged('results', '$4') }, ${ this.keepIfUnchanged('tasks', '$5') } WHERE job_id = $1 AND status <> 'stopped'`, [job.jobId, job.status, job.error ?? null, JSON.stringify(job.results), JSON.stringify(job.tasks)]);
  }

  async markCompletionDelivered(jobId: string): Promise<void> {
    await this.connection.run(`UPDATE agent_jobs SET completion_delivered_at = now() WHERE job_id = $1 AND completion_delivered_at IS NULL`, [jobId]);
  }

  /**
   * Bounded by idx_agent_jobs_undelivered_completion (partial, sort-key ordered); LIMIT keeps one
   * recovery tick from dragging an unbounded backlog of undelivered historical rows.
   */
  async pendingCompletions(limit = 500): Promise<AgentJob[]> {
    const rows = await this.connection.select(`SELECT ${ JOB_SELECT_COLUMNS }
      FROM agent_jobs
      WHERE completion_delivered_at IS NULL
        AND (status <> 'stopped' OR tasks @? '$[*] ? (@.returnedAt != null && !exists(@.completionDeliveredAt))')
        AND tasks @? '$[*] ? ((@.completion != null || @.returnedAt != null) && !exists(@.completionDeliveredAt))'
        AND parent_channel IS NOT NULL
        AND parent_thread_id IS NOT NULL
      ORDER BY COALESCE(finished_at, created_at) ASC
      LIMIT $1`, [Math.min(1000, Math.max(1, Math.trunc(limit) || 500))]);
    return rows.map(row => this.map(row));
  }

  async findByTaskThread(threadId: string): Promise<AgentJob | undefined> {
    const row = await this.connection.first(`SELECT j.job_id, j.status, j.created_at, j.finished_at, j.task_count,
        j.results, j.tasks, j.error, j.parent_channel, j.parent_thread_id, j.parent_agent_id, j.visibility,
        j.parent_job_id, j.parent_task_index, j.parent_job_detached, j.project_task_ids, j.completion_delivered_at,
        j.waiting_on_children, j.restart_resume_count, j.dismissed_at, j.stopped_by, j.stop_reason,
        j.orphaned_child_notices
      FROM agent_job_tasks t JOIN agent_jobs j ON j.job_id = t.job_id
      WHERE t.thread_id = $1 ORDER BY j.created_at DESC LIMIT 1`, [threadId]);
    return row ? this.map(row) : undefined;
  }

  async fail(jobId: string, error: string, tasks: AgentJobTask[]): Promise<void> {
    await this.connection.run(`UPDATE agent_jobs SET status = 'failed', finished_at = now(), waiting_on_children = 0, error = $2, tasks = $3::jsonb WHERE job_id = $1 AND status IN ('running', 'parked')`, [jobId, error, JSON.stringify(tasks)]);
  }

  async hasQueuedOrRunningChildren(job: AgentJob): Promise<boolean> {
    const threadIds = job.tasks.map(task => task.threadId).filter((threadId): threadId is string => Boolean(threadId));
    if (threadIds.length === 0) return false;
    const row = await this.connection.first(`SELECT EXISTS (
      SELECT 1 FROM agent_jobs child
      WHERE child.parent_thread_id IN (SELECT jsonb_array_elements_text($1::jsonb))
        AND NOT child.parent_job_detached
        AND (child.status = 'running' OR child.tasks @? '$[*] ? (@.status == "queued" || @.status == "running")')
    ) AS present`, [JSON.stringify(threadIds)]);
    return row?.present === true || row?.present === 't';
  }

  async appendOrphanNotice(jobId: string, notice: OrphanedChildNotice): Promise<boolean> {
    const inserted = await this.connection.first(`UPDATE agent_jobs SET orphaned_child_notices = orphaned_child_notices || $2::jsonb
      WHERE job_id = $1 AND NOT orphaned_child_notices @> $3::jsonb
      RETURNING job_id`, [jobId, JSON.stringify([notice]), JSON.stringify([{ childJobId: notice.childJobId, taskIndex: notice.taskIndex }])]);
    return Boolean(inserted);
  }

  async deleteJob(jobId: string): Promise<void> { await this.query().where('job_id', jobId).delete(); }

  /**
   * Whole-row writes resend tasks/results even when only a status or one sibling changed. Keeping
   * the stored value when the payload is equal avoids rewriting (and WAL-logging) a large TOASTed
   * column, and lets the task-sync trigger's WHEN clause skip the agent_job_tasks resync.
   */
  private keepIfUnchanged(column: 'tasks' | 'results', parameter: string): string {
    return `${ column } = CASE WHEN ${ column } = ${ parameter }::jsonb THEN ${ column } ELSE ${ parameter }::jsonb END`;
  }
}
