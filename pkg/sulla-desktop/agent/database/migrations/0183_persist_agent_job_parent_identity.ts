// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

/**
 * Distinguishes authenticated parent task bindings from legacy thread inference.
 * 0155 remains an immutable historical migration; this forward migration replaces
 * only its inference trigger so ordinary task writes cannot rewrite a validated pair.
 */
export const up = `
  ALTER TABLE agent_jobs
    ADD COLUMN IF NOT EXISTS parent_identity_thread_id TEXT,
    ADD COLUMN IF NOT EXISTS parent_identity_state TEXT NOT NULL DEFAULT 'legacy_unbound';

  DO $$ BEGIN
    IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'agent_jobs_parent_identity_state_check' AND conrelid = 'agent_jobs'::regclass) THEN
      ALTER TABLE agent_jobs ADD CONSTRAINT agent_jobs_parent_identity_state_check
        CHECK (parent_identity_state IN ('validated', 'legacy_inferred', 'legacy_unbound', 'unbound', 'invalid'));
    END IF;
    IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'agent_jobs_validated_parent_identity_check' AND conrelid = 'agent_jobs'::regclass) THEN
      ALTER TABLE agent_jobs ADD CONSTRAINT agent_jobs_validated_parent_identity_check
        CHECK (parent_identity_state <> 'validated' OR
          (parent_job_id IS NOT NULL AND parent_task_index IS NOT NULL AND parent_identity_thread_id IS NOT NULL));
    END IF;
    IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'agent_jobs_bound_parent_thread_check' AND conrelid = 'agent_jobs'::regclass) THEN
      ALTER TABLE agent_jobs ADD CONSTRAINT agent_jobs_bound_parent_thread_check
        CHECK (parent_identity_state NOT IN ('validated', 'legacy_inferred') OR
          (parent_job_id IS NOT NULL AND parent_task_index IS NOT NULL AND parent_identity_thread_id IS NOT NULL
            AND parent_thread_id IS NOT NULL AND parent_thread_id = parent_identity_thread_id));
    END IF;
  END $$;

  -- 0155's earliest-owner choice is not provenance. Keep it only where the
  -- owner is unique and the saved pair matches; preserve stale/ambiguous pairs
  -- as invalid so they can never silently fall back to a different thread owner.
  WITH owners AS (
    SELECT thread_id, COUNT(*)::integer AS owner_count, MIN(job_id) AS owner_job_id, MIN(task_index) AS owner_task_index
    FROM agent_job_tasks WHERE thread_id IS NOT NULL GROUP BY thread_id
  ), classified AS (
    SELECT child.job_id, child.parent_job_id, child.parent_task_index, child.parent_thread_id,
      COALESCE(owners.owner_count, 0) AS owner_count, owners.owner_job_id, owners.owner_task_index,
      EXISTS (SELECT 1 FROM agent_job_tasks exact_owner
        WHERE exact_owner.job_id = child.parent_job_id AND exact_owner.task_index = child.parent_task_index
          AND exact_owner.thread_id = child.parent_thread_id) AS saved_pair_matches
    FROM agent_jobs child LEFT JOIN owners ON owners.thread_id = child.parent_thread_id
    WHERE child.parent_identity_state = 'legacy_unbound'
  )
  UPDATE agent_jobs child SET
    parent_identity_state = CASE
      WHEN classified.parent_job_id IS NOT NULL OR classified.parent_task_index IS NOT NULL THEN
        CASE WHEN classified.owner_count = 1 AND classified.saved_pair_matches THEN 'legacy_inferred' ELSE 'invalid' END
      WHEN classified.owner_count = 1 THEN 'legacy_inferred'
      WHEN classified.owner_count > 1 THEN 'invalid'
      ELSE 'legacy_unbound'
    END,
    parent_identity_thread_id = CASE
      WHEN classified.parent_thread_id IS NOT NULL AND (classified.owner_count > 0 OR classified.parent_job_id IS NOT NULL)
        THEN classified.parent_thread_id ELSE NULL END,
    parent_job_id = CASE WHEN classified.parent_job_id IS NOT NULL THEN classified.parent_job_id
      WHEN classified.owner_count = 1 THEN classified.owner_job_id ELSE NULL END,
    parent_task_index = CASE WHEN classified.parent_task_index IS NOT NULL THEN classified.parent_task_index
      WHEN classified.owner_count = 1 THEN classified.owner_task_index ELSE NULL END
  FROM classified WHERE child.job_id = classified.job_id;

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

    -- A changed/deleted owner task makes the saved pair stale. Keep its key and
    -- mark it invalid; do not turn it into an unbound row that can be inferred again.
    UPDATE agent_jobs child SET parent_identity_state = 'invalid'
    WHERE child.parent_job_id = NEW.job_id
      AND child.parent_identity_state IN ('validated', 'legacy_inferred')
      AND NOT EXISTS (SELECT 1 FROM agent_job_tasks owner_task
        WHERE owner_task.job_id = child.parent_job_id AND owner_task.task_index = child.parent_task_index
          AND owner_task.thread_id = child.parent_identity_thread_id);

    -- Legacy inferred edges are allowed only while the identity thread has one
    -- matching owner. A later duplicate owner invalidates the historical guess.
    UPDATE agent_jobs child SET parent_identity_state = 'invalid'
    WHERE child.parent_identity_state = 'legacy_inferred'
      AND child.parent_identity_thread_id IN (
        SELECT task.thread_id FROM agent_job_tasks task WHERE task.job_id = NEW.job_id AND task.thread_id IS NOT NULL
      )
      AND ((SELECT COUNT(*) FROM agent_job_tasks owner_task WHERE owner_task.thread_id = child.parent_identity_thread_id) <> 1
        OR NOT EXISTS (SELECT 1 FROM agent_job_tasks owner_task
          WHERE owner_task.job_id = child.parent_job_id AND owner_task.task_index = child.parent_task_index
            AND owner_task.thread_id = child.parent_identity_thread_id));

    -- Ambiguous new legacy candidates are permanently invalidated; only an
    -- empty/unbound candidate with one unique owner can become inferred.
    WITH candidates AS (
      SELECT child.job_id, child.parent_thread_id, COUNT(owner_task.task_index)::integer AS owner_count
      FROM agent_jobs child
      LEFT JOIN agent_job_tasks owner_task ON owner_task.thread_id = child.parent_thread_id
      WHERE child.parent_identity_state = 'legacy_unbound'
        AND child.parent_job_id IS NULL AND child.parent_task_index IS NULL
        AND child.parent_thread_id IS NOT NULL
        AND (child.job_id = NEW.job_id OR child.parent_thread_id IN (
          SELECT task.thread_id FROM agent_job_tasks task WHERE task.job_id = NEW.job_id AND task.thread_id IS NOT NULL
        ))
      GROUP BY child.job_id, child.parent_thread_id
    )
    UPDATE agent_jobs child SET parent_identity_state = 'invalid', parent_identity_thread_id = child.parent_thread_id
    FROM candidates WHERE child.job_id = candidates.job_id AND candidates.owner_count > 1;

    WITH candidates AS (
      SELECT child.job_id, child.parent_thread_id, owner_task.job_id AS owner_job_id, owner_task.task_index AS owner_task_index
      FROM agent_jobs child
      JOIN agent_job_tasks owner_task ON owner_task.thread_id = child.parent_thread_id
      WHERE child.parent_identity_state = 'legacy_unbound'
        AND child.parent_job_id IS NULL AND child.parent_task_index IS NULL
        AND child.parent_thread_id IS NOT NULL
        AND (child.job_id = NEW.job_id OR child.parent_thread_id IN (
          SELECT task.thread_id FROM agent_job_tasks task WHERE task.job_id = NEW.job_id AND task.thread_id IS NOT NULL
        ))
    ), unique_candidates AS (
      SELECT job_id, parent_thread_id, MIN(owner_job_id) AS owner_job_id, MIN(owner_task_index) AS owner_task_index
      FROM candidates GROUP BY job_id, parent_thread_id HAVING COUNT(*) = 1
    )
    UPDATE agent_jobs child SET parent_identity_state = 'legacy_inferred',
      parent_identity_thread_id = child.parent_thread_id,
      parent_job_id = unique_candidates.owner_job_id, parent_task_index = unique_candidates.owner_task_index
    FROM unique_candidates WHERE child.job_id = unique_candidates.job_id;
    RETURN NEW;
  END;
  $$ LANGUAGE plpgsql;

  CREATE OR REPLACE FUNCTION detach_agent_job_children() RETURNS trigger AS $$
  BEGIN
    UPDATE agent_jobs SET parent_identity_state = 'invalid'
      WHERE parent_job_id = OLD.job_id AND parent_identity_state IN ('validated', 'legacy_inferred');
    RETURN OLD;
  END;
  $$ LANGUAGE plpgsql;
`;

// Parent provenance cannot be downgraded safely. Before merge, discard/revert
// the candidate; never run a live schema downgrade to undo this migration.
export const down = '';
