// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import '../../Support/TestHomeEnv';
import { randomUUID } from 'node:crypto';
import { tmpdir } from 'node:os';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { TestDatabase } from '../../Support/TestDatabase';
import { AgentLineageIndex } from '../../../app/Services/AgentLineageIndex';
import { AuthenticatedParentTaskIdentity, SpawnParentIdentityResolver } from '../../../app/ValueObjects/AuthenticatedParentTaskIdentity';

vi.mock('electron', () => ({ app: { getPath: () => tmpdir(), getVersion: () => '0.0.0-test', isPackaged: false }, safeStorage: {} }));

const dbDescribe = TestDatabase.available() ? describe : process.env.CI ? describe : describe.skip;

class ParentIdentityUpgradeFixture {
  readonly database = new TestDatabase();
  readonly prefix = `parent-identity-${ randomUUID() }`;
  readonly resolver = new SpawnParentIdentityResolver();
  registry!: typeof import('../../../tools/agents/jobRegistry');
  provider!: typeof import('../../../app/Providers/AgentJobServiceProvider').agentJobProvider;
  migrationTipBeforeUpgrade = '';
  migrationNamesBeforeUpgrade: string[] = [];
  ids: Record<string, string> = {};

  async start(): Promise<void> {
    // This is an actual upgrade path: build all main migrations only through 0182,
    // seed rows using the 0155 trigger, then run the candidate forward migration.
    await this.database.initialize({ throughMigration: '0182_index_decision_reads' });
    process.env.SULLA_DATABASE_URL = this.database.appUrl();
    process.env.PGOPTIONS = `-csearch_path=${ this.database.schema },public`;
    process.env.SULLA_DATABASE_POOL_MAX = '1';
    const { postgresClient } = await import('../../../database/PostgresClient');
    await postgresClient.initialize();
    await postgresClient.query(`SET search_path TO "${ this.database.schema }", public`);
    const before = await this.database.query<{ name: string }>('SELECT name FROM sulla_migrations ORDER BY id');
    this.migrationNamesBeforeUpgrade = before.map(row => row.name);
    this.migrationTipBeforeUpgrade = this.migrationNamesBeforeUpgrade.at(-1) ?? '';
    await this.seedOldMigrationRows();
    await this.database.applyMigrations();
    this.registry = await import('../../../tools/agents/jobRegistry');
    this.provider = (await import('../../../app/Providers/AgentJobServiceProvider')).agentJobProvider;
  }

  async seedOldMigrationRows(): Promise<void> {
    const stamp = new Date('2020-01-01T00:00:00.000Z');
    this.ids.sharedOldOwner = `${ this.prefix }-shared-old-owner`;
    this.ids.uniqueOwner = `${ this.prefix }-unique-owner`;
    this.ids.uniqueChild = `${ this.prefix }-unique-child`;
    this.ids.ambiguousOwnerA = `${ this.prefix }-ambiguous-owner-a`;
    this.ids.ambiguousChild = `${ this.prefix }-ambiguous-child`;
    this.ids.ambiguousOwnerB = `${ this.prefix }-ambiguous-owner-b`;
    this.ids.staleOwner = `${ this.prefix }-stale-owner`;
    this.ids.staleChild = `${ this.prefix }-stale-child`;
    this.ids.missingChild = `${ this.prefix }-missing-child`;
    await this.insertOldJob(this.ids.sharedOldOwner, null, [{ threadId: `${ this.prefix }-shared-thread` }], stamp);
    await this.insertOldJob(this.ids.uniqueOwner, null, [{ threadId: `${ this.prefix }-unique-thread` }], stamp);
    await this.insertOldJob(this.ids.uniqueChild, `${ this.prefix }-unique-thread`, [], stamp);
    await this.insertOldJob(this.ids.ambiguousOwnerA, null, [{ threadId: `${ this.prefix }-ambiguous-thread` }], stamp);
    await this.insertOldJob(this.ids.ambiguousChild, `${ this.prefix }-ambiguous-thread`, [], stamp);
    await this.insertOldJob(this.ids.ambiguousOwnerB, null, [{ threadId: `${ this.prefix }-ambiguous-thread` }], new Date(stamp.getTime() + 1_000));
    await this.insertOldJob(this.ids.staleOwner, null, [
      { threadId: `${ this.prefix }-stale-thread` }, { threadId: `${ this.prefix }-stale-other-thread` },
    ], stamp);
    await this.insertOldJob(this.ids.staleChild, `${ this.prefix }-stale-thread`, [], stamp);
    await this.database.query('UPDATE agent_jobs SET parent_task_index = 1 WHERE job_id = $1', [this.ids.staleChild]);
    await this.insertOldJob(this.ids.missingChild, `${ this.prefix }-future-owner-thread`, [], stamp);
  }

