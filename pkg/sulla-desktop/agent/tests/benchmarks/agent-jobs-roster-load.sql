-- Sulla Desktop · synthetic-only agent_jobs read-load benchmark.
-- Copyright (c) 2025-2026 Merchant Protocol LLC.
-- SPDX-License-Identifier: GPL-2.0-or-later
--
-- Run only in an isolated, disposable PostgreSQL database with pg_stat_statements preloaded:
--   psql "$DATABASE_URL" -X -v ON_ERROR_STOP=1 -f pkg/sulla-desktop/agent/tests/benchmarks/agent-jobs-roster-load.sql
-- Fixture relations are TEMP/session-scoped. No application relations are read or written;
-- pg_stat_statements is enabled only in the disposable benchmark database.
-- Dataset: 100,000 old terminal jobs, 50 live jobs plus recent/family/cycle/stranded/null-time/
-- dismissal edge rows. Historical rows carry one synthetic task with a 160-char prompt and
-- 120-char result; live jobs carry one task each. It is a repeatable synthetic benchmark, not
-- production traffic. The one-minute workloads below replay the specified request counts quickly;
-- pg_stat_statements reports real execution/planning totals from PostgreSQL, not EXPLAIN estimates.

\pset pager off
\timing on
CREATE EXTENSION IF NOT EXISTS pg_stat_statements;
SET pg_stat_statements.track_planning = on;

CREATE TEMP TABLE agent_jobs (
  job_id TEXT PRIMARY KEY,
  status TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL,
  finished_at TIMESTAMPTZ,
  task_count INTEGER NOT NULL DEFAULT 1,
  error TEXT,
  parent_channel TEXT,
  parent_thread_id TEXT,
  parent_agent_id TEXT,
  parent_job_id TEXT,
  parent_task_index INTEGER,
  visibility TEXT NOT NULL DEFAULT 'hidden',
  project_task_ids JSONB NOT NULL DEFAULT '[]'::jsonb,
  completion_delivered_at TIMESTAMPTZ,
  waiting_on_children INTEGER NOT NULL DEFAULT 0,
  restart_resume_count INTEGER NOT NULL DEFAULT 0,
  dismissed_at TIMESTAMPTZ,
  stopped_by JSONB,
  stop_reason TEXT,
  orphaned_child_notices JSONB NOT NULL DEFAULT '[]'::jsonb,
  tasks JSONB NOT NULL DEFAULT '[]'::jsonb,
  results JSONB NOT NULL DEFAULT '[]'::jsonb,
  CHECK ((parent_job_id IS NULL) = (parent_task_index IS NULL))
) ON COMMIT PRESERVE ROWS;

CREATE TEMP TABLE agent_job_tasks (
  -- Deliberately omit the synthetic seed FK: row-by-row FK checks made large fixtures
  -- timeout in the isolated replay. The explicit post-seed orphan assertion below
  -- preserves the benchmark's fixture-integrity guarantee without trigger overhead.
  job_id TEXT NOT NULL,
  task_index INTEGER NOT NULL,
  task_status TEXT NOT NULL CHECK (task_status IN ('queued', 'running', 'parked', 'lost', 'completed', 'blocked', 'error', 'stopped')),
  thread_id TEXT,
  agent_id TEXT,
  label TEXT,
  visibility TEXT,
  started_at_ms BIGINT,
  finished_at_ms BIGINT,
  returned_at_ms BIGINT,
  wake_at_ms BIGINT,
  dismissed BOOLEAN NOT NULL DEFAULT FALSE,
  summary TEXT,
  wait_reason TEXT,
  stopped_by JSONB,
  stop_reason TEXT,
  completion_status TEXT,
  PRIMARY KEY (job_id, task_index)
) ON COMMIT PRESERVE ROWS;

CREATE INDEX idx_agent_jobs_projection_active_created
  ON agent_jobs (created_at DESC, job_id DESC) WHERE status IN ('running', 'parked');
CREATE INDEX idx_agent_jobs_projection_active
  ON agent_jobs (job_id) WHERE status IN ('running', 'parked');
CREATE INDEX idx_agent_jobs_projection_finished ON agent_jobs (finished_at DESC);
CREATE INDEX idx_agent_jobs_projection_created ON agent_jobs (created_at DESC);
CREATE INDEX idx_agent_jobs_status_created ON agent_jobs (status, created_at DESC);
CREATE INDEX idx_agent_jobs_parent_task ON agent_jobs (parent_job_id, parent_task_index) WHERE parent_job_id IS NOT NULL;
CREATE INDEX idx_agent_jobs_parent_thread_all ON agent_jobs (parent_thread_id, created_at DESC) WHERE parent_thread_id IS NOT NULL;
CREATE INDEX idx_agent_jobs_parent_thread_visible ON agent_jobs (parent_thread_id, created_at DESC)
  WHERE parent_thread_id IS NOT NULL AND dismissed_at IS NULL;
CREATE INDEX idx_agent_jobs_open_tabs ON agent_jobs (parent_thread_id)
  WHERE visibility = 'tab' AND status = 'running';
CREATE INDEX idx_agent_job_tasks_thread ON agent_job_tasks (thread_id) WHERE thread_id IS NOT NULL;
CREATE INDEX idx_agent_job_tasks_status ON agent_job_tasks (task_status, job_id);

INSERT INTO agent_jobs (job_id, status, created_at, finished_at, tasks)
SELECT 'history-' || lpad(g::text, 6, '0'), 'completed',
  now() - interval '180 days' + g * interval '1 second',
  now() - interval '180 days' + g * interval '1 second' + interval '2 seconds',
  jsonb_build_array(jsonb_build_object(
    'agentId', 'bench-worker', 'label', 'historical task', 'status', 'completed',
    'prompt', repeat('p', 160), 'result', jsonb_build_object('summary', repeat('r', 120)),
    'finishedAt', (extract(epoch FROM now() - interval '180 days' + g * interval '1 second') * 1000)::bigint
  ))
FROM generate_series(1, 100000) AS g;

INSERT INTO agent_jobs (job_id, status, created_at, finished_at, tasks)
SELECT 'recent-' || lpad(g::text, 3, '0'), 'completed', now() - g * interval '1 hour',
  now() - g * interval '1 hour',
  jsonb_build_array(jsonb_build_object('agentId', 'bench-worker', 'label', 'recent task', 'status', 'completed'))
FROM generate_series(1, 24) AS g;

