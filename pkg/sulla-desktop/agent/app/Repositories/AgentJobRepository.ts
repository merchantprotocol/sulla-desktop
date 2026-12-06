// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import { randomUUID } from 'node:crypto';

import { Repository } from '@sulla/foundation';

import { resultTracking, type ResultActivityRecord } from '../../../shared/agentResults/AgentResultCard';
import { AgentJob as AgentJobModel } from '../Models/AgentJob';
import type { AgentJob, AgentJobResult, AgentJobTask, CreateJobOptions, OrphanedChildNotice } from '../../tools/agents/jobRegistry';

const JOB_SELECT_COLUMNS = `job_id, status, created_at, finished_at, task_count, results, tasks, error,
  parent_channel, parent_thread_id, parent_agent_id, visibility, parent_job_id, parent_task_index,
  parent_identity_thread_id, parent_identity_state,
  project_task_ids, completion_delivered_at, waiting_on_children, restart_resume_count, dismissed_at,
  stopped_by, stop_reason, orphaned_child_notices`;

export class AgentJobRepository extends Repository<AgentJobModel> {
  protected readonly model = AgentJobModel;

  map(row: Record<string, any>): AgentJob {
    return {
      jobId: row.job_id, status: row.status, createdAt: new Date(row.created_at).getTime(),
      finishedAt: row.finished_at ? new Date(row.finished_at).getTime() : null,
      taskCount: Number(row.task_count) || 0, results: Array.isArray(row.results) ? row.results : [],
      tasks: Array.isArray(row.tasks) ? row.tasks : [], error: row.error ?? undefined,
      parentChannel: row.parent_channel ?? undefined, parentThreadId: row.parent_thread_id ?? undefined,
      parentAgentId: row.parent_agent_id ?? undefined, visibility: row.visibility === 'tab' ? 'tab' : 'hidden',
      parentJobId: row.parent_job_id ?? null, parentTaskIndex: row.parent_task_index == null ? null : Number(row.parent_task_index),
      parentIdentityThreadId: row.parent_identity_thread_id ?? null,
      parentIdentityState: row.parent_identity_state ?? 'legacy_unbound',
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
    const parentIdentityState = job.parentIdentityState ?? 'unbound';
    const rows = await this.connection.select(`INSERT INTO agent_jobs
      (job_id, status, task_count, parent_channel, parent_thread_id, created_at, tasks, visibility, parent_agent_id,
        parent_job_id, parent_task_index, parent_identity_thread_id, parent_identity_state)
      SELECT $1, 'running', $2, $4, $5, to_timestamp($3 / 1000.0), $6::jsonb, $7, $8, $9, $10, $11, $12
      WHERE $12 <> 'validated' OR (
        $5 = $11 AND $9 IS NOT NULL AND $10 IS NOT NULL AND $11 IS NOT NULL AND $9 <> $1
        AND EXISTS (SELECT 1 FROM agent_job_tasks owner_task
          WHERE owner_task.job_id = $9 AND owner_task.task_index = $10 AND owner_task.thread_id = $11)
      )
      ON CONFLICT (job_id) DO NOTHING RETURNING job_id`,
    [job.jobId, job.taskCount, job.createdAt, job.parentChannel ?? null, job.parentThreadId ?? null,
      JSON.stringify(job.tasks), job.visibility ?? 'hidden', job.parentAgentId ?? null,
      job.parentJobId ?? null, job.parentTaskIndex ?? null, job.parentIdentityThreadId ?? null, parentIdentityState]);
    if (rows.length !== 1) throw new Error('Job was not created because its authenticated parent task identity is missing, stale, or mismatched.');
  }

  async replaceState(job: AgentJob): Promise<void> {
    await this.connection.run(`UPDATE agent_jobs SET status = CASE WHEN status = 'stopped' THEN status ELSE $2 END, tasks = $3::jsonb, results = $4::jsonb,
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
    const rows = await this.connection.select(`UPDATE agent_jobs SET status = $2, tasks = $3::jsonb, results = $4::jsonb,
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
    ) UPDATE agent_jobs SET tasks = $11::jsonb, results = $12::jsonb WHERE job_id = $1`,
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
        ((j.tasks -> $2::int) - 'result' - 'summary' - 'returnedAt' - 'completion' - 'completionDeliveredAt' - 'completionFirstDeliveredAt' - 'finishedAt') ||
        jsonb_build_object('status', 'running', 'generation', claimed.generation, 'reopenCount', claimed.reopen_count, 'reopenLeaseId', claimed.lease_id), false)
      FROM claimed WHERE j.job_id = $1 RETURNING claimed.generation, claimed.lease_id`, [jobId, taskIndex, expectedGeneration, leaseId]);
    return rows[0] ? { generation: Number(rows[0].generation), leaseId: String(rows[0].lease_id) } : undefined;
  }

