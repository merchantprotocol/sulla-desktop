// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

// Story (A14 S2, live acceptance 2026-12-23): with agents running, job-status lookups showed up in
// the Postgres slow-query log. Migration 0226 keeps the agent_jobs task-sync trigger off full-history
// scans and skips no-op resyncs; liveJobs() stops re-transferring unchanged rows. These specs prove,
// on the real migrated schema, that 0226 migrates up and down, that status/parent-link results are
// identical to the old (0224) trigger, and that the live read returns the same jobs with less payload.
import type { Binding, Row } from '@sulla/foundation';
import { PostgresConnection, type PostgresClient, type PostgresQueryResult } from '@sulla/foundation/postgres';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('electron', () => ({}));

import { AgentJobLiveRowCache } from '../../../app/Repositories/AgentJobLiveRowCache';
import { AgentJobRepository } from '../../../app/Repositories/AgentJobRepository';
import { down as down0226, up as up0226 } from '../../../database/migrations/0226_agent_job_task_sync_indexed';
import { TestDatabase } from '../../Support/TestDatabase';

const dbDescribe = TestDatabase.available() ? describe : process.env.CI ? describe : describe.skip;

type TriggerVersion = 'indexed-0226' | 'legacy-0224';

/** Drives agent_jobs writes on the real schema and reads back the trigger-maintained state. */
class AgentJobSyncFixture {
  constructor(private readonly database: TestDatabase) {}

  /** One real transaction on its own connection, so pg_stat_xact_* counts only this write and its trigger. */
  async inTransaction<T>(work: (client: import('pg').PoolClient) => Promise<T>): Promise<T> {
    const { Pool } = await import('pg');
    const pool = new Pool({ connectionString: this.database.appUrl(), max: 1 });
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const result = await work(client);
      await client.query('COMMIT');
      return result;
    } catch (error) {
      await client.query('ROLLBACK');
      throw error;
    } finally {
      client.release();
      await pool.end();
    }
  }

  async useTrigger(version: TriggerVersion): Promise<void> {
    await this.database.query(version === 'indexed-0226' ? up0226 : down0226);
  }

  async triggers(): Promise<Array<{ name: string; definition: string }>> {
    return this.database.query(`
      SELECT tgname AS name, pg_get_triggerdef(oid) AS definition FROM pg_trigger
      WHERE tgrelid = 'agent_jobs'::regclass AND NOT tgisinternal AND tgname LIKE 'trg_sync_agent_job_task_rows%'
      ORDER BY tgname`);
  }

  async insertJob(jobId: string, createdAtSec: number, tasks: unknown[], parentThreadId: string | null = null, detached = false): Promise<void> {
    await this.database.query(`
      INSERT INTO agent_jobs (job_id, status, task_count, created_at, tasks, parent_thread_id, parent_job_detached)
      VALUES ($1, 'running', $2, to_timestamp($3), $4::jsonb, $5, $6)`,
    [jobId, tasks.length, createdAtSec, JSON.stringify(tasks), parentThreadId, detached]);
  }

  async setTasks(jobId: string, tasks: unknown[]): Promise<void> {
    await this.database.query(`UPDATE agent_jobs SET tasks = $2::jsonb, task_count = $3 WHERE job_id = $1`, [jobId, JSON.stringify(tasks), tasks.length]);
  }

  async set(jobId: string, column: 'parent_thread_id' | 'parent_job_detached' | 'status', value: unknown): Promise<void> {
    await this.database.query(`UPDATE agent_jobs SET ${ column } = $2 WHERE job_id = $1`, [jobId, value]);
  }

  /** Everything the trigger maintains: mirrored task rows and resolved parent links. */
  async snapshot(): Promise<{ links: unknown[]; tasks: unknown[] }> {
    return {
      links: await this.database.query(`SELECT job_id, parent_job_id, parent_task_index FROM agent_jobs ORDER BY job_id`),
      tasks: await this.database.query(`
        SELECT job_id, task_index, task_status, thread_id, agent_id, label, visibility, started_at_ms, finished_at_ms,
          returned_at_ms, wake_at_ms, dismissed, summary, wait_reason, stopped_by, stop_reason, completion_status
        FROM agent_job_tasks ORDER BY job_id, task_index`),
    };
  }

  async taskRowVersions(jobId: string): Promise<string[]> {
    return (await this.database.query<{ v: string }>(`SELECT xmin::text || ':' || ctid::text AS v FROM agent_job_tasks WHERE job_id = $1 ORDER BY task_index`, [jobId])).map(row => row.v);
  }

  /** Every lifecycle shape the trigger has to resolve: late owners, detach/re-attach, moves, shrinks, duplicate owners. */
  async runLifecycleScenario(): Promise<void> {
    const task = (threadId: string | null, status = 'running', extra: Record<string, unknown> = {}) =>
      ({ agentId: 'worker', label: `lane-${ threadId }`, status, ...(threadId ? { threadId } : {}), ...extra });
    await this.insertJob('p1', 100, [task('t-p1-0'), task('t-p1-1', 'queued')]);
    await this.insertJob('c1', 110, [task('t-c1-0')], 't-p1-1');
    await this.insertJob('c2', 120, [task(null)], 't-later');
    await this.insertJob('c3', 130, [task(null)], 't-p1-0', true);
    await this.insertJob('p2', 140, [task('t-later', 'running', { startedAt: 5, wakeAt: '' })]);
    await this.setTasks('p1', [task('t-p1-0', 'completed', { summary: 'done', finishedAt: 9, completion: { status: 'completed' } }), task('t-p1-1', 'parked', { waitReason: 'quota' })]);
    await this.set('c3', 'parent_job_detached', false);
    await this.set('c1', 'parent_thread_id', 't-later');
    await this.setTasks('p1', [task('t-p1-0', 'completed', { summary: 'done' })]);
    await this.insertJob('p3', 150, [task('t-p1-0')]);
    await this.setTasks('p2', [task(null, 'stopped', { stopReason: 'human', stoppedBy: 'human', dismissed: true })]);
    await this.set('p1', 'status', 'completed');
    await this.insertJob('c4', 160, [task(null)], 't-p3-missing');
  }
}