-- 44 generated live jobs plus the edge rows below make exactly 50. active-001 is also a
-- duplicate seed (live + recent-created with NULL finished_at), matching the query's OR paths.
INSERT INTO agent_jobs (job_id, status, created_at, finished_at, parent_thread_id, tasks)
SELECT 'active-' || lpad(g::text, 3, '0'), CASE WHEN g = 1 THEN 'parked' ELSE 'running' END,
  now() - g * interval '1 minute', NULL,
  'fleet-thread-' || (g % 8),
  jsonb_build_array(jsonb_build_object('agentId', 'bench-worker', 'label', 'active task',
    'threadId', 'worker-thread-' || g, 'status', CASE WHEN g = 1 THEN 'parked' ELSE 'running' END,
    'startedAt', (extract(epoch FROM now() - g * interval '1 minute') * 1000)::bigint))
FROM generate_series(1, 44) AS g;

-- NULL-finished edge rows: one qualifies on recent creation, while one is too old and must not seed.
INSERT INTO agent_jobs (job_id, status, created_at, finished_at, tasks) VALUES
  ('recent-null-finished', 'completed', now() - interval '5 minutes', NULL,
    '[{"agentId":"bench-worker","label":"null finish recent","status":"completed"}]'::jsonb),
  ('old-null-finished', 'completed', now() - interval '3 days', NULL,
    '[{"agentId":"bench-worker","label":"null finish old","status":"completed"}]'::jsonb);

-- Recent descendant keeps its old ancestor; a second live descendant makes this a family chain.
INSERT INTO agent_jobs (job_id, status, created_at, finished_at, parent_thread_id, parent_job_id, parent_task_index, tasks) VALUES
  ('family-root-old', 'completed', now() - interval '40 days', now() - interval '39 days', NULL, NULL, NULL,
    '[{"agentId":"bench-worker","label":"old root","threadId":"family-root-thread","status":"completed"}]'::jsonb),
  ('family-recent', 'completed', now() - interval '2 days', now() - interval '1 hour', 'family-root-thread', 'family-root-old', 0,
    '[{"agentId":"bench-worker","label":"recent child","threadId":"family-child-thread","status":"completed"}]'::jsonb),
  ('family-live', 'running', now() - interval '2 minutes', NULL, 'family-child-thread', 'family-recent', 0,
    '[{"agentId":"bench-worker","label":"live grandchild","threadId":"family-live-thread","status":"running"}]'::jsonb);

-- A two-job parent cycle verifies UNION-based ancestor closure terminates and de-duplicates.
INSERT INTO agent_jobs (job_id, status, created_at, finished_at, parent_job_id, parent_task_index, tasks) VALUES
  ('cycle-a', 'completed', now() - interval '12 minutes', now() - interval '5 minutes', 'cycle-b', 0,
    '[{"agentId":"bench-worker","label":"cycle a","status":"completed"}]'::jsonb),
  ('cycle-b', 'completed', now() - interval '20 days', now() - interval '19 days', 'cycle-a', 0,
    '[{"agentId":"bench-worker","label":"cycle b","status":"completed"}]'::jsonb);

-- A long-finished direct child of a parked manager must stay visible for stranded-child supervision.
INSERT INTO agent_jobs (job_id, status, created_at, finished_at, parent_thread_id, parent_job_id, parent_task_index, tasks) VALUES
  ('stranded-old-child', 'completed', now() - interval '20 days', now() - interval '19 days',
    'worker-thread-1', 'active-001', 0,
    '[{"agentId":"bench-worker","label":"stranded historical child","status":"completed"}]'::jsonb),
  ('blocked-open-child', 'parked', now() - interval '2 minutes', NULL,
    'worker-thread-blocked', 'blocked-open-parent', 0,
    '[{"agentId":"bench-worker","label":"open blocker","status":"blocked"}]'::jsonb),
  ('blocked-returned-child', 'parked', now() - interval '2 minutes', NULL,
    'worker-thread-blocked', 'blocked-returned-parent', 0,
    jsonb_build_array(jsonb_build_object('agentId', 'bench-worker', 'label', 'returned blocker', 'status', 'blocked',
      'returnedAt', (extract(epoch FROM now()) * 1000)::bigint))),
  ('blocked-finished-child', 'parked', now() - interval '2 minutes', NULL,
    'worker-thread-blocked', 'blocked-finished-parent', 0,
    jsonb_build_array(jsonb_build_object('agentId', 'bench-worker', 'label', 'finished blocker', 'status', 'blocked',
      'finishedAt', (extract(epoch FROM now()) * 1000)::bigint))),
  ('live-open-child', 'running', now() - interval '1 minute', NULL,
    'worker-thread-1', 'active-001', 0,
    '[{"agentId":"bench-worker","label":"open child","status":"running"}]'::jsonb),
  ('dismissed-active', 'running', now() - interval '1 minute', NULL, NULL, NULL, NULL,
    '[{"agentId":"bench-worker","label":"dismissed live task","status":"running","dismissed":true}]'::jsonb);
UPDATE agent_jobs SET dismissed_at = now() - interval '30 seconds' WHERE job_id = 'dismissed-active';

INSERT INTO agent_job_tasks (job_id, task_index, task_status, thread_id, agent_id, label, started_at_ms,
  finished_at_ms, returned_at_ms, wake_at_ms, dismissed, summary, wait_reason, stopped_by, stop_reason, completion_status)
SELECT j.job_id, (task.ordinality - 1)::integer, COALESCE(task.value->>'status', 'queued'),
  task.value->>'threadId', task.value->>'agentId', task.value->>'label',
  NULLIF(task.value->>'startedAt', '')::bigint, NULLIF(task.value->>'finishedAt', '')::bigint,
  NULLIF(task.value->>'returnedAt', '')::bigint, NULLIF(task.value->>'wakeAt', '')::bigint,
  COALESCE((task.value->>'dismissed')::boolean, FALSE), task.value->>'summary', task.value->>'waitReason',
  task.value->'stoppedBy', task.value->>'stopReason', task.value#>>'{completion,status}'
FROM agent_jobs j CROSS JOIN LATERAL jsonb_array_elements(j.tasks) WITH ORDINALITY AS task(value, ordinality);

DO $seed_integrity$
BEGIN
  IF EXISTS (
    SELECT 1 FROM agent_job_tasks task
    LEFT JOIN agent_jobs job ON job.job_id = task.job_id
    WHERE job.job_id IS NULL
  ) THEN
    RAISE EXCEPTION 'Synthetic agent_job_tasks fixture contains orphan rows';
  END IF;
END
$seed_integrity$;

ANALYZE agent_jobs;
ANALYZE agent_job_tasks;

\echo 'Dataset counts (historical, live, recent/null, cycle, family, stranded):'
SELECT count(*) AS total_jobs,
  count(*) FILTER (WHERE job_id LIKE 'history-%') AS historical_jobs,
  count(*) FILTER (WHERE status IN ('running', 'parked')) AS live_jobs,
  count(*) FILTER (WHERE job_id IN ('cycle-a', 'cycle-b', 'family-root-old', 'family-recent', 'family-live', 'stranded-old-child')) AS edge_jobs