  async recentSpawnJob(parentThreadId: string | undefined, parentAgentId: string | undefined, label: string, since: number,
    parentIdentity?: CreateJobOptions['parentIdentity']): Promise<AgentJob | undefined> {
    const rows = await this.connection.select(`SELECT job_id, status, created_at, finished_at, task_count, results, tasks, error,
      parent_channel, parent_thread_id, parent_agent_id, visibility, parent_job_id, parent_task_index,
      parent_identity_thread_id, parent_identity_state,
      project_task_ids, completion_delivered_at, waiting_on_children, restart_resume_count, dismissed_at,
      stopped_by, stop_reason, orphaned_child_notices
      FROM agent_jobs
      WHERE (($1::text IS NOT NULL AND parent_thread_id = $1 AND (
          ($5::text IS NULL AND parent_identity_state IN ('unbound', 'legacy_unbound') AND parent_job_id IS NULL AND parent_task_index IS NULL AND parent_identity_thread_id IS NULL)
          OR (parent_identity_state = 'validated' AND parent_job_id = $5 AND parent_task_index = $6 AND parent_identity_thread_id = $7)
        )) OR ($1::text IS NULL AND parent_thread_id IS NULL AND parent_agent_id = $2
          AND parent_identity_state IN ('unbound', 'legacy_unbound') AND parent_job_id IS NULL AND parent_task_index IS NULL AND parent_identity_thread_id IS NULL))
        AND created_at >= to_timestamp($3 / 1000.0)
        AND status <> 'stopped'
        AND jsonb_array_length(tasks) = 1
        AND tasks -> 0 ->> 'label' = $4
      ORDER BY created_at DESC LIMIT 1`, [parentThreadId ?? null, parentAgentId ?? null, since, label,
      parentIdentity?.jobId ?? null, parentIdentity?.taskIndex ?? null, parentIdentity?.threadId ?? null]);
    return rows[0] ? this.map(rows[0]) : undefined;
  }

