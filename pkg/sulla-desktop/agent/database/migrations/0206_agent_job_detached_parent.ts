// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

export const up = `
  ALTER TABLE agent_jobs
    ADD COLUMN IF NOT EXISTS parent_job_detached BOOLEAN NOT NULL DEFAULT FALSE;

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

    -- Recompute current and dependent jobs from the typed owner table. Detached
    -- children spawned from a reused completed delegated chat stay unlinked so
    -- they belong to that chat rather than the finished historical job.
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

  DROP TRIGGER IF EXISTS trg_sync_agent_job_task_rows ON agent_jobs;
  CREATE TRIGGER trg_sync_agent_job_task_rows
    AFTER INSERT OR UPDATE OF tasks, parent_thread_id, parent_job_detached ON agent_jobs
    FOR EACH ROW EXECUTE FUNCTION sync_agent_job_task_rows();
`;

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
      SELECT job_id, parent_thread_id FROM agent_jobs
      WHERE job_id = NEW.job_id OR parent_job_id = NEW.job_id
        OR parent_thread_id IN (SELECT thread_id FROM agent_job_tasks WHERE job_id = NEW.job_id AND thread_id IS NOT NULL)
    ), resolved AS (
      SELECT candidate.job_id, owner.job_id AS parent_job_id, owner.task_index AS parent_task_index
      FROM relevant candidate
      LEFT JOIN LATERAL (
        SELECT task.job_id, task.task_index FROM agent_job_tasks task
        JOIN agent_jobs owner_job ON owner_job.job_id = task.job_id
        WHERE candidate.parent_thread_id IS NOT NULL AND task.thread_id = candidate.parent_thread_id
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

  DROP TRIGGER IF EXISTS trg_sync_agent_job_task_rows ON agent_jobs;
  CREATE TRIGGER trg_sync_agent_job_task_rows
    AFTER INSERT OR UPDATE OF tasks, parent_thread_id ON agent_jobs
    FOR EACH ROW EXECUTE FUNCTION sync_agent_job_task_rows();

  ALTER TABLE agent_jobs DROP COLUMN IF EXISTS parent_job_detached;
`;