FROM agent_jobs;

\echo '1/7 AgentStateProjector.snapshot (10-minute Desktop window; production jobsForProjection(recentMs=600000, liveChildren=false)):'
EXPLAIN (ANALYZE, BUFFERS, TIMING, SUMMARY)
WITH RECURSIVE seeds AS (
  SELECT job_id FROM agent_jobs WHERE status IN ('running', 'parked')
  UNION
  SELECT job_id FROM agent_jobs
  WHERE finished_at > now() - (600000::bigint * interval '1 millisecond')
    OR (finished_at IS NULL AND created_at > now() - (600000::bigint * interval '1 millisecond'))
  UNION
  SELECT child.job_id FROM agent_jobs parent JOIN agent_jobs child ON child.parent_job_id = parent.job_id
  WHERE FALSE AND parent.status IN ('running', 'parked')
), related(job_id) AS (
  SELECT job_id FROM seeds
  UNION
  SELECT child_job.parent_job_id FROM related child
  JOIN agent_jobs child_job ON child_job.job_id = child.job_id
  WHERE child_job.parent_job_id IS NOT NULL
)
SELECT j.job_id, j.status, j.created_at, j.finished_at, j.task_count, j.error,
  j.parent_channel, j.parent_thread_id, j.parent_agent_id, j.parent_job_id, j.parent_task_index,
  j.visibility, j.project_task_ids, j.completion_delivered_at, j.waiting_on_children,
  j.restart_resume_count, j.dismissed_at, j.stopped_by, j.stop_reason, j.orphaned_child_notices,
  '[]'::jsonb AS results,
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
FROM agent_jobs j JOIN related r ON r.job_id = j.job_id
ORDER BY j.created_at, j.job_id LIMIT 2000;

\echo '2/7 AgentFleetProjectionService.list(scope=all) -> jobsForList(limit=25, includeFinished=true, includeReports=true):'
EXPLAIN (ANALYZE, BUFFERS, TIMING, SUMMARY)
WITH selected AS (
  (SELECT job_id, status, created_at, finished_at, task_count, error, parent_channel, parent_thread_id,
    parent_agent_id, parent_job_id, parent_task_index, visibility, project_task_ids, completion_delivered_at,
    dismissed_at, waiting_on_children, orphaned_child_notices, stopped_by, stop_reason,
    (SELECT COALESCE(jsonb_agg(CASE WHEN jsonb_typeof(task.value) <> 'object' THEN task.value
      WHEN TRUE THEN task.value ELSE (task.value - 'result' - 'completion') ||
        CASE WHEN task.value ? 'completion' THEN jsonb_build_object('completion', jsonb_build_object('status', task.value->'completion'->>'status')) ELSE '{}'::jsonb END
      END ORDER BY task.ordinality), '[]'::jsonb)
      FROM jsonb_array_elements(tasks) WITH ORDINALITY task(value, ordinality)) AS tasks
   FROM agent_jobs WHERE status IN ('running', 'parked') AND dismissed_at IS NULL
   ORDER BY created_at DESC LIMIT 1000)
  UNION ALL
  (SELECT job_id, status, created_at, finished_at, task_count, error, parent_channel, parent_thread_id,
    parent_agent_id, parent_job_id, parent_task_index, visibility, project_task_ids, completion_delivered_at,
    dismissed_at, waiting_on_children, orphaned_child_notices, stopped_by, stop_reason,
    (SELECT COALESCE(jsonb_agg(CASE WHEN jsonb_typeof(task.value) <> 'object' THEN task.value
      WHEN TRUE THEN task.value ELSE (task.value - 'result' - 'completion') ||
        CASE WHEN task.value ? 'completion' THEN jsonb_build_object('completion', jsonb_build_object('status', task.value->'completion'->>'status')) ELSE '{}'::jsonb END
      END ORDER BY task.ordinality), '[]'::jsonb)
      FROM jsonb_array_elements(tasks) WITH ORDINALITY task(value, ordinality)) AS tasks
   FROM agent_jobs WHERE status NOT IN ('running', 'parked') AND dismissed_at IS NULL
   ORDER BY created_at DESC LIMIT 25)
)
SELECT selected.job_id, selected.status, selected.created_at, selected.finished_at, selected.task_count,
  selected.error, selected.parent_channel, selected.parent_thread_id, selected.parent_agent_id,
  selected.parent_job_id, selected.parent_task_index, selected.visibility, selected.project_task_ids,
  selected.completion_delivered_at, selected.dismissed_at, selected.waiting_on_children,
  selected.orphaned_child_notices, selected.stopped_by, selected.stop_reason, '[]'::jsonb AS results,
  COALESCE((SELECT jsonb_agg(jsonb_build_object('agentId', task.value->>'agentId', 'label', task.value->>'label',
    'threadId', task.value->>'threadId', 'taskId', task.value->>'taskId', 'status', task.value->>'status',
    'visibility', task.value->>'visibility', 'modelDecision', task.value->'modelDecision',
    'modelOverride', task.value->'modelOverride', 'startedAt', task.value->'startedAt',
    'finishedAt', task.value->'finishedAt', 'returnedAt', task.value->'returnedAt',
    'waitReason', task.value->>'waitReason', 'wakeAt', task.value->'wakeAt',
    'completion', CASE WHEN task.value ? 'completion' THEN task.value->'completion' ELSE NULL END,
    'contract', CASE WHEN task.value ? 'contract' THEN jsonb_build_object('name', task.value->'contract'->>'name') ELSE NULL END,
    'completionDeliveredAt', task.value->'completionDeliveredAt', 'promotedToTab', task.value->'promotedToTab',
    'requestedVisibility', task.value->'requestedVisibility', 'downgradeReason', task.value->'downgradeReason',
    'followUpOf', task.value->'followUpOf', 'decisionIds', task.value->'decisionIds',
    'summary', task.value->>'summary') || CASE WHEN task.value ? 'result' THEN jsonb_build_object('result', task.value->'result') ELSE '{}'::jsonb END
    ORDER BY task.ordinality) FROM jsonb_array_elements(selected.tasks) WITH ORDINALITY AS task(value, ordinality)), '[]'::jsonb) AS tasks
FROM selected ORDER BY created_at DESC;