  async insertOldJob(jobId: string, parentThreadId: string | null, tasks: Array<{ threadId: string }>, createdAt: Date): Promise<void> {
    const taskPayload = tasks.map((task, index) => ({
      agentId: 'fixture-worker', label: `fixture-${ index }`, prompt: 'synthetic database fixture', status: 'running', threadId: task.threadId,
    }));
    await this.database.query(`INSERT INTO agent_jobs
      (job_id, status, task_count, parent_channel, parent_thread_id, created_at, tasks, visibility, parent_agent_id)
      VALUES ($1, 'running', $2, $3, $4, $5, $6::jsonb, 'hidden', 'fixture-worker')`,
    [jobId, taskPayload.length, parentThreadId ? 'synthetic' : null, parentThreadId, createdAt, JSON.stringify(taskPayload)]);
  }

  task(threadId: string, label: string, status: 'queued' | 'running' = 'running') {
    return { agentId: 'fixture-worker', label, prompt: 'synthetic identity test', status, threadId } as const;
  }

  async dispose(): Promise<void> { await this.database.dispose() }
}

dbDescribe('persisted parent identity migration from main 0182', () => {
  const fixture = new ParentIdentityUpgradeFixture();
  beforeAll(() => fixture.start(), 60_000);
  afterAll(() => fixture.dispose());

  it('starts on exact old migration state 0182 before applying the forward migration', async() => {
    // risk: migration is only proven on a fresh schema and misses production 0155 state
    expect(fixture.migrationTipBeforeUpgrade).toBe('0182_index_decision_reads');
    expect(fixture.migrationNamesBeforeUpgrade).not.toContain('0183_persist_agent_job_parent_identity');
    const names = await fixture.database.query<{ name: string }>('SELECT name FROM sulla_migrations ORDER BY id');
    expect(names.at(-1)?.name).toBe('0183_persist_agent_job_parent_identity');
  });

  it('labels only unique legacy owners as inferred and invalidates ambiguous or stale old pairs', async() => {
    // risk: migration turns 0155 thread guesses into a falsely validated parent identity
    const rows = await fixture.database.query<{ job_id: string; parent_job_id: string | null; parent_task_index: number | null; parent_identity_thread_id: string | null; parent_identity_state: string }>(
      `SELECT job_id,parent_job_id,parent_task_index,parent_identity_thread_id,parent_identity_state FROM agent_jobs WHERE job_id = ANY($1::text[])`,
      [[fixture.ids.uniqueChild, fixture.ids.ambiguousChild, fixture.ids.staleChild, fixture.ids.missingChild]]);
    const byId = new Map(rows.map(row => [row.job_id, row]));
    expect(byId.get(fixture.ids.uniqueChild)).toMatchObject({ parent_job_id: fixture.ids.uniqueOwner, parent_task_index: 0,
      parent_identity_thread_id: `${ fixture.prefix }-unique-thread`, parent_identity_state: 'legacy_inferred' });
    expect(byId.get(fixture.ids.ambiguousChild)?.parent_identity_state).toBe('invalid');
    expect(byId.get(fixture.ids.staleChild)?.parent_identity_state).toBe('invalid');
    expect(byId.get(fixture.ids.missingChild)).toMatchObject({ parent_job_id: null, parent_task_index: null,
      parent_identity_thread_id: null, parent_identity_state: 'legacy_unbound' });
  });

  it('persists the authenticated nonzero parent task through writes, accepted return CAS, reload, and completion replay', async() => {
    // risk: a reused thread binds a new child to an older unrelated owner, or ordinary writes erase provenance
    const sharedThread = `${ fixture.prefix }-shared-thread`;
    const rootThread = `${ fixture.prefix }-root-thread`;
    const intendedParent = await fixture.registry.createJob([
      fixture.task(`${ fixture.prefix }-intended-zero`, 'zero'), fixture.task(sharedThread, 'intended-parent-task'),
    ], 'synthetic', rootThread, { parentAgentId: 'fixture-manager' });
    const identity = fixture.resolver.resolve({ subAgentDepth: 1, delegatedJobId: intendedParent.jobId, delegatedTaskIndex: 1, threadId: sharedThread })!;
    expect(identity).toEqual(new AuthenticatedParentTaskIdentity(intendedParent.jobId, 1, sharedThread));
    const child = await fixture.registry.createJob([fixture.task(`${ fixture.prefix }-child-thread`, 'child', 'queued')],
      'synthetic', sharedThread, { parentAgentId: 'fixture-worker', parentIdentity: identity });
    expect((await fixture.registry.getJobsForParentThread(sharedThread, identity)).map(job => job.jobId)).toContain(child.jobId);
    expect((await fixture.registry.getJobsForParentThread(sharedThread)).map(job => job.jobId)).not.toContain(child.jobId);
    const pair = () => fixture.database.query<{ parent_job_id: string; parent_task_index: number; parent_identity_thread_id: string; parent_identity_state: string }>(
      'SELECT parent_job_id,parent_task_index,parent_identity_thread_id,parent_identity_state FROM agent_jobs WHERE job_id = $1', [child.jobId]);

    expect(await pair()).toEqual([{ parent_job_id: intendedParent.jobId, parent_task_index: 1,
      parent_identity_thread_id: sharedThread, parent_identity_state: 'validated' }]);
    await fixture.registry.updateJobTask(child.jobId, 0, { status: 'running', startedAt: Date.now() });
    const acceptedResult = { label: 'child', status: 'completed' as const, output: 'accepted synthetic result',
      threadId: `${ fixture.prefix }-child-thread`, contract: 'result', result: { answer: 42 } };
    await fixture.registry.recordTaskReturn(child.jobId, 0, {
      result: { answer: 42 }, summary: 'accepted synthetic result', status: 'completed', acceptedResult,
    });
    expect(await fixture.registry.recordTaskCompletionOnce(child.jobId, 0, { ...acceptedResult, output: 'late duplicate' })).toBe(true);
    expect(await fixture.registry.recordTaskCompletionOnce(child.jobId, 0, { ...acceptedResult, output: 'second duplicate' })).toBe(false);
    expect(await pair()).toEqual([{ parent_job_id: intendedParent.jobId, parent_task_index: 1,
      parent_identity_thread_id: sharedThread, parent_identity_state: 'validated' }]);

    const { AgentStateService } = await import('../../../app/Services/AgentStateService');
    const { JobRuntimeRegistry } = await import('../../../app/Services/JobRuntimeRegistry');
    const restarted = await new AgentStateService(fixture.provider.jobs, new JobRuntimeRegistry()).job(child.jobId);
    expect(restarted).toMatchObject({ parentJobId: intendedParent.jobId, parentTaskIndex: 1,
      parentIdentityThreadId: sharedThread, parentIdentityState: 'validated' });
    expect(restarted?.tasks[0].completion).toMatchObject({ output: 'accepted synthetic result', result: { answer: 42 } });
    const replay = (await fixture.provider.jobs.pendingCompletions()).find(job => job.jobId === child.jobId);
    expect(replay).toMatchObject({ parentJobId: intendedParent.jobId, parentTaskIndex: 1,
      parentIdentityThreadId: sharedThread, parentIdentityState: 'validated' });

    const olderOwner = await fixture.provider.jobs.job(fixture.ids.sharedOldOwner);
    expect(new AgentLineageIndex([olderOwner!, intendedParent, restarted!]).lineage(restarted!))
      .toMatchObject({ parentJobId: intendedParent.jobId, parentTaskIndex: 1, rootThreadId: rootThread, valid: true });
    const lineage = await fixture.provider.jobs.lineageForParentThread(rootThread);
    expect(lineage.map(job => job.jobId)).toContain(child.jobId);
    expect(lineage.find(job => job.jobId === child.jobId)).toMatchObject({ parentJobId: intendedParent.jobId, parentTaskIndex: 1 });
  });

  it('rejects missing owners and wrong indexes or threads without falling back to the older shared-thread owner', async() => {
    // risk: invalid authenticated identity silently falls back to the first task with the same thread
    const sharedThread = `${ fixture.prefix }-shared-thread`;
    const intendedParent = await fixture.registry.createJob([
      fixture.task(`${ fixture.prefix }-wrong-zero`, 'wrong-zero'), fixture.task(sharedThread, 'right-parent'),
    ], 'synthetic', `${ fixture.prefix }-other-root`, { parentAgentId: 'fixture-manager' });
    const attempt = (identity: AuthenticatedParentTaskIdentity) => fixture.registry.createJob(
      [fixture.task(`${ fixture.prefix }-invalid-child`, 'invalid-child', 'queued')], 'synthetic', sharedThread,
      { parentIdentity: identity, parentAgentId: 'fixture-worker' });

    await expect(attempt(new AuthenticatedParentTaskIdentity(`${ fixture.prefix }-missing-owner`, 0, sharedThread)))
      .rejects.toThrow('parent task identity is missing, stale, or mismatched');
    await expect(attempt(new AuthenticatedParentTaskIdentity(intendedParent.jobId, 0, sharedThread)))
      .rejects.toThrow('parent task identity is missing, stale, or mismatched');
    await expect(attempt(new AuthenticatedParentTaskIdentity(intendedParent.jobId, 1, `${ fixture.prefix }-wrong-thread`)))
      .rejects.toThrow('parent task identity is missing, stale, or mismatched');
    await expect(fixture.registry.createJob([fixture.task(`${ fixture.prefix }-wrong-conversation-child`, 'wrong-conversation', 'queued')],
      'synthetic', `${ fixture.prefix }-wrong-conversation`, { parentIdentity: new AuthenticatedParentTaskIdentity(intendedParent.jobId, 1, sharedThread), parentAgentId: 'fixture-worker' }))
      .rejects.toThrow('parent task identity is missing, stale, or mismatched');
  });

  it('invalidates a stale pair, refuses thread fallback, and fails closed on a persisted cycle', async() => {
    // risk: stale or cyclic parent data broadens a scope read or applies descendant lifecycle writes
    const sharedThread = `${ fixture.prefix }-shared-thread`;
    const rootThread = `${ fixture.prefix }-root-thread`;
    const intendedParent = (await fixture.registry.getJobsForParentThread(rootThread)).find(job => job.tasks.some(task => task.threadId === sharedThread))!;
    const identity = fixture.resolver.resolve({ subAgentDepth: 1, delegatedJobId: intendedParent.jobId, delegatedTaskIndex: 1, threadId: sharedThread })!;
    const child = (await fixture.registry.getJobsForParentThread(sharedThread, identity)).find(job => job.parentJobId === intendedParent.jobId)!;
    const olderOwner = await fixture.provider.jobs.job(fixture.ids.sharedOldOwner);
    expect(await fixture.provider.service.openChildrenForTask(intendedParent.jobId, 1)).toBe(1);
    expect(await fixture.provider.service.openChildrenForTask(olderOwner!.jobId, 0)).toBe(0);
    await fixture.registry.updateJobTask(intendedParent.jobId, 1, { threadId: `${ fixture.prefix }-changed-thread` });
    const staleChild = await fixture.provider.jobs.job(child.jobId);
    expect(staleChild?.parentIdentityState).toBe('invalid');
    expect(await fixture.provider.service.openChildrenForTask(intendedParent.jobId, 1)).toBe(0);
    expect(await fixture.provider.service.openChildrenForTask(olderOwner!.jobId, 0)).toBe(0);
    expect(new AgentLineageIndex([staleChild!, olderOwner!]).lineage(staleChild!))
      .toMatchObject({ rootThreadId: null, valid: false });
    expect((await fixture.provider.jobs.lineageForParentThread(rootThread)).map(job => job.jobId)).not.toContain(child.jobId);

    const cycleRoot = `${ fixture.prefix }-cycle-root`;
    const first = await fixture.registry.createJob([fixture.task(`${ fixture.prefix }-cycle-a-thread`, 'cycle-a')], 'synthetic', cycleRoot);
    const firstIdentity = fixture.resolver.resolve({ subAgentDepth: 1, delegatedJobId: first.jobId, delegatedTaskIndex: 0, threadId: `${ fixture.prefix }-cycle-a-thread` })!;
    const second = await fixture.registry.createJob([fixture.task(`${ fixture.prefix }-cycle-b-thread`, 'cycle-b')], 'synthetic', firstIdentity.threadId,
      { parentIdentity: firstIdentity });
    await fixture.database.query(`UPDATE agent_jobs SET parent_channel = 'synthetic', parent_thread_id = $2,
      parent_job_id = $3, parent_task_index = 0, parent_identity_thread_id = $4, parent_identity_state = 'validated'
      WHERE job_id = $1`, [first.jobId, `${ fixture.prefix }-cycle-b-thread`, second.jobId, `${ fixture.prefix }-cycle-b-thread`]);
    const cycleJobs = [await fixture.provider.jobs.job(first.jobId), await fixture.provider.jobs.job(second.jobId)];
    expect(new AgentLineageIndex(cycleJobs as any).lineage(cycleJobs[0]!)).toMatchObject({ rootThreadId: null, valid: false });
    expect(await fixture.provider.jobs.cascadeJobs(first.jobId)).toEqual([]);
  });

  it('turns a unique legacy inference invalid when a later task reuses its thread', async() => {
    // risk: historical thread-only inference remains trusted after a second owner appears
    const uniqueChild = await fixture.provider.jobs.job(fixture.ids.uniqueChild);
    expect(uniqueChild?.parentIdentityState).toBe('legacy_inferred');
    const futureThread = `${ fixture.prefix }-future-owner-thread`;
    await fixture.registry.createJob([fixture.task(futureThread, 'first-late-owner')], 'synthetic', undefined,
      { parentAgentId: 'fixture-manager' });
    const inferredMissing = await fixture.provider.jobs.job(fixture.ids.missingChild);
    expect(inferredMissing).toMatchObject({ parentJobId: expect.any(String), parentTaskIndex: 0,
      parentIdentityThreadId: futureThread, parentIdentityState: 'legacy_inferred' });
    await fixture.registry.createJob([fixture.task(`${ fixture.prefix }-unique-thread`, 'later-owner')], 'synthetic', undefined,
      { parentAgentId: 'fixture-manager' });
    const invalidated = await fixture.provider.jobs.job(fixture.ids.uniqueChild);
    expect(invalidated?.parentIdentityState).toBe('invalid');
  });
});