/** Records the raw rows liveJobs() receives from Postgres so payload size is observable. */
class RecordingConnection implements PostgresClient {
  readonly reads: Array<Record<string, any>[]> = [];

  constructor(private readonly database: TestDatabase) {}

  connection(): PostgresConnection {
    return new PostgresConnection(this);
  }

  async query<T = Row>(text: string, values?: readonly Binding[]): Promise<PostgresQueryResult<T>> {
    const rows = await this.database.query(text, [...(values ?? [])]);
    if (text.includes('row_unchanged')) this.reads.push(rows);

    // Postgres rows are untyped at this boundary; the repository under test names their shape, as pg does.
    return { rows: rows as T[], rowCount: rows.length };
  }

  heavyBytes(read: Record<string, any>[]): number {
    return read.reduce((sum, row) => sum + JSON.stringify([row.tasks, row.results, row.orphaned_child_notices]).length, 0);
  }
}

dbDescribe('agent_jobs task-sync trigger 0226 on real Postgres (A14 S2)', () => {
  const database = new TestDatabase();
  let fixture: AgentJobSyncFixture;

  beforeAll(async() => {
    await database.initialize();
    fixture = new AgentJobSyncFixture(database);
  }, 60_000);
  afterAll(async() => {
    // Leave the shared schema on the current (0226) trigger for later specs.
    await fixture?.useTrigger('indexed-0226');
    await database.query('TRUNCATE agent_jobs CASCADE');
    await database.dispose();
  });
  beforeEach(async() => {
    await fixture.useTrigger('indexed-0226');
    await database.query('TRUNCATE agent_jobs CASCADE');
  });

  it('migrates up to split insert/update triggers with a WHEN guard, down to the single 0224 trigger, and up again', async() => {
    // risk: irreversible migration — down must restore 0224 exactly and a rerun of up must be clean
    const up = await fixture.triggers();
    expect(up.map(t => t.name)).toEqual(['trg_sync_agent_job_task_rows', 'trg_sync_agent_job_task_rows_insert']);
    expect(up[0].definition).toMatch(/AFTER UPDATE OF tasks, parent_thread_id, parent_job_detached ON .*agent_jobs FOR EACH ROW WHEN/);
    expect(up[1].definition).toMatch(/AFTER INSERT ON .*agent_jobs FOR EACH ROW/);

    await fixture.useTrigger('legacy-0224');
    const down = await fixture.triggers();
    expect(down.map(t => t.name)).toEqual(['trg_sync_agent_job_task_rows']);
    expect(down[0].definition).toMatch(/AFTER INSERT OR UPDATE OF tasks, parent_thread_id, parent_job_detached ON .*agent_jobs FOR EACH ROW EXECUTE/);
    expect(down[0].definition).not.toMatch(/WHEN/);

    await fixture.useTrigger('indexed-0226');
    await fixture.useTrigger('indexed-0226');
    expect((await fixture.triggers()).map(t => t.name)).toEqual(up.map(t => t.name));
  });

  it('produces exactly the same task rows and parent links as the 0224 trigger across a full job lifecycle', async() => {
    // risk: data accuracy — job status, task mirror and parent/child links must not change with the faster trigger
    await fixture.useTrigger('legacy-0224');
    await fixture.runLifecycleScenario();
    const legacy = await fixture.snapshot();

    await database.query('TRUNCATE agent_jobs CASCADE');
    await fixture.useTrigger('indexed-0226');
    await fixture.runLifecycleScenario();
    const indexed = await fixture.snapshot();

    expect(indexed).toEqual(legacy);
    // Sanity: the scenario really exercised linking (late owner, re-attach, oldest owner wins, unlink on owner change).
    expect(indexed.links).toEqual(expect.arrayContaining([
      { job_id: 'c3', parent_job_id: 'p1', parent_task_index: 0 },
      { job_id: 'c1', parent_job_id: null, parent_task_index: null },
      { job_id: 'c2', parent_job_id: null, parent_task_index: null },
    ]));
    expect((indexed.tasks as any[]).filter(row => row.job_id === 'p1')).toHaveLength(1);
  });

  it('links a child to its owner task and an owner that appears later, like 0224', async() => {
    // risk: data accuracy — a child launched before its parent row is written must still be linked
    await fixture.insertJob('owner', 100, [{ status: 'running', threadId: 't-a' }, { status: 'running', threadId: 't-b' }]);
    await fixture.insertJob('child', 110, [{ status: 'running' }], 't-b');
    await fixture.insertJob('orphan', 120, [{ status: 'running' }], 't-late');
    await fixture.insertJob('late-owner', 130, [{ status: 'running', threadId: 't-late' }]);
    const { links } = await fixture.snapshot();
    expect(links).toEqual(expect.arrayContaining([
      { job_id: 'child', parent_job_id: 'owner', parent_task_index: 1 },
      { job_id: 'orphan', parent_job_id: 'late-owner', parent_task_index: 0 },
    ]));
  });

  it('skips the task resync entirely when a status write leaves tasks unchanged', async() => {
    // risk: A14 slow-query regression — park/resume/check-in writes resend identical tasks every few seconds
    await fixture.insertJob('busy', 100, [{ status: 'running', threadId: 't-1' }, { status: 'queued', threadId: 't-2' }]);
    const before = await fixture.taskRowVersions('busy');
    const taskTableReads = await fixture.inTransaction(async(client) => {
      await client.query(`UPDATE agent_jobs SET status = 'parked', tasks = tasks::text::jsonb WHERE job_id = 'busy'`);
      const { rows: [row] } = await client.query(`SELECT (COALESCE(seq_scan, 0) + COALESCE(idx_scan, 0))::int AS n FROM pg_stat_xact_user_tables WHERE relid = 'agent_job_tasks'::regclass`);
      return row.n as number;
    });
    // The WHEN guard means the sync function never ran: agent_job_tasks was not even read.
    expect(taskTableReads).toBe(0);
    expect(await fixture.taskRowVersions('busy')).toEqual(before);

    // A real change still resyncs, and only rewrites the row that changed.
    await fixture.setTasks('busy', [{ status: 'completed', threadId: 't-1' }, { status: 'queued', threadId: 't-2' }]);
    const after = await fixture.taskRowVersions('busy');
    expect(after[0]).not.toBe(before[0]);
    expect(after[1]).toBe(before[1]);
    expect((await fixture.snapshot()).tasks).toEqual(expect.arrayContaining([expect.objectContaining({ job_id: 'busy', task_index: 0, task_status: 'completed' })]));
  });

  it('does not sequentially scan agent_jobs history on a status write that changes tasks', async() => {
    // risk: A14 slow-query regression — every lifecycle write used to scan all historical jobs twice
    await database.query(`
      INSERT INTO agent_jobs (job_id, status, task_count, created_at, finished_at, tasks, parent_thread_id)
      SELECT 'history-' || n, 'completed', 1, to_timestamp(n), to_timestamp(n + 1),
        jsonb_build_array(jsonb_build_object('status', 'completed', 'threadId', 'history-thread-' || n)),
        CASE WHEN n % 3 = 0 THEN 'history-thread-' || (n - 1) END
      FROM generate_series(1, 4000) n`);
    await fixture.insertJob('live', 5_000, [{ status: 'running', threadId: 'live-thread' }]);
    await fixture.insertJob('live-child', 5_001, [{ status: 'running' }], 'live-thread');
    await database.query('ANALYZE agent_jobs');
    await database.query('ANALYZE agent_job_tasks');

    const seqScans = await fixture.inTransaction(async(client) => {
      await client.query(`UPDATE agent_jobs SET tasks = $1::jsonb WHERE job_id = 'live'`,
        [JSON.stringify([{ status: 'parked', threadId: 'live-thread', waitReason: 'quota' }])]);
      const { rows: [row] } = await client.query(`SELECT seq_scan::int AS n FROM pg_stat_xact_user_tables WHERE relid = 'agent_jobs'::regclass`);
      return row.n as number;
    });
    expect(seqScans).toBe(0);
    expect((await fixture.snapshot()).links).toEqual(expect.arrayContaining([{ job_id: 'live-child', parent_job_id: 'live', parent_task_index: 0 }]));
  });
});