\echo '3/7 AgentJobRepository.jobsForRoster (compact per-turn live ownership roster):'
EXPLAIN (ANALYZE, BUFFERS, TIMING, SUMMARY)
SELECT j.job_id, j.status, j.created_at, j.finished_at, j.task_count, j.parent_thread_id,
  j.parent_agent_id, j.dismissed_at, j.parent_channel, j.visibility, j.parent_job_id,
  j.parent_task_index, j.project_task_ids, '[]'::jsonb AS results,
  COALESCE((SELECT jsonb_agg(jsonb_build_object(
    'agentId', task.agent_id, 'label', task.label, 'threadId', task.thread_id,
    'status', task.task_status, 'finishedAt', task.finished_at_ms,
    'completion', CASE WHEN task.completion_status IS NULL THEN NULL ELSE jsonb_build_object('status', task.completion_status) END
  ) ORDER BY task.task_index) FROM agent_job_tasks task WHERE task.job_id = j.job_id), '[]'::jsonb) AS tasks
FROM agent_jobs j WHERE j.status IN ('running', 'parked')
ORDER BY j.created_at DESC LIMIT 1000;

\echo '4a/7 ChatHeartbeatServiceProvider AgentJobChildrenQuery.hasRunningChildren (legacy JSONB expansion):'
EXPLAIN (ANALYZE, BUFFERS, TIMING, SUMMARY)
SELECT EXISTS (
  SELECT 1 FROM agent_jobs child
  WHERE child.parent_job_id = 'blocked-open-parent' AND child.parent_task_index = 0
    AND child.status IN ('running', 'parked')
    AND EXISTS (
      SELECT 1 FROM jsonb_array_elements(child.tasks) AS child_task(value)
      WHERE child_task.value->>'status' IN ('queued', 'running', 'parked')
        OR (child_task.value->>'status' = 'blocked'
          AND child_task.value->>'returnedAt' IS NULL AND child_task.value->>'finishedAt' IS NULL)
    )
) AS has_running_children;

\echo '4b/7 Candidate hasRunningChildren using normalized agent_job_tasks (preserves open-blocker null timestamps):'
EXPLAIN (ANALYZE, BUFFERS, TIMING, SUMMARY)
SELECT EXISTS (
  SELECT 1 FROM agent_jobs child
  WHERE child.parent_job_id = 'blocked-open-parent' AND child.parent_task_index = 0
    AND child.status IN ('running', 'parked')
    AND EXISTS (
      SELECT 1 FROM agent_job_tasks task
      WHERE task.job_id = child.job_id
        AND (task.task_status IN ('queued', 'running', 'parked')
          OR (task.task_status = 'blocked' AND task.returned_at_ms IS NULL AND task.finished_at_ms IS NULL))
    )
) AS has_running_children;

\echo '5a/7 MainStrandedOwnerDetector AgentJobRepository.openChildrenForThread (legacy JSONB expansion):'
EXPLAIN (ANALYZE, BUFFERS, TIMING, SUMMARY)
SELECT count(*)::int AS count
FROM agent_jobs child CROSS JOIN LATERAL jsonb_array_elements(child.tasks) AS task
WHERE child.parent_thread_id = 'worker-thread-1'
  AND child.status IN ('running', 'parked')
  AND task->>'status' IN ('queued', 'running', 'parked');

\echo '5b/7 Candidate openChildrenForThread using normalized agent_job_tasks:'
EXPLAIN (ANALYZE, BUFFERS, TIMING, SUMMARY)
SELECT count(*)::int AS count
FROM agent_jobs child JOIN agent_job_tasks task ON task.job_id = child.job_id
WHERE child.parent_thread_id = 'worker-thread-1'
  AND child.status IN ('running', 'parked')
  AND task.task_status IN ('queued', 'running', 'parked');

\echo 'Targeted behavioral parity probes (Desktop 10m vs Fleet 5m liveChildren and JSONB/normalized child semantics):'
CREATE TEMP TABLE agent_roster_parity_probes AS
WITH RECURSIVE desktop_seeds(job_id) AS (
  SELECT job_id FROM agent_jobs WHERE status IN ('running', 'parked')
  UNION
  SELECT job_id FROM agent_jobs WHERE finished_at > now() - interval '10 minutes'
    OR (finished_at IS NULL AND created_at > now() - interval '10 minutes')
), desktop_related(job_id) AS (
  SELECT job_id FROM desktop_seeds
  UNION
  SELECT parent.parent_job_id FROM desktop_related related
  JOIN agent_jobs parent ON parent.job_id = related.job_id
  WHERE parent.parent_job_id IS NOT NULL
), fleet_seeds(job_id) AS (
  SELECT job_id FROM desktop_seeds
  UNION
  SELECT child.job_id FROM agent_jobs parent JOIN agent_jobs child ON child.parent_job_id = parent.job_id
  WHERE parent.status IN ('running', 'parked')
), fleet_related(job_id) AS (
  SELECT job_id FROM fleet_seeds
  UNION
  SELECT parent.parent_job_id FROM fleet_related related
  JOIN agent_jobs parent ON parent.job_id = related.job_id
  WHERE parent.parent_job_id IS NOT NULL
)
SELECT 'old-null-finished-excluded' AS probe, NOT EXISTS (SELECT 1 FROM desktop_related WHERE job_id = 'old-null-finished') AS passed
UNION ALL SELECT 'recent-null-finished-included', EXISTS (SELECT 1 FROM desktop_related WHERE job_id = 'recent-null-finished')
UNION ALL SELECT 'duplicate-live-recent-seed-deduped', (SELECT count(*) = 1 FROM desktop_related WHERE job_id = 'active-001')
UNION ALL SELECT 'cycle-a-included', EXISTS (SELECT 1 FROM desktop_related WHERE job_id = 'cycle-a')
UNION ALL SELECT 'cycle-b-ancestor-included', EXISTS (SELECT 1 FROM desktop_related WHERE job_id = 'cycle-b')
UNION ALL SELECT 'family-root-included', EXISTS (SELECT 1 FROM desktop_related WHERE job_id = 'family-root-old')
UNION ALL SELECT 'stranded-child-excluded-from-desktop', NOT EXISTS (SELECT 1 FROM desktop_related WHERE job_id = 'stranded-old-child')
UNION ALL SELECT 'stranded-child-included-for-livechildren', EXISTS (SELECT 1 FROM fleet_related WHERE job_id = 'stranded-old-child')
UNION ALL SELECT 'dismissed-live-retained-in-desktop', EXISTS (SELECT 1 FROM desktop_related WHERE job_id = 'dismissed-active')
UNION ALL SELECT 'dismissed-live-retained-in-fleet', EXISTS (SELECT 1 FROM fleet_related WHERE job_id = 'dismissed-active')
UNION ALL SELECT 'dismissed-live-retained-in-compact-roster', EXISTS (SELECT 1 FROM agent_jobs WHERE job_id = 'dismissed-active' AND status IN ('running', 'parked'))
UNION ALL SELECT 'dismissed-live-excluded-from-user-list', NOT EXISTS (SELECT 1 FROM agent_jobs WHERE job_id = 'dismissed-active' AND dismissed_at IS NULL)
UNION ALL SELECT 'open-blocker-counts-jsonb', EXISTS (SELECT 1 FROM agent_jobs child
  CROSS JOIN LATERAL jsonb_array_elements(child.tasks) AS task(value)
  WHERE child.parent_job_id = 'blocked-open-parent' AND child.parent_task_index = 0
    AND child.status IN ('running', 'parked')
    AND (task.value->>'status' IN ('queued', 'running', 'parked') OR
      (task.value->>'status' = 'blocked' AND task.value->>'returnedAt' IS NULL AND task.value->>'finishedAt' IS NULL)))
