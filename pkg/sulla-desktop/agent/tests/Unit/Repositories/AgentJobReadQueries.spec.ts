// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { PostgresConnection } from '@sulla/foundation/postgres';
import { describe, expect, it } from 'vitest';

import { AgentJobRepository } from '../../../app/Repositories/AgentJobRepository';
import type { AgentJobTask } from '../../../tools/agents/jobRegistry';
import { AuthenticatedParentTaskIdentity } from '../../../app/ValueObjects/AuthenticatedParentTaskIdentity';

class AgentJobSqlCapture {
  readonly statements: string[] = [];
  readonly connection: PostgresConnection;

  constructor() {
    this.connection = new PostgresConnection({ query: async(sql) => {
      this.statements.push(sql);
      return { rows: [], rowCount: 0 };
    } });
  }

  normalized(): string[] { return this.statements.map(sql => sql.replace(/\s+/g, ' ').trim()); }

  expectNoSelectStar(): void {
    for (const sql of this.normalized()) expect(sql).not.toMatch(/\bSELECT\s+(?:[a-z][\w]*\.)?\*/i);
  }
}

describe('AgentJobRepository read projections', () => {
  it('filters and bounds operational, parent-thread and cascade reads without selecting star', async() => {
    // risk: historical results/prompts get transferred on active-job polls or tree actions.
    const capture = new AgentJobSqlCapture();
    const repository = new AgentJobRepository(capture.connection);

    await repository.liveJobs();
    await repository.jobsForParentThread('parent-thread');
    await repository.jobsForParentThread('manager-task-thread', new AuthenticatedParentTaskIdentity('manager-job', 2, 'manager-task-thread'));
    await repository.jobsForStorageAuthority();
    await repository.cascadeJobs('root-job');

    const [live, parent, boundParent, storageAuthority, cascade] = capture.normalized();
    expect(live).toMatch(/WHERE status IN \('running', 'parked'\)/);
    expect(live).toMatch(/LIMIT 1000/);
    expect(parent).toMatch(/WHERE parent_thread_id = \$1 AND dismissed_at IS NULL/);
    expect(parent).toMatch(/LIMIT 100/);
    expect(parent).toMatch(/ORDER BY created_at DESC LIMIT 100\) bounded ORDER BY created_at ASC/);
    expect(boundParent).toMatch(/parent_job_id = \$2 AND parent_task_index = \$3/);
    expect(boundParent).toMatch(/parent_identity_thread_id = \$4/);
    expect(boundParent).toMatch(/parent_identity_state IN \('validated', 'legacy_inferred'\)/);
    expect(boundParent).toMatch(/COUNT\(\*\) = 1/);
    expect(storageAuthority).toMatch(/SELECT job_id, status, created_at, finished_at, task_count, results, tasks/);
    expect(storageAuthority).toMatch(/FROM agent_jobs ORDER BY created_at ASC/);
    expect(storageAuthority).not.toMatch(/LIMIT|status IN \('running', 'parked'\)/);
    expect(cascade).toMatch(/JOIN agent_job_tasks task ON task.job_id = parent.job_id/);
    expect(cascade).toMatch(/LIMIT 1000/);
    capture.expectNoSelectStar();
  });

  it('keeps exact lookups one-row and explicit while retaining full result/task fields', async() => {
    // risk: check_agent_jobs/recovery loses result data or regresses to wide table scans.
    const capture = new AgentJobSqlCapture();
    const repository = new AgentJobRepository(capture.connection);
    const reviewTask = {
      agentId: 'worker', label: 'review', prompt: 'review', status: 'queued',
      followUpOf: { jobId: 'source-job', taskIndex: 0 },
      workerModelRoute: { agentId: 'worker', revision: 1, editToken: 'edit-token' },
      inlineReviewDigest: 'review-digest',
    } as AgentJobTask;

    await repository.job('job-id');
    await repository.findByTaskThread('task-thread');
    await repository.findInlineReview('parent-thread', reviewTask);

    const [byId, byThread, inlineReview] = capture.normalized();
    expect(byId).toMatch(/WHERE job_id = \$1 LIMIT 1/);
    expect(byThread).toMatch(/WHERE t\.thread_id = \$1 ORDER BY j\.created_at DESC LIMIT 1/);
    expect(inlineReview).toMatch(/WHERE parent_thread_id = \$1/);
    expect(inlineReview).toMatch(/ORDER BY created_at DESC LIMIT 1/);
    expect(byId).toContain('results, tasks');
    expect(byThread).toContain('j.results, j.tasks');
    capture.expectNoSelectStar();
  });

  it('uses compact bounded list/projection rows and indexed task counts', async() => {
    // risk: directory, rail, budget and spawn readers deserialize large JSON they do not use.
    const capture = new AgentJobSqlCapture();
    const repository = new AgentJobRepository(capture.connection);

    await repository.jobsForList(25, true);
    await repository.jobsForProjection(300_000, { liveChildren: true });
    await repository.countRunningNonTabTasks();
    await repository.countBudgetWorkers();

    const [list, projection, runningCount, budgetCount] = capture.normalized();
    expect(list).toMatch(/status IN \('running', 'parked'\)/);
    expect(list).toMatch(/LIMIT 1000/);
    expect(list).toMatch(/LIMIT \$1/);
    expect(projection).toMatch(/FROM agent_jobs j JOIN related r/);
    expect(projection).toMatch(/LIMIT 2000/);
    expect(runningCount).toMatch(/count\(\*\).*agent_job_tasks task/);
    expect(runningCount).toMatch(/task\.task_status = 'running'/);
    expect(budgetCount).toMatch(/NOT EXISTS/);
    expect(budgetCount).toMatch(/child\.parent_task_index = task\.task_index/);
    for (const sql of [runningCount, budgetCount]) expect(sql).not.toMatch(/\b(tasks|results)\b/i);
    capture.expectNoSelectStar();
  });

  it('reads compact live roster ownership without filtering dismissed jobs or selecting results', async() => {
    // risk: dismissed-but-running work disappears from the per-turn roster or large result JSON is hydrated.
    const capture = new AgentJobSqlCapture();
    const repository = new AgentJobRepository(capture.connection);

    await repository.jobsForRoster();
    await repository.activeJobs();

    const [roster, active] = capture.normalized();
    expect(roster).toMatch(/FROM agent_jobs j WHERE j\.status IN \('running', 'parked'\)/);
    expect(roster).toMatch(/LIMIT 1000/);
    expect(roster).toContain('agent_job_tasks task WHERE task.job_id = j.job_id');
    expect(roster).toContain("'[]'::jsonb AS results");
    expect(roster).not.toMatch(/j\.results\b/);
    expect(roster).not.toMatch(/dismissed_at\s+IS\s+NULL/i);
    expect(active).toMatch(/WHERE j\.status IN \('running', 'parked'\)/);
    expect(active).toMatch(/LIMIT 1000/);
    expect(active).toContain("'cleanupReceipt'");
    expect(active).toContain("'workspacePath'");
    expect(active).toContain('jsonb_array_elements(j.results)');
    expect(active).not.toContain('SELECT j.results');
    expect(active).not.toMatch(/dismissed_at\s+IS\s+NULL/i);
    capture.expectNoSelectStar();
  });

  it('keeps bounded task result details when a user-facing fleet list requests them', async() => {
    // risk: check_agent_jobs and the per-turn result directory silently lose returned contract data.
    const capture = new AgentJobSqlCapture();
    const repository = new AgentJobRepository(capture.connection);

    await repository.jobsForList(25, true, true);

    const [list] = capture.normalized();
    expect(list).toMatch(/status IN \('running', 'parked'\).*LIMIT 1000/);
    expect(list).toMatch(/status NOT IN \('running', 'parked'\).*LIMIT \$1/);
    expect(list).toContain('WHEN $3::boolean THEN task.value');
    expect(list).toContain("jsonb_build_object('result', task.value->'result')");
    expect(list).toContain("task.value->'completion'");
    capture.expectNoSelectStar();
  });
});
