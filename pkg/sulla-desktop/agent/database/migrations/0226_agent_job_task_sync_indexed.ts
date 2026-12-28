// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

/**
 * Keeps every agent_jobs lifecycle write O(this job's family), not O(job history).
 *
 * The 0224 sync trigger re-resolved parent links with
 * `job_id = X OR parent_job_id = X OR parent_thread_id IN (...)`. The OR made
 * Postgres seq-scan agent_jobs, and the follow-up `UPDATE ... FROM resolved`
 * hash-joined a second full scan, on every write that named `tasks` (status,
 * park, resume, check-in). With thousands of finished jobs that is most of a
 * replaceState's time, and it ran even when the payload was unchanged.
 *
 * Behaviour is identical; only the access path changes:
 * - INSERT and UPDATE use separate triggers so UPDATE can carry a WHEN clause:
 *   a write whose tasks / parent_thread_id / parent_job_detached are unchanged
 *   cannot change agent_job_tasks or any parent link, so it skips the sync.
 * - The family is three indexed lookups joined by UNION instead of one OR.
 * - Unchanged task rows are not rewritten by the upsert.
 * Function and trigger swaps only (no table rewrite, no index build).
 */
const SYNC_FUNCTION = `
  CREATE OR REPLACE FUNCTION sync_agent_job_task_rows() RETURNS trigger AS $$
  BEGIN
    INSERT INTO agent_job_tasks
      (job_id, task_index, task_status, thread_id, agent_id, label, visibility,
       started_at_ms, finished_at_ms, returned_at_ms, wake_at_ms, dismissed,
       summary, wait_reason, stopped_by, stop_reason, completion_status)
    SELECT NEW.job_id, (entry.ordinality - 1)::integer,
      COALESCE(entry.task->>'status', 'queued'), entry.task->>'threadId',
      entry.task->>'agentId', entry.task->>'label', entry.task->>'visibility',
      NULLIF(entry.task->>'startedAt', '')::bigint,
      NULLIF(entry.task->>'finishedAt', '')::bigint,
      NULLIF(entry.task->>'returnedAt', '')::bigint,
      NULLIF(entry.task->>'wakeAt', '')::bigint,
      COALESCE((entry.task->>'dismissed')::boolean, FALSE), entry.task->>'summary',
      entry.task->>'waitReason', entry.task->'stoppedBy', entry.task->>'stopReason', entry.task->'completion'->>'status'
    FROM jsonb_array_elements(COALESCE(NEW.tasks, '[]'::jsonb)) WITH ORDINALITY AS entry(task, ordinality)
    ON CONFLICT (job_id, task_index) DO UPDATE SET
      task_status = EXCLUDED.task_status, thread_id = EXCLUDED.thread_id, agent_id = EXCLUDED.agent_id,
      label = EXCLUDED.label, visibility = EXCLUDED.visibility, started_at_ms = EXCLUDED.started_at_ms,
      finished_at_ms = EXCLUDED.finished_at_ms, returned_at_ms = EXCLUDED.returned_at_ms,
      wake_at_ms = EXCLUDED.wake_at_ms, dismissed = EXCLUDED.dismissed, summary = EXCLUDED.summary,
      wait_reason = EXCLUDED.wait_reason, stopped_by = EXCLUDED.stopped_by, stop_reason = EXCLUDED.stop_reason,
      completion_status = EXCLUDED.completion_status
    WHERE (agent_job_tasks.task_status, agent_job_tasks.thread_id, agent_job_tasks.agent_id, agent_job_tasks.label,
        agent_job_tasks.visibility, agent_job_tasks.started_at_ms, agent_job_tasks.finished_at_ms,
        agent_job_tasks.returned_at_ms, agent_job_tasks.wake_at_ms, agent_job_tasks.dismissed, agent_job_tasks.summary,
        agent_job_tasks.wait_reason, agent_job_tasks.stopped_by, agent_job_tasks.stop_reason, agent_job_tasks.completion_status)
      IS DISTINCT FROM (EXCLUDED.task_status, EXCLUDED.thread_id, EXCLUDED.agent_id, EXCLUDED.label,
        EXCLUDED.visibility, EXCLUDED.started_at_ms, EXCLUDED.finished_at_ms,
        EXCLUDED.returned_at_ms, EXCLUDED.wake_at_ms, EXCLUDED.dismissed, EXCLUDED.summary,
        EXCLUDED.wait_reason, EXCLUDED.stopped_by, EXCLUDED.stop_reason, EXCLUDED.completion_status);
    DELETE FROM agent_job_tasks
      WHERE job_id = NEW.job_id AND task_index >= jsonb_array_length(COALESCE(NEW.tasks, '[]'::jsonb));

    -- Recompute current and dependent jobs from the typed owner table. Detached
    -- children spawned from a reused completed delegated chat stay unlinked so
    -- they belong to that chat rather than the finished historical job.
    WITH relevant AS MATERIALIZED (
      SELECT job_id, parent_thread_id, parent_job_detached FROM agent_jobs WHERE job_id = NEW.job_id
      UNION
      SELECT job_id, parent_thread_id, parent_job_detached FROM agent_jobs WHERE parent_job_id = NEW.job_id
      UNION
      SELECT child.job_id, child.parent_thread_id, child.parent_job_detached
      FROM agent_job_tasks own JOIN agent_jobs child ON child.parent_thread_id = own.thread_id
      WHERE own.job_id = NEW.job_id AND own.thread_id IS NOT NULL
    ), resolved AS MATERIALIZED (
      SELECT candidate.job_id, owner.job_id AS parent_job_id, owner.task_index AS parent_task_index
      FROM relevant candidate
      LEFT JOIN LATERAL (
        SELECT task.job_id, task.task_index FROM agent_job_tasks task
        JOIN agent_jobs owner_job ON owner_job.job_id = task.job_id
        WHERE NOT candidate.parent_job_detached
          AND candidate.parent_thread_id IS NOT NULL
          AND task.thread_id = candidate.parent_thread_id
        ORDER BY owner_job.created_at ASC, task.task_index ASC LIMIT 1
      ) owner ON TRUE
    )
    UPDATE agent_jobs child SET parent_job_id = resolved.parent_job_id, parent_task_index = resolved.parent_task_index
      FROM resolved WHERE child.job_id = resolved.job_id
        AND (child.parent_job_id IS DISTINCT FROM resolved.parent_job_id
          OR child.parent_task_index IS DISTINCT FROM resolved.parent_task_index);
    RETURN NEW;
  END;
  $$ LANGUAGE plpgsql;
`;