UNION ALL SELECT 'open-blocker-counts-normalized', EXISTS (SELECT 1 FROM agent_jobs child
  JOIN agent_job_tasks task ON task.job_id = child.job_id
  WHERE child.parent_job_id = 'blocked-open-parent' AND child.parent_task_index = 0
    AND child.status IN ('running', 'parked')
    AND (task.task_status IN ('queued', 'running', 'parked') OR
      (task.task_status = 'blocked' AND task.returned_at_ms IS NULL AND task.finished_at_ms IS NULL)))
UNION ALL SELECT 'returned-blocker-excluded', NOT EXISTS (SELECT 1 FROM agent_jobs child
  CROSS JOIN LATERAL jsonb_array_elements(child.tasks) AS task(value)
  WHERE child.parent_job_id = 'blocked-returned-parent' AND child.parent_task_index = 0
    AND child.status IN ('running', 'parked') AND task.value->>'status' = 'blocked'
    AND task.value->>'returnedAt' IS NULL AND task.value->>'finishedAt' IS NULL)
UNION ALL SELECT 'finished-blocker-excluded', NOT EXISTS (SELECT 1 FROM agent_jobs child
  CROSS JOIN LATERAL jsonb_array_elements(child.tasks) AS task(value)
  WHERE child.parent_job_id = 'blocked-finished-parent' AND child.parent_task_index = 0
    AND child.status IN ('running', 'parked') AND task.value->>'status' = 'blocked'
    AND task.value->>'returnedAt' IS NULL AND task.value->>'finishedAt' IS NULL)
UNION ALL SELECT 'child-open-count-matches-normalized',
  (SELECT count(*) FROM agent_jobs child CROSS JOIN LATERAL jsonb_array_elements(child.tasks) AS task(value)
    WHERE child.parent_thread_id = 'worker-thread-1' AND child.status IN ('running', 'parked')
      AND task.value->>'status' IN ('queued', 'running', 'parked')) =
  (SELECT count(*) FROM agent_jobs child JOIN agent_job_tasks task ON task.job_id = child.job_id
    WHERE child.parent_thread_id = 'worker-thread-1' AND child.status IN ('running', 'parked')
      AND task.task_status IN ('queued', 'running', 'parked'));

SELECT * FROM agent_roster_parity_probes ORDER BY probe;
DO $parity$
BEGIN
  IF EXISTS (SELECT 1 FROM agent_roster_parity_probes WHERE NOT passed) THEN
    RAISE EXCEPTION 'Agent-job roster parity probe failed: %',
      (SELECT string_agg(probe, ', ' ORDER BY probe) FROM agent_roster_parity_probes WHERE NOT passed);
  END IF;
END
$parity$;

-- Repeatable workload views match the production projection/list SQL above. Selecting the views
-- keeps each one-minute-equivalent call as a top-level statement for pg_stat_statements while
-- leaving every fixture relation TEMP and session-scoped.
CREATE TEMP VIEW bench_projection_desktop_10m AS
WITH RECURSIVE seeds AS (
  SELECT job_id FROM agent_jobs WHERE status IN ('running', 'parked')
  UNION
  SELECT job_id FROM agent_jobs
  WHERE finished_at > now() - (600000::bigint * interval '1 millisecond')
    OR (finished_at IS NULL AND created_at > now() - (600000::bigint * interval '1 millisecond'))
), related(job_id) AS (
  SELECT job_id FROM seeds
  UNION
  SELECT ancestor.parent_job_id FROM related descendant
  JOIN agent_jobs ancestor ON ancestor.job_id = descendant.job_id
  WHERE ancestor.parent_job_id IS NOT NULL
)
SELECT j.job_id, j.status, j.created_at, j.finished_at, j.task_count, j.error,
  j.parent_channel, j.parent_thread_id, j.parent_agent_id, j.parent_job_id, j.parent_task_index,
  j.visibility, j.project_task_ids, j.completion_delivered_at, j.waiting_on_children,
  j.restart_resume_count, j.dismissed_at, j.stopped_by, j.stop_reason, j.orphaned_child_notices,
  '[]'::jsonb AS results,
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
FROM agent_jobs j JOIN related r ON r.job_id = j.job_id
ORDER BY j.created_at, j.job_id LIMIT 2000;

CREATE TEMP VIEW bench_projection_fleet_5m AS
WITH RECURSIVE seeds AS (
  SELECT job_id FROM agent_jobs WHERE status IN ('running', 'parked')
  UNION
  SELECT job_id FROM agent_jobs
  WHERE finished_at > now() - (300000::bigint * interval '1 millisecond')
    OR (finished_at IS NULL AND created_at > now() - (300000::bigint * interval '1 millisecond'))
  UNION
  SELECT child.job_id FROM agent_jobs parent JOIN agent_jobs child ON child.parent_job_id = parent.job_id
  WHERE TRUE AND parent.status IN ('running', 'parked')
), related(job_id) AS (
  SELECT job_id FROM seeds
  UNION
  SELECT ancestor.parent_job_id FROM related descendant
  JOIN agent_jobs ancestor ON ancestor.job_id = descendant.job_id
  WHERE ancestor.parent_job_id IS NOT NULL
)
SELECT j.job_id, j.status, j.created_at, j.finished_at, j.task_count, j.error,
  j.parent_channel, j.parent_thread_id, j.parent_agent_id, j.parent_job_id, j.parent_task_index,
  j.visibility, j.project_task_ids, j.completion_delivered_at, j.waiting_on_children,
  j.restart_resume_count, j.dismissed_at, j.stopped_by, j.stop_reason, j.orphaned_child_notices,
  '[]'::jsonb AS results,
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
FROM agent_jobs j JOIN related r ON r.job_id = j.job_id
ORDER BY j.created_at, j.job_id LIMIT 2000;