dbDescribe('AgentJobRepository.liveJobs payload elision on real Postgres (A14 S2)', () => {
  const database = new TestDatabase();
  let recorder: RecordingConnection;
  let repository: AgentJobRepository;
  let reference: AgentJobRepository;

  beforeAll(async() => { await database.initialize() }, 60_000);
  afterAll(async() => {
    await database.query('TRUNCATE agent_jobs CASCADE');
    await database.dispose();
  });
  beforeEach(async() => {
    await database.query('TRUNCATE agent_jobs CASCADE');
    recorder = new RecordingConnection(database);
    repository = new AgentJobRepository(recorder.connection());
    reference = new AgentJobRepository(new RecordingConnection(database).connection());
  });

  /** The pre-A14 liveJobs() read: every live row with full payloads. */
  const legacyLiveJobs = async() => (await database.query(`SELECT job_id, status, created_at, finished_at, task_count, results, tasks, error,
      parent_channel, parent_thread_id, parent_agent_id, visibility, parent_job_id, parent_task_index,
      parent_job_detached, project_task_ids, completion_delivered_at, waiting_on_children, restart_resume_count, dismissed_at,
      stopped_by, stop_reason, orphaned_child_notices FROM agent_jobs
      WHERE status IN ('running', 'parked') ORDER BY created_at ASC LIMIT 1000`)).map(row => reference.map(row));

  const seed = async(jobId: string, createdAt: number, status: 'running' | 'parked' | 'completed' = 'running') => {
    await database.query(`INSERT INTO agent_jobs (job_id, status, task_count, created_at, tasks, results)
      VALUES ($1, $2, 1, to_timestamp($3), $4::jsonb, $5::jsonb)`, [jobId, status, createdAt,
      JSON.stringify([{ agentId: 'worker', label: jobId, prompt: 'x'.repeat(2_000), status: status === 'completed' ? 'completed' : 'running', threadId: `${ jobId }-t` }]),
      JSON.stringify([{ label: jobId, status: 'running', output: 'y'.repeat(1_000) }])]);
  };

  it('returns exactly the jobs the old full read returned, on every poll', async() => {
    // risk: data accuracy — the poll must never return a stale or partial job after elision
    await seed('job-a', 100);
    await seed('job-b', 200, 'parked');
    await seed('job-done', 300, 'completed');
    expect(await repository.liveJobs()).toEqual(await legacyLiveJobs());
    expect(await repository.liveJobs()).toEqual(await legacyLiveJobs());

    await database.query(`UPDATE agent_jobs SET tasks = jsonb_set(tasks, '{0,status}', '"parked"'), status = 'parked' WHERE job_id = 'job-a'`);
    expect(await repository.liveJobs()).toEqual(await legacyLiveJobs());

    await database.query(`UPDATE agent_jobs SET status = 'completed' WHERE job_id = 'job-b'`);
    const afterFinish = await repository.liveJobs();
    expect(afterFinish).toEqual(await legacyLiveJobs());
    expect(afterFinish.map(job => job.jobId)).toEqual(['job-a']);
  });

  it('transfers large columns only for rows that changed since the last poll', async() => {
    // risk: A14 slow-query regression — every poll re-detoasted and re-sent every live job's tasks/results
    await seed('job-a', 100);
    await seed('job-b', 200);
    await repository.liveJobs();
    await repository.liveJobs();
    await database.query(`UPDATE agent_jobs SET results = '[{"label":"job-b","status":"completed"}]'::jsonb WHERE job_id = 'job-b'`);
    await repository.liveJobs();

    const [first, unchanged, oneChanged] = recorder.reads;
    expect(first.every(row => row.tasks !== null && row.row_unchanged === false)).toBe(true);
    expect(unchanged.every(row => row.tasks === null && row.results === null && row.row_unchanged === true)).toBe(true);
    expect(recorder.heavyBytes(unchanged)).toBeLessThan(recorder.heavyBytes(first) / 10);
    expect(oneChanged.find(row => row.job_id === 'job-a')).toMatchObject({ row_unchanged: true, tasks: null });
    expect(oneChanged.find(row => row.job_id === 'job-b')).toMatchObject({ row_unchanged: false, results: [{ label: 'job-b', status: 'completed' }] });
  });

  it('re-reads with full payloads when an elided row has no matching cache entry', async() => {
    // risk: data accuracy — a cache replaced by a concurrent poll must not yield a job with empty tasks
    await seed('job-a', 100);
    const cache = new AgentJobLiveRowCache();
    const raced = new AgentJobRepository(recorder.connection(), undefined, cache);
    await raced.liveJobs();
    // A concurrent poll replaced the cache entry with a different version between known() and merge().
    const known = cache.known();
    vi.spyOn(cache, 'known').mockReturnValueOnce(known);
    cache.merge([{ job_id: 'job-a', row_version: 'other:(0,0)', row_unchanged: false, tasks: [], results: [], orphaned_child_notices: [] }]);
    const jobs = await raced.liveJobs();
    expect(jobs).toEqual(await legacyLiveJobs());
    expect(jobs[0].tasks).toHaveLength(1);
  });
});