  async findInlineReview(parentThreadId: string, task: AgentJobTask, parentIdentity?: CreateJobOptions['parentIdentity']): Promise<AgentJob | undefined> {
    const ref = task.followUpOf;
    const route = task.workerModelRoute;
    if (!ref || !route || !task.inlineReviewDigest) return undefined;
    const rows = await this.connection.select(`SELECT ${ JOB_SELECT_COLUMNS } FROM agent_jobs
      WHERE parent_thread_id = $1 AND dismissed_at IS NULL
        AND (($9::text IS NULL AND parent_identity_state IN ('unbound', 'legacy_unbound')
            AND parent_job_id IS NULL AND parent_task_index IS NULL AND parent_identity_thread_id IS NULL)
          OR (parent_identity_state = 'validated' AND parent_job_id = $9 AND parent_task_index = $10 AND parent_identity_thread_id = $11))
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
      parentIdentity?.jobId ?? null, parentIdentity?.taskIndex ?? null, parentIdentity?.threadId ?? null,
    ]);
    return rows[0] ? this.map(rows[0]) : undefined;
  }

  async jobsForParentThread(parentThreadId: string, parentIdentity?: CreateJobOptions['parentIdentity']): Promise<AgentJob[]> {
    const rows = await this.connection.select(`SELECT ${ JOB_SELECT_COLUMNS } FROM (
      SELECT ${ JOB_SELECT_COLUMNS } FROM agent_jobs
      WHERE parent_thread_id = $1 AND dismissed_at IS NULL
        AND (($2::text IS NULL AND parent_identity_state IN ('unbound', 'legacy_unbound')
            AND parent_job_id IS NULL AND parent_task_index IS NULL AND parent_identity_thread_id IS NULL)
          OR ($2::text IS NOT NULL AND $1 = $4 AND parent_job_id = $2 AND parent_task_index = $3
            AND parent_identity_thread_id = $4 AND parent_identity_state IN ('validated', 'legacy_inferred')
            AND EXISTS (SELECT 1 FROM agent_job_tasks owner_task
              WHERE owner_task.job_id = agent_jobs.parent_job_id AND owner_task.task_index = agent_jobs.parent_task_index
                AND owner_task.thread_id = agent_jobs.parent_identity_thread_id)
            AND (parent_identity_state = 'validated' OR (
              SELECT COUNT(*) = 1 FROM agent_job_tasks unique_owner WHERE unique_owner.thread_id = agent_jobs.parent_identity_thread_id
            )))
      ORDER BY created_at DESC LIMIT 100
    ) bounded ORDER BY created_at ASC`, [parentThreadId, parentIdentity?.jobId ?? null,
      parentIdentity?.taskIndex ?? null, parentIdentity?.threadId ?? null]);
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

  /** Direct children and descendant jobs for one conversation, following validated parent task keys. */
  async lineageForParentThread(parentThreadId: string, limit = 100, includeReports = false): Promise<AgentJob[]> {
    // Walk UP from the small live/recent set instead of DOWN through the thread's whole history.
    // Each edge must match its saved task key and thread; legacy guesses remain usable only while
    // their thread has one unique task owner. Unbound top-level rows are roots, invalid rows never
    // fall back to parent_thread_id, and cycles cannot reach an unbound root.
    // An empty saved task slot is returned in place: removing a key from a JSON null is an error
    // that would otherwise fail the whole chat's read.
    const rows = await this.connection.select(`WITH RECURSIVE requested_thread_owners AS (
      SELECT job_id, task_index FROM agent_job_tasks WHERE thread_id = $1
    ), requested_thread_owner_count AS (
      SELECT COUNT(*)::int AS count FROM requested_thread_owners
    ), up(candidate_id, created_at, current_job_id, current_parent_task_index, depth, path) AS (
      SELECT c.job_id AS candidate_id, c.created_at, c.job_id AS current_job_id, NULL::integer AS current_parent_task_index, 0 AS depth,
        ARRAY[c.job_id]::text[] AS path
      FROM agent_jobs c
      WHERE c.dismissed_at IS NULL
        AND (c.status IN ('running', 'parked') OR c.finished_at >= now() - INTERVAL '24 hours')
      UNION ALL
      SELECT up.candidate_id, up.created_at, parent.job_id, child.parent_task_index, up.depth + 1, up.path || parent.job_id
      FROM up
      JOIN agent_jobs child ON child.job_id = up.current_job_id
      JOIN agent_job_tasks owner_task ON owner_task.job_id = child.parent_job_id
        AND owner_task.task_index = child.parent_task_index
        AND owner_task.thread_id = child.parent_identity_thread_id
      JOIN agent_jobs parent ON parent.job_id = child.parent_job_id AND parent.dismissed_at IS NULL
      WHERE up.depth < 64
        AND child.parent_identity_state IN ('validated', 'legacy_inferred')
        AND (child.parent_identity_state = 'validated' OR (
          SELECT COUNT(*) = 1 FROM agent_job_tasks unique_owner
          WHERE unique_owner.thread_id = child.parent_identity_thread_id
        ))
        AND NOT parent.job_id = ANY(up.path)
    ), selected AS (
      SELECT up.candidate_id AS job_id, up.created_at, MIN(up.depth) AS lineage_depth
      FROM up JOIN agent_jobs root ON root.job_id = up.current_job_id
      CROSS JOIN requested_thread_owner_count owner_count
      WHERE ((owner_count.count = 0 AND root.parent_thread_id = $1) OR (owner_count.count = 1 AND EXISTS (
          SELECT 1 FROM up owner_ancestor
          JOIN requested_thread_owners thread_owner ON thread_owner.job_id = owner_ancestor.current_job_id
            AND thread_owner.task_index = owner_ancestor.current_parent_task_index
          WHERE owner_ancestor.candidate_id = up.candidate_id
        )))
        AND root.parent_identity_state IN ('unbound', 'legacy_unbound')
        AND root.parent_job_id IS NULL AND root.parent_task_index IS NULL
        AND root.parent_identity_thread_id IS NULL
      GROUP BY up.candidate_id, up.created_at ORDER BY up.created_at DESC LIMIT $2
    ) SELECT j.job_id,j.status,j.created_at,j.finished_at,j.task_count,
      CASE WHEN $3::boolean THEN j.results ELSE '[]'::jsonb END AS results,
      (SELECT COALESCE(jsonb_agg(CASE WHEN jsonb_typeof(task.value) <> 'object' THEN task.value
        WHEN $3::boolean THEN task.value ELSE task.value - 'result' - 'completion' END
        ORDER BY task.ordinality), '[]'::jsonb)
        FROM jsonb_array_elements(j.tasks) WITH ORDINALITY task(value, ordinality)) AS tasks,
      j.error,j.parent_channel,j.parent_thread_id,j.parent_agent_id,j.visibility,j.parent_job_id,j.parent_task_index,
      j.parent_identity_thread_id,j.parent_identity_state,j.project_task_ids,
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
    // The mutation loop re-reads each job by id. Discover descendants only from
    // validated task keys (or unique legacy inference), never a reused thread id.
    const rows = await this.connection.select(`WITH RECURSIVE descendants(job_id, path, is_cycle, depth, depth_limit_reached) AS (
      SELECT job_id, ARRAY[job_id]::text[], FALSE, 0, FALSE FROM agent_jobs WHERE job_id = $1
      UNION ALL
      SELECT child.job_id, parent.path || child.job_id, child.job_id = ANY(parent.path), parent.depth + 1, parent.depth = 64
      FROM descendants parent
        JOIN agent_job_tasks task ON task.job_id = parent.job_id AND task.thread_id IS NOT NULL
        JOIN agent_jobs child ON child.parent_job_id = parent.job_id AND child.parent_task_index = task.task_index
          AND child.parent_identity_thread_id = task.thread_id
          AND child.parent_identity_state IN ('validated', 'legacy_inferred')
          AND (child.parent_identity_state = 'validated' OR (
            SELECT COUNT(*) = 1 FROM agent_job_tasks owner_task WHERE owner_task.thread_id = child.parent_identity_thread_id
          ))
      WHERE NOT parent.is_cycle AND parent.depth <= 64
    )
    SELECT job_id, status, created_at, finished_at, task_count, parent_channel, parent_thread_id, parent_agent_id, visibility,
      parent_job_id, parent_task_index, parent_identity_thread_id, parent_identity_state,
      '[]'::jsonb AS results, '[]'::jsonb AS tasks
    FROM agent_jobs WHERE job_id IN (SELECT job_id FROM descendants WHERE NOT is_cycle AND NOT depth_limit_reached)
      AND NOT EXISTS (SELECT 1 FROM descendants WHERE is_cycle OR depth_limit_reached)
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
   */
  async liveJobs(): Promise<AgentJob[]> {
    const rows = await this.connection.select(`SELECT ${ JOB_SELECT_COLUMNS } FROM agent_jobs
      WHERE status IN ('running', 'parked') ORDER BY created_at ASC LIMIT 1000`);
    return rows.map(row => this.map(row));
  }

  /** Compact active rows with only the execution/cleanup metadata its operational readers use. */
  async activeJobs(): Promise<AgentJob[]> {
    const rows = await this.connection.select(`SELECT j.job_id, j.status, j.created_at, j.finished_at, j.task_count,
      j.parent_channel, j.parent_thread_id, j.parent_agent_id, j.visibility, j.parent_job_id, j.parent_task_index,
      j.parent_identity_thread_id, j.parent_identity_state,
      j.project_task_ids, j.dismissed_at, '[]'::jsonb AS orphaned_child_notices,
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
      j.parent_job_id, j.parent_task_index, j.parent_identity_thread_id, j.parent_identity_state,
      j.project_task_ids, '[]'::jsonb AS results,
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

  /** Same manager-task exclusion as BudgetWorkerAdmission.countBudgetWorkers, using indexed relations. */
  async countBudgetWorkers(): Promise<number> {
    const row = await this.connection.first(`SELECT count(*)::int AS count
      FROM agent_job_tasks task
      JOIN agent_jobs job ON job.job_id = task.job_id
      WHERE task.task_status = 'running'
        AND COALESCE(job.visibility, 'hidden') <> 'tab'
        AND NOT EXISTS (
          SELECT 1 FROM agent_jobs child
          WHERE child.parent_job_id = job.job_id AND child.parent_task_index = task.task_index
            AND child.parent_identity_thread_id = task.thread_id
            AND child.parent_identity_state IN ('validated', 'legacy_inferred')
            AND (child.parent_identity_state = 'validated' OR (
              SELECT COUNT(*) = 1 FROM agent_job_tasks owner_task
              WHERE owner_task.thread_id = child.parent_identity_thread_id
            ))
        )`);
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
      JOIN agent_job_tasks owner_task ON owner_task.job_id = parent.job_id
        AND owner_task.task_index = child.parent_task_index
        AND owner_task.thread_id = child.parent_identity_thread_id
      WHERE $2::boolean AND parent.status IN ('running', 'parked')
        AND child.parent_identity_state IN ('validated', 'legacy_inferred')
        AND (child.parent_identity_state = 'validated' OR (
          SELECT COUNT(*) = 1 FROM agent_job_tasks unique_owner WHERE unique_owner.thread_id = child.parent_identity_thread_id
        ))
    ), related(job_id) AS (
      SELECT job_id FROM seeds
      UNION
      SELECT child_job.parent_job_id FROM related child
      JOIN agent_jobs child_job ON child_job.job_id = child.job_id
      JOIN agent_job_tasks owner_task ON owner_task.job_id = child_job.parent_job_id
        AND owner_task.task_index = child_job.parent_task_index
        AND owner_task.thread_id = child_job.parent_identity_thread_id
      WHERE child_job.parent_job_id IS NOT NULL
        AND child_job.parent_identity_state IN ('validated', 'legacy_inferred')
        AND (child_job.parent_identity_state = 'validated' OR (
          SELECT COUNT(*) = 1 FROM agent_job_tasks unique_owner WHERE unique_owner.thread_id = child_job.parent_identity_thread_id
        ))
    )
    SELECT j.job_id, j.status, j.created_at, j.finished_at, j.task_count, j.error,
      j.parent_channel, j.parent_thread_id, j.parent_agent_id, j.parent_job_id, j.parent_task_index,
      j.parent_identity_thread_id, j.parent_identity_state,
      j.visibility, j.project_task_ids,
      j.completion_delivered_at, j.waiting_on_children, j.restart_resume_count, j.dismissed_at,
      j.stopped_by, j.stop_reason, j.orphaned_child_notices, '[]'::jsonb AS results,
      COALESCE((SELECT jsonb_agg(jsonb_build_object(
        'agentId', t.agent_id, 'label', t.label, 'status', t.task_status,
        'taskId', j.tasks -> t.task_index -> 'taskId',
        'followUpOf', j.tasks -> t.task_index -> 'followUpOf',
        'workflowStep', j.tasks -> t.task_index -> 'workflowStep',
        'decisionIds', j.tasks -> t.task_index -> 'decisionIds',
        'responseModels', j.tasks -> t.task_index -> 'responseModels',
        'model', j.tasks -> t.task_index -> 'model', 'provider', j.tasks -> t.task_index -> 'provider',
        'effort', j.tasks -> t.task_index -> 'effort',
        'modelDecision', j.tasks -> t.task_index -> 'modelDecision',
        'modelOverride', j.tasks -> t.task_index -> 'modelOverride',
        'workerModelRoute', j.tasks -> t.task_index -> 'workerModelRoute',
        'threadId', t.thread_id, 'startedAt', t.started_at_ms, 'finishedAt', t.finished_at_ms,
        'returnedAt', t.returned_at_ms, 'wakeAt', t.wake_at_ms, 'dismissed', t.dismissed,
        'visibility', t.visibility, 'summary', t.summary, 'waitReason', t.wait_reason,
        'stoppedBy', t.stopped_by, 'stopReason', t.stop_reason,
        'completion', CASE WHEN t.completion_status IS NULL THEN NULL
          ELSE jsonb_build_object('status', t.completion_status) END
      ) ORDER BY t.task_index) FROM agent_job_tasks t WHERE t.job_id = j.job_id), '[]'::jsonb) AS tasks
    FROM agent_jobs j JOIN related r ON r.job_id = j.job_id ORDER BY j.created_at, j.job_id LIMIT 2000`, [Math.max(0, Math.trunc(recentMs)), options.liveChildren === true]);
    return rows.map(row => this.map(row));
  }

  async jobsForList(limit: number, includeFinished: boolean, includeReports = false): Promise<AgentJob[]> {
    // An empty saved task slot passes through the trim (removing a key from a JSON null is an error).
    // The compact projection below then yields a field-less entry at the same index.
    const rows = await this.connection.select(`WITH selected AS (
      (SELECT job_id, status, created_at, finished_at, task_count, error, parent_channel, parent_thread_id,
        parent_agent_id, parent_job_id, parent_task_index, parent_identity_thread_id, parent_identity_state,
        visibility, project_task_ids, completion_delivered_at,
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
        parent_agent_id, parent_job_id, parent_task_index, parent_identity_thread_id, parent_identity_state,
        visibility, project_task_ids, completion_delivered_at,
        dismissed_at, waiting_on_children, orphaned_child_notices, stopped_by, stop_reason,
        (SELECT COALESCE(jsonb_agg(CASE WHEN jsonb_typeof(task.value) <> 'object' THEN task.value
          WHEN $3::boolean THEN task.value ELSE (task.value - 'result' - 'completion') ||
            CASE WHEN task.value ? 'completion' THEN jsonb_build_object('completion', jsonb_build_object('status', task.value->'completion'->>'status')) ELSE '{}'::jsonb END
          END ORDER BY task.ordinality), '[]'::jsonb)
          FROM jsonb_array_elements(tasks) WITH ORDINALITY task(value, ordinality)) AS tasks
       FROM agent_jobs WHERE status NOT IN ('running', 'parked') AND dismissed_at IS NULL AND $2::boolean ORDER BY created_at DESC LIMIT $1)
    ) SELECT job_id, status, created_at, finished_at, task_count, error, parent_channel, parent_thread_id,
      parent_agent_id, parent_job_id, parent_task_index, parent_identity_thread_id, parent_identity_state,
      visibility, project_task_ids, completion_delivered_at, dismissed_at, waiting_on_children,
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

  async openChildrenForTask(parentJobId: string, parentTaskIndex: number): Promise<number> {
    const row = await this.connection.first(`SELECT count(*)::int AS count
      FROM agent_jobs child
      CROSS JOIN LATERAL jsonb_array_elements(child.tasks) AS task
      WHERE child.parent_job_id = $1
        AND child.parent_task_index = $2
        AND child.parent_thread_id = child.parent_identity_thread_id
        AND child.parent_identity_state IN ('validated', 'legacy_inferred')
        AND EXISTS (SELECT 1 FROM agent_job_tasks owner_task
          WHERE owner_task.job_id = child.parent_job_id AND owner_task.task_index = child.parent_task_index
            AND owner_task.thread_id = child.parent_identity_thread_id)
        AND (child.parent_identity_state = 'validated' OR (
          SELECT COUNT(*) = 1 FROM agent_job_tasks owner_task
          WHERE owner_task.thread_id = child.parent_identity_thread_id
        ))
        AND child.status IN ('running', 'parked')
        AND task->>'status' IN ('queued', 'running', 'parked')`, [parentJobId, parentTaskIndex]);
    return Number(row?.count) || 0;
  }

  async saveStoppedResults(jobId: string, results: AgentJobResult[], tasks: AgentJobTask[]): Promise<void> {
    await this.connection.run(`UPDATE agent_jobs SET results = $2::jsonb, tasks = $3::jsonb WHERE job_id = $1`, [jobId, JSON.stringify(results), JSON.stringify(tasks)]);
  }

  async complete(job: AgentJob): Promise<void> {
    await this.connection.run(`UPDATE agent_jobs SET status = $2, finished_at = now(), waiting_on_children = 0, error = $3, results = $4::jsonb, tasks = $5::jsonb WHERE job_id = $1 AND status <> 'stopped'`, [job.jobId, job.status, job.error ?? null, JSON.stringify(job.results), JSON.stringify(job.tasks)]);
  }

  async markCompletionDelivered(jobId: string): Promise<void> {
    await this.connection.run(`UPDATE agent_jobs SET completion_delivered_at = now() WHERE job_id = $1 AND completion_delivered_at IS NULL`, [jobId]);
  }

  /**
   * Bounded by idx_agent_jobs_undelivered_completion (partial, sort-key ordered); LIMIT keeps one
   * recovery tick from dragging an unbounded backlog of undelivered historical rows.
   */
  async pendingCompletions(limit = 500): Promise<AgentJob[]> {
    const rows = await this.connection.select(`SELECT job_id, status, created_at, finished_at, task_count, results, tasks, error,
      parent_channel, parent_thread_id, parent_agent_id, visibility, parent_job_id, parent_task_index,
      parent_identity_thread_id, parent_identity_state,
      project_task_ids, completion_delivered_at, waiting_on_children, restart_resume_count, dismissed_at,
      stopped_by, stop_reason, orphaned_child_notices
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
        j.parent_job_id, j.parent_task_index, j.parent_identity_thread_id, j.parent_identity_state,
        j.project_task_ids, j.completion_delivered_at,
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
    const row = await this.connection.first(`SELECT EXISTS (
      SELECT 1 FROM agent_jobs child
      WHERE child.parent_job_id = $1
        AND child.parent_identity_state IN ('validated', 'legacy_inferred')
        AND EXISTS (SELECT 1 FROM agent_job_tasks owner_task
          WHERE owner_task.job_id = child.parent_job_id AND owner_task.task_index = child.parent_task_index
            AND owner_task.thread_id = child.parent_identity_thread_id)
        AND (child.parent_identity_state = 'validated' OR (
          SELECT COUNT(*) = 1 FROM agent_job_tasks unique_owner WHERE unique_owner.thread_id = child.parent_identity_thread_id
        ))
        AND (child.status = 'running' OR child.tasks @? '$[*] ? (@.status == "queued" || @.status == "running")')
    ) AS present`, [job.jobId]);
    return row?.present === true || row?.present === 't';
  }

  async appendOrphanNotice(jobId: string, notice: OrphanedChildNotice): Promise<boolean> {
    const inserted = await this.connection.first(`UPDATE agent_jobs SET orphaned_child_notices = orphaned_child_notices || $2::jsonb
      WHERE job_id = $1 AND NOT orphaned_child_notices @> $3::jsonb
      RETURNING job_id`, [jobId, JSON.stringify([notice]), JSON.stringify([{ childJobId: notice.childJobId, taskIndex: notice.taskIndex }])]);
    return Boolean(inserted);
  }

  async deleteJob(jobId: string): Promise<void> { await this.query().where('job_id', jobId).delete(); }
}