CREATE TEMP VIEW bench_compact_roster AS
SELECT j.job_id, j.status, j.created_at, j.finished_at, j.task_count, j.parent_thread_id,
  j.parent_agent_id, j.dismissed_at, j.parent_channel, j.visibility, j.parent_job_id,
  j.parent_task_index, j.project_task_ids, '[]'::jsonb AS results,
  COALESCE((SELECT jsonb_agg(jsonb_build_object(
    'agentId', task.agent_id, 'label', task.label, 'threadId', task.thread_id,
    'status', task.task_status, 'finishedAt', task.finished_at_ms,
    'completion', CASE WHEN task.completion_status IS NULL THEN NULL ELSE jsonb_build_object('status', task.completion_status) END
  ) ORDER BY task.task_index) FROM agent_job_tasks task WHERE task.job_id = j.job_id), '[]'::jsonb) AS tasks
FROM agent_jobs j WHERE j.status IN ('running', 'parked')
ORDER BY j.created_at DESC LIMIT 1000;

CREATE TEMP VIEW bench_has_running_children_json AS
SELECT EXISTS (
  SELECT 1 FROM agent_jobs child
  WHERE child.parent_job_id = 'blocked-open-parent' AND child.parent_task_index = 0
    AND child.status IN ('running', 'parked')
    AND EXISTS (
      SELECT 1 FROM jsonb_array_elements(child.tasks) AS child_task(value)
      WHERE child_task.value->>'status' IN ('queued', 'running', 'parked')
        OR (child_task.value->>'status' = 'blocked'
          AND child_task.value->>'returnedAt' IS NULL AND child_task.value->>'finishedAt' IS NULL)
    )
) AS has_running_children;

CREATE TEMP VIEW bench_has_running_children_normalized AS
SELECT EXISTS (
  SELECT 1 FROM agent_jobs child
  WHERE child.parent_job_id = 'blocked-open-parent' AND child.parent_task_index = 0
    AND child.status IN ('running', 'parked')
    AND EXISTS (
      SELECT 1 FROM agent_job_tasks task
      WHERE task.job_id = child.job_id
        AND (task.task_status IN ('queued', 'running', 'parked')
          OR (task.task_status = 'blocked' AND task.returned_at_ms IS NULL AND task.finished_at_ms IS NULL))
    )
) AS has_running_children;

CREATE TEMP VIEW bench_open_children_json AS
SELECT count(*)::int AS count
FROM agent_jobs child CROSS JOIN LATERAL jsonb_array_elements(child.tasks) AS task
WHERE child.parent_thread_id = 'worker-thread-1'
  AND child.status IN ('running', 'parked')
  AND task->>'status' IN ('queued', 'running', 'parked');

CREATE TEMP VIEW bench_open_children_normalized AS
SELECT count(*)::int AS count
FROM agent_jobs child JOIN agent_job_tasks task ON task.job_id = child.job_id
WHERE child.parent_thread_id = 'worker-thread-1'
  AND child.status IN ('running', 'parked')
  AND task.task_status IN ('queued', 'running', 'parked');

\echo 'EXPLAIN ANALYZE: Fleet scheduler jobsForProjection(recentMs=300000, liveChildren=true), 30-second interval:'
EXPLAIN (ANALYZE, BUFFERS, TIMING, SUMMARY)
SELECT * FROM bench_projection_fleet_5m ORDER BY created_at, job_id;

\echo 'One-minute-equivalent workloads. Counts are explicit request-rate assumptions; pg_stat_statements is the measured database work.'
CREATE TEMP TABLE agent_roster_benchmark_stats (
  workload TEXT PRIMARY KEY,
  modeled_requests_per_minute INTEGER NOT NULL,
  modeled_durable_writes_per_minute INTEGER NOT NULL,
  expected_db_calls INTEGER NOT NULL,
  actual_db_calls BIGINT NOT NULL,
  returned_rows BIGINT NOT NULL,
  total_plan_ms DOUBLE PRECISION NOT NULL,
  total_exec_ms DOUBLE PRECISION NOT NULL
);
\o /dev/null

-- Cold means the first projection read after a stats reset, not a cold PostgreSQL
-- buffer/page cache: setup and EXPLAIN above have already touched the synthetic rows.
SELECT pg_stat_statements_reset(0::oid, (SELECT oid FROM pg_database WHERE datname = current_database()), 0::bigint);
SELECT 'SELECT * FROM bench_projection_desktop_10m ORDER BY created_at, job_id';
\gexec
INSERT INTO agent_roster_benchmark_stats
SELECT 'desktop-projection-cold-first-read', 61, 0, 1, calls, rows, total_plan_time, total_exec_time
FROM pg_stat_statements WHERE dbid = (SELECT oid FROM pg_database WHERE datname = current_database())
  AND query LIKE 'SELECT * FROM bench_projection_desktop_10m%';

SELECT pg_stat_statements_reset(0::oid, (SELECT oid FROM pg_database WHERE datname = current_database()), 0::bigint);
SELECT 'SELECT * FROM bench_projection_fleet_5m ORDER BY created_at, job_id';
\gexec
INSERT INTO agent_roster_benchmark_stats
SELECT 'fleet-projection-cold-first-read', 2, 0, 1, calls, rows, total_plan_time, total_exec_time
FROM pg_stat_statements WHERE dbid = (SELECT oid FROM pg_database WHERE datname = current_database())
  AND query LIKE 'SELECT * FROM bench_projection_fleet_5m%';

-- Existing Desktop behavior: ~61 snapshot requests/min all reach SQL. The focused cache test
-- proves same-version hits and expires the projection at 30,001ms: two SQL misses/minute without writes.
SELECT pg_stat_statements_reset(0::oid, (SELECT oid FROM pg_database WHERE datname = current_database()), 0::bigint);
SELECT 'SELECT * FROM bench_projection_desktop_10m ORDER BY created_at, job_id' FROM generate_series(1, 61);
\gexec
INSERT INTO agent_roster_benchmark_stats
SELECT 'desktop-old-61-reads', 61, 0, 61, calls, rows, total_plan_time, total_exec_time
FROM pg_stat_statements WHERE dbid = (SELECT oid FROM pg_database WHERE datname = current_database())
  AND query LIKE 'SELECT * FROM bench_projection_desktop_10m%';

SELECT pg_stat_statements_reset(0::oid, (SELECT oid FROM pg_database WHERE datname = current_database()), 0::bigint);
SELECT 'SELECT * FROM bench_projection_desktop_10m ORDER BY created_at, job_id' FROM generate_series(1, 2);
\gexec
INSERT INTO agent_roster_benchmark_stats
SELECT 'desktop-new-idle-2-reads', 61, 0, 2, calls, rows, total_plan_time, total_exec_time
FROM pg_stat_statements WHERE dbid = (SELECT oid FROM pg_database WHERE datname = current_database())
  AND query LIKE 'SELECT * FROM bench_projection_desktop_10m%';