export const up = `
  ${ SYNC_FUNCTION }

  DROP TRIGGER IF EXISTS trg_sync_agent_job_task_rows ON agent_jobs;
  DROP TRIGGER IF EXISTS trg_sync_agent_job_task_rows_insert ON agent_jobs;
  CREATE TRIGGER trg_sync_agent_job_task_rows_insert
    AFTER INSERT ON agent_jobs
    FOR EACH ROW EXECUTE FUNCTION sync_agent_job_task_rows();
  CREATE TRIGGER trg_sync_agent_job_task_rows
    AFTER UPDATE OF tasks, parent_thread_id, parent_job_detached ON agent_jobs
    FOR EACH ROW
    WHEN (OLD.tasks IS DISTINCT FROM NEW.tasks
      OR OLD.parent_thread_id IS DISTINCT FROM NEW.parent_thread_id
      OR OLD.parent_job_detached IS DISTINCT FROM NEW.parent_job_detached)
    EXECUTE FUNCTION sync_agent_job_task_rows();
`;

/** Restores the 0224 function body and single unconditional trigger. */
export const down = `
  CREATE OR REPLACE FUNCTION sync_agent_job_task_rows() RETURNS trigger AS $$
  BEGIN
    INSERT INTO agent_job_tasks
      (job_id, task_index, task_status, thread_id, agent_id, label, visibility,
       started_at_ms, finished_at_ms, returned_at_ms, wake_at_ms, dismissed,
       summary, wait_reason, stopped_by, stop_reason, completion_status)
    SELECT NEW.job_id, (entry.ordinality - 1)::integer,
      COALESCE(entry.task->>'status', 'queued'), entry.task->>'threadId',
      entry.task->>'agentId', entry.task->>'label', entry.task->>'visibility',
      NULLIF(entry.task->>'startedAt', '')::bigint,
      NULLIF(entry.task->>'finishedAt', '')::bigint,
      NULLIF(entry.task->>'returnedAt', '')::bigint,
      NULLIF(entry.task->>'wakeAt', '')::bigint,
      COALESCE((entry.task->>'dismissed')::boolean, FALSE), entry.task->>'summary',
      entry.task->>'waitReason', entry.task->'stoppedBy', entry.task->>'stopReason', entry.task->'completion'->>'status'
    FROM jsonb_array_elements(COALESCE(NEW.tasks, '[]'::jsonb)) WITH ORDINALITY AS entry(task, ordinality)
    ON CONFLICT (job_id, task_index) DO UPDATE SET
      task_status = EXCLUDED.task_status, thread_id = EXCLUDED.thread_id, agent_id = EXCLUDED.agent_id,
      label = EXCLUDED.label, visibility = EXCLUDED.visibility, started_at_ms = EXCLUDED.started_at_ms,
      finished_at_ms = EXCLUDED.finished_at_ms, returned_at_ms = EXCLUDED.returned_at_ms,
      wake_at_ms = EXCLUDED.wake_at_ms, dismissed = EXCLUDED.dismissed, summary = EXCLUDED.summary,
      wait_reason = EXCLUDED.wait_reason, stopped_by = EXCLUDED.stopped_by, stop_reason = EXCLUDED.stop_reason,
      completion_status = EXCLUDED.completion_status;
    DELETE FROM agent_job_tasks
      WHERE job_id = NEW.job_id AND task_index >= jsonb_array_length(COALESCE(NEW.tasks, '[]'::jsonb));

    WITH relevant AS (
      SELECT job_id, parent_thread_id, parent_job_detached FROM agent_jobs
      WHERE job_id = NEW.job_id OR parent_job_id = NEW.job_id
        OR parent_thread_id IN (SELECT thread_id FROM agent_job_tasks WHERE job_id = NEW.job_id AND thread_id IS NOT NULL)
    ), resolved AS (
      SELECT candidate.job_id, owner.job_id AS parent_job_id, owner.task_index AS parent_task_index
      FROM relevant candidate
      LEFT JOIN LATERAL (
        SELECT task.job_id, task.task_index FROM agent_job_tasks task
        JOIN agent_jobs owner_job ON owner_job.job_id = task.job_id
        WHERE NOT candidate.parent_job_detached
          AND candidate.parent_thread_id IS NOT NULL
          AND task.thread_id = candidate.parent_thread_id
        ORDER BY owner_job.created_at ASC, task.task_index ASC LIMIT 1
      ) owner ON TRUE
    )
    UPDATE agent_jobs child SET parent_job_id = resolved.parent_job_id, parent_task_index = resolved.parent_task_index
      FROM resolved WHERE child.job_id = resolved.job_id
        AND (child.parent_job_id IS DISTINCT FROM resolved.parent_job_id
          OR child.parent_task_index IS DISTINCT FROM resolved.parent_task_index);
    RETURN NEW;
  END;
  $$ LANGUAGE plpgsql;

  DROP TRIGGER IF EXISTS trg_sync_agent_job_task_rows_insert ON agent_jobs;
  DROP TRIGGER IF EXISTS trg_sync_agent_job_task_rows ON agent_jobs;
  CREATE TRIGGER trg_sync_agent_job_task_rows
    AFTER INSERT OR UPDATE OF tasks, parent_thread_id, parent_job_detached ON agent_jobs
    FOR EACH ROW EXECUTE FUNCTION sync_agent_job_task_rows();
`;
