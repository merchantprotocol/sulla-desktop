// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

/** Keep container-cap reads on normalized task rows instead of expanding job JSON on the hot path. */
export const up = `
  ALTER TABLE agent_job_tasks
    ADD COLUMN IF NOT EXISTS run_location TEXT NOT NULL DEFAULT 'container'
      CHECK (run_location IN ('container', 'vm'));
  CREATE INDEX IF NOT EXISTS idx_agent_job_tasks_status_run_location
    ON agent_job_tasks (task_status, run_location, job_id, task_index);

  UPDATE agent_job_tasks task
  SET run_location = CASE
    WHEN source.task_json->>'runLocation' IN ('container', 'vm') THEN source.task_json->>'runLocation'
    WHEN source.definition_run_location = 'vm' THEN 'vm'
    ELSE 'container'
  END
  FROM (
    SELECT task_row.job_id, task_row.task_index, job.tasks -> task_row.task_index AS task_json,
      definition.run_location AS definition_run_location
    FROM agent_job_tasks task_row
    JOIN agent_jobs job ON job.job_id = task_row.job_id
    LEFT JOIN agent_definitions definition ON definition.slug = job.tasks -> task_row.task_index ->> 'agentId'
  ) source
  WHERE source.job_id = task.job_id AND source.task_index = task.task_index
    AND task.run_location IS DISTINCT FROM CASE
      WHEN source.task_json->>'runLocation' IN ('container', 'vm') THEN source.task_json->>'runLocation'
      WHEN source.definition_run_location = 'vm' THEN 'vm'
      ELSE 'container'
    END;

  CREATE OR REPLACE FUNCTION sync_agent_job_task_run_locations() RETURNS trigger AS $$
  BEGIN
    UPDATE agent_job_tasks task
    SET run_location = CASE
      WHEN entry.task->>'runLocation' IN ('container', 'vm') THEN entry.task->>'runLocation'
      WHEN definition.run_location = 'vm' THEN 'vm'
      ELSE 'container'
    END
    FROM jsonb_array_elements(COALESCE(NEW.tasks, '[]'::jsonb)) WITH ORDINALITY AS entry(task, ordinality)
    LEFT JOIN agent_definitions definition ON definition.slug = entry.task->>'agentId'
    WHERE task.job_id = NEW.job_id
      AND task.task_index = (entry.ordinality - 1)::integer
      AND task.run_location IS DISTINCT FROM CASE
        WHEN entry.task->>'runLocation' IN ('container', 'vm') THEN entry.task->>'runLocation'
        WHEN definition.run_location = 'vm' THEN 'vm'
        ELSE 'container'
      END;
    RETURN NEW;
  END;
  $$ LANGUAGE plpgsql;

  DROP TRIGGER IF EXISTS trg_sync_agent_job_task_run_location ON agent_jobs;
  CREATE TRIGGER trg_sync_agent_job_task_run_location
    AFTER INSERT OR UPDATE OF tasks ON agent_jobs
    FOR EACH ROW EXECUTE FUNCTION sync_agent_job_task_run_locations();
`;

export const down = `
  DROP TRIGGER IF EXISTS trg_sync_agent_job_task_run_location ON agent_jobs;
  DROP FUNCTION IF EXISTS sync_agent_job_task_run_locations();
  DROP INDEX IF EXISTS idx_agent_job_tasks_status_run_location;
  ALTER TABLE agent_job_tasks DROP COLUMN IF EXISTS run_location;
`;