-- Stress invalidation with actual UPDATEs to the isolated TEMP fixture: one initial snapshot plus
-- one read after each modeled durable write. These UPDATE timings are not production write timings.
SELECT pg_stat_statements_reset(0::oid, (SELECT oid FROM pg_database WHERE datname = current_database()), 0::bigint);
SELECT 'SELECT * FROM bench_projection_desktop_10m ORDER BY created_at, job_id';
\gexec
SELECT 'UPDATE agent_jobs SET waiting_on_children = waiting_on_children + 1 WHERE job_id = ''active-001''; SELECT * FROM bench_projection_desktop_10m ORDER BY created_at, job_id'
FROM generate_series(1, 10);
\gexec
INSERT INTO agent_roster_benchmark_stats
SELECT 'desktop-new-10-writes', 61, 10, 11, calls, rows, total_plan_time, total_exec_time
FROM pg_stat_statements WHERE dbid = (SELECT oid FROM pg_database WHERE datname = current_database())
  AND query LIKE 'SELECT * FROM bench_projection_desktop_10m%';

SELECT pg_stat_statements_reset(0::oid, (SELECT oid FROM pg_database WHERE datname = current_database()), 0::bigint);
SELECT 'SELECT * FROM bench_projection_desktop_10m ORDER BY created_at, job_id';
\gexec
SELECT 'UPDATE agent_jobs SET waiting_on_children = waiting_on_children + 1 WHERE job_id = ''active-001''; SELECT * FROM bench_projection_desktop_10m ORDER BY created_at, job_id'
FROM generate_series(1, 60);
\gexec
INSERT INTO agent_roster_benchmark_stats
SELECT 'desktop-new-60-writes', 61, 60, 61, calls, rows, total_plan_time, total_exec_time
FROM pg_stat_statements WHERE dbid = (SELECT oid FROM pg_database WHERE datname = current_database())
  AND query LIKE 'SELECT * FROM bench_projection_desktop_10m%';

-- These 0/2/10 rows exercise the Fleet scheduler's jobsForProjection(liveChildren=true)
-- path, not the separate on-demand Fleet history/list(scope=all) query above.
-- Fleet's scheduler interval is 30 seconds (2 calls/min); a write between ticks makes that tick a miss.
-- Zero calls models an idle/disabled scheduler window; there is no SQL statement to time.
INSERT INTO agent_roster_benchmark_stats (
  workload, modeled_requests_per_minute, modeled_durable_writes_per_minute,
  expected_db_calls, actual_db_calls, returned_rows, total_plan_ms, total_exec_ms
) VALUES ('fleet-live-children-0-reads', 0, 0, 0, 0, 0, 0, 0);

SELECT pg_stat_statements_reset(0::oid, (SELECT oid FROM pg_database WHERE datname = current_database()), 0::bigint);
SELECT 'SELECT * FROM bench_projection_fleet_5m ORDER BY created_at, job_id' FROM generate_series(1, 2);
\gexec
INSERT INTO agent_roster_benchmark_stats
SELECT 'fleet-live-children-2-reads', 2, 0, 2, calls, rows, total_plan_time, total_exec_time
FROM pg_stat_statements WHERE dbid = (SELECT oid FROM pg_database WHERE datname = current_database())
  AND query LIKE 'SELECT * FROM bench_projection_fleet_5m%';

-- Higher-cadence sensitivity: ten scheduler query calls per minute, not a production schedule.
SELECT pg_stat_statements_reset(0::oid, (SELECT oid FROM pg_database WHERE datname = current_database()), 0::bigint);
SELECT 'SELECT * FROM bench_projection_fleet_5m ORDER BY created_at, job_id' FROM generate_series(1, 10);
\gexec
INSERT INTO agent_roster_benchmark_stats
SELECT 'fleet-live-children-10-reads', 10, 0, 10, calls, rows, total_plan_time, total_exec_time
FROM pg_stat_statements WHERE dbid = (SELECT oid FROM pg_database WHERE datname = current_database())
  AND query LIKE 'SELECT * FROM bench_projection_fleet_5m%';

-- Compact roster assumption: 60 turn lookups/min, write-version cache gives one read while stable.
SELECT pg_stat_statements_reset(0::oid, (SELECT oid FROM pg_database WHERE datname = current_database()), 0::bigint);
SELECT 'SELECT * FROM bench_compact_roster ORDER BY created_at DESC LIMIT 1000';
\gexec
INSERT INTO agent_roster_benchmark_stats
SELECT 'compact-roster-60-turns-1-read', 60, 0, 1, calls, rows, total_plan_time, total_exec_time
FROM pg_stat_statements WHERE dbid = (SELECT oid FROM pg_database WHERE datname = current_database())
  AND query LIKE 'SELECT * FROM bench_compact_roster%';

-- Compact roster invalidation sensitivity: one initial read plus a read per simulated durable write.
SELECT pg_stat_statements_reset(0::oid, (SELECT oid FROM pg_database WHERE datname = current_database()), 0::bigint);
SELECT 'SELECT * FROM bench_compact_roster ORDER BY created_at DESC LIMIT 1000';
\gexec
SELECT 'UPDATE agent_jobs SET waiting_on_children = waiting_on_children + 1 WHERE job_id = ''active-001''; SELECT * FROM bench_compact_roster ORDER BY created_at DESC LIMIT 1000'
FROM generate_series(1, 10);
\gexec
INSERT INTO agent_roster_benchmark_stats
SELECT 'compact-roster-10-writes', 60, 10, 11, calls, rows, total_plan_time, total_exec_time
FROM pg_stat_statements WHERE dbid = (SELECT oid FROM pg_database WHERE datname = current_database())
  AND query LIKE 'SELECT * FROM bench_compact_roster%';

-- Both child expansions are event-driven; 2/minute is a comparison load, not a claimed production rate.
SELECT pg_stat_statements_reset(0::oid, (SELECT oid FROM pg_database WHERE datname = current_database()), 0::bigint);
SELECT 'SELECT * FROM bench_has_running_children_json' FROM generate_series(1, 2);
\gexec
INSERT INTO agent_roster_benchmark_stats
SELECT 'has-running-children-jsonb-2', 2, 0, 2, calls, rows, total_plan_time, total_exec_time
FROM pg_stat_statements WHERE dbid = (SELECT oid FROM pg_database WHERE datname = current_database())
  AND query LIKE 'SELECT * FROM bench_has_running_children_json%';

SELECT pg_stat_statements_reset(0::oid, (SELECT oid FROM pg_database WHERE datname = current_database()), 0::bigint);
SELECT 'SELECT * FROM bench_has_running_children_normalized' FROM generate_series(1, 2);
\gexec
INSERT INTO agent_roster_benchmark_stats
SELECT 'has-running-children-typed-2', 2, 0, 2, calls, rows, total_plan_time, total_exec_time
FROM pg_stat_statements WHERE dbid = (SELECT oid FROM pg_database WHERE datname = current_database())
  AND query LIKE 'SELECT * FROM bench_has_running_children_normalized%';

SELECT pg_stat_statements_reset(0::oid, (SELECT oid FROM pg_database WHERE datname = current_database()), 0::bigint);
SELECT 'SELECT * FROM bench_open_children_json' FROM generate_series(1, 2);
\gexec
INSERT INTO agent_roster_benchmark_stats
SELECT 'open-children-jsonb-2', 2, 0, 2, calls, rows, total_plan_time, total_exec_time
FROM pg_stat_statements WHERE dbid = (SELECT oid FROM pg_database WHERE datname = current_database())
  AND query LIKE 'SELECT * FROM bench_open_children_json%';

SELECT pg_stat_statements_reset(0::oid, (SELECT oid FROM pg_database WHERE datname = current_database()), 0::bigint);
SELECT 'SELECT * FROM bench_open_children_normalized' FROM generate_series(1, 2);
\gexec
INSERT INTO agent_roster_benchmark_stats
SELECT 'open-children-typed-2', 2, 0, 2, calls, rows, total_plan_time, total_exec_time
FROM pg_stat_statements WHERE dbid = (SELECT oid FROM pg_database WHERE datname = current_database())
  AND query LIKE 'SELECT * FROM bench_open_children_normalized%';

\o
DO $stats$
BEGIN
  IF (SELECT count(*) FROM agent_roster_benchmark_stats) <> 15 THEN
    RAISE EXCEPTION 'Expected 15 measured workload rows, got %', (SELECT count(*) FROM agent_roster_benchmark_stats);
  END IF;
  IF EXISTS (SELECT 1 FROM agent_roster_benchmark_stats WHERE actual_db_calls <> expected_db_calls) THEN
    RAISE EXCEPTION 'pg_stat_statements call count mismatch: %',
      (SELECT string_agg(workload || '=' || actual_db_calls || '/' || expected_db_calls, ', ')
       FROM agent_roster_benchmark_stats WHERE actual_db_calls <> expected_db_calls);
  END IF;
END
$stats$;

\echo 'Projection-cold first reads (projection snapshot absent; PostgreSQL buffer/page cache remains warm):'
SELECT workload, actual_db_calls AS read_count, returned_rows,
  round(total_plan_ms::numeric, 3) AS plan_ms,
  round(total_exec_ms::numeric, 3) AS exec_ms,
  round((total_plan_ms + total_exec_ms)::numeric, 3) AS total_plan_plus_exec_ms
FROM agent_roster_benchmark_stats
WHERE workload IN ('desktop-projection-cold-first-read', 'fleet-projection-cold-first-read')
ORDER BY workload;

\echo 'Measured PostgreSQL totals (planning/execution milliseconds; no EXPLAIN estimates):'
SELECT workload, modeled_requests_per_minute, modeled_durable_writes_per_minute,
  actual_db_calls, returned_rows, round(total_plan_ms::numeric, 3) AS plan_ms,
  round(total_exec_ms::numeric, 3) AS exec_ms,
  round((total_plan_ms + total_exec_ms)::numeric, 3) AS total_plan_plus_exec_ms,
  CASE WHEN actual_db_calls = 0 THEN NULL
    ELSE round((total_exec_ms / actual_db_calls)::numeric, 3) END AS mean_exec_ms
FROM agent_roster_benchmark_stats
WHERE workload NOT IN ('desktop-projection-cold-first-read', 'fleet-projection-cold-first-read')
ORDER BY workload;

\echo 'Three matched one-minute Desktop windows: one shared 61-poll/min activity stream plus 1 or 3 staggered 60s renderer resyncs over the same cache. Modeled totals are additive DB planning/execution, not concurrent wall time.'
-- The resyncs add cache lookups, not independent caches or a multiplier on the shared
-- activity stream. Cached reads stay at the measured shared-cache count; legacy read
-- totals add one SQL call per resync using the measured per-call planning/execution average.
WITH modeled_windows(window_name, write_profile, cached_workload) AS (
  VALUES
    ('desktop-idle', '0 durable writes/min', 'desktop-new-idle-2-reads'),
    ('desktop-sustained', '10 sustained durable writes/min', 'desktop-new-10-writes'),
    ('desktop-burst', '60 burst durable writes/min', 'desktop-new-60-writes')
), resync_arrivals(resync_requests_per_minute, arrival_offsets) AS (
  VALUES (1, '0s'), (3, '0s / 20s / 40s')
)
SELECT window_name, write_profile, 60 AS window_seconds,
  61 AS shared_activity_requests_per_minute,
  resync_requests_per_minute, arrival_offsets,
  61 + resync_requests_per_minute AS modeled_total_service_requests_per_minute,
  old_reads.actual_db_calls + resync_requests_per_minute AS legacy_read_count,
  round(((old_reads.total_plan_ms / old_reads.actual_db_calls)
    * (old_reads.actual_db_calls + resync_requests_per_minute))::numeric, 3) AS legacy_plan_ms,
  round(((old_reads.total_exec_ms / old_reads.actual_db_calls)
    * (old_reads.actual_db_calls + resync_requests_per_minute))::numeric, 3) AS legacy_exec_ms,
  round((((old_reads.total_plan_ms + old_reads.total_exec_ms) / old_reads.actual_db_calls)
    * (old_reads.actual_db_calls + resync_requests_per_minute))::numeric, 3) AS legacy_total_plan_plus_exec_ms,
  cached_reads.actual_db_calls AS cached_read_count,
  round(cached_reads.total_plan_ms::numeric, 3) AS cached_plan_ms,
  round(cached_reads.total_exec_ms::numeric, 3) AS cached_exec_ms,
  round((cached_reads.total_plan_ms + cached_reads.total_exec_ms)::numeric, 3) AS cached_total_plan_plus_exec_ms
FROM modeled_windows w
JOIN agent_roster_benchmark_stats old_reads ON old_reads.workload = 'desktop-old-61-reads'
JOIN agent_roster_benchmark_stats cached_reads ON cached_reads.workload = w.cached_workload
CROSS JOIN resync_arrivals
ORDER BY w.window_name, resync_requests_per_minute;
