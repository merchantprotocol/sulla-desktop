// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import { tmpdir } from 'node:os';

import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { StopPrincipal } from '../../../app/ValueObjects/StopPrincipal';
import { SpawnParentIdentityResolver } from '../../../app/ValueObjects/AuthenticatedParentTaskIdentity';

import { TestDatabase } from '../../Support/TestDatabase';
import { CheckAgentJobsWorker } from '../../../tools/agents/check_agent_jobs';
import { sendJobMessage } from '../../../tools/agents/send_job_message';
import { RunActivity } from '../../../services/RunActivity';
import { AgentStateProjector } from '../../../app/Services/AgentStateProjector';
import { AgentTeamRollupProjector } from '../../../app/Services/AgentTeamRollupProjector';
import { SubagentDirectoryBuilder } from '../../../services/SubagentDirectory';
import { CloudAgentStateProjection } from '../../../tools/agents/cloudProjection';
import { AgentJobServiceProvider } from '../../../app/Providers/AgentJobServiceProvider';
import { AgentJobTaskCliStallEvidenceWriter } from '../../../services/CliStallEvidenceRecorder';
import type { AgentCliStallEvidence } from '../../../tools/agents/jobRegistry';

// The static import chain reaches Electron-only modules; mock the package so
// the suite never resolves the uninstalled binary (headless CI has no Electron).
// Lifecycle tests run in Node without an installed Electron application binary.
vi.mock('electron', () => ({ app: { getPath: () => tmpdir(), getVersion: () => '0.0.0-test', isPackaged: false }, safeStorage: {} }));

const { wakeParkedAgent, steerOrchestratorMessageIfBusy } = vi.hoisted(() => ({
  wakeParkedAgent: vi.fn(async() => undefined),
  steerOrchestratorMessageIfBusy: vi.fn(() => false),
}));
vi.mock('../../../services/BackendGraphWebSocketService', () => ({
  getBackendGraphWebSocketService: () => ({ wakeParkedAgent, steerOrchestratorMessageIfBusy }),
}));

class CheckAgentJobsHarness extends CheckAgentJobsWorker {
  call(input: unknown) { return this._validatedCall(input); }
}

const dbDescribe = TestDatabase.available() ? describe : process.env.CI ? describe : describe.skip;

dbDescribe('agent job lifecycle with real Postgres', () => {
  const database = new TestDatabase();
  let registry: typeof import('../../../tools/agents/jobRegistry');
  let messaging: typeof import('../../../database/models/AgentJobMessagingModel');

  beforeAll(async() => {
    await database.initialize();
    process.env.SULLA_DATABASE_URL = database.appUrl();
    // pg also consults PGOPTIONS; this covers environments where a connection
    // URL parser drops libpq's `options` query parameter.
    process.env.PGOPTIONS = `-csearch_path=${ database.schema },public`;
    process.env.SULLA_DATABASE_POOL_MAX = '1';
    const { postgresClient } = await import('../../../database/PostgresClient');
    await postgresClient.initialize();
    await postgresClient.query(`SET search_path TO "${ database.schema }", public`);
    registry = await import('../../../tools/agents/jobRegistry');
    messaging = await import('../../../database/models/AgentJobMessagingModel');
  }, 60_000);
  afterAll(async() => database.dispose());

  it('applies every real migration and is idempotent on re-run', async() => {
    await database.applyMigrations();
    const [{ count }] = await database.query<{ count: string }>('SELECT count(*)::text AS count FROM sulla_migrations');
    const { migrationsRegistry } = await import('../../../database/migrations');
    expect(Number(count)).toBe(migrationsRegistry.length);
  });

  it('creates hidden and tab jobs, updates tasks, and finds the owning thread', async() => {
    const task = { agentId: 'worker', label: 'lane', prompt: 'work', status: 'queued' as const, threadId: 'thread-lifecycle', depth: 2 };
    const hidden = await registry.createJob([task], 'parent', 'parent-thread');
    const tab = await registry.createJob([{ ...task, threadId: 'thread-tab' }], 'parent', 'parent-thread', { visibility: 'tab' });
    await registry.updateJobTask(hidden.jobId, 0, { status: 'running', startedAt: Date.now() });
    expect((await registry.findTaskByThread('thread-lifecycle'))?.job.jobId).toBe(hidden.jobId);
    expect(await registry.delegationDepthForThread('thread-lifecycle')).toBe(2);
    expect(tab.visibility).toBe('tab');
    expect(registry.MAX_SUBAGENT_DEPTH).toBe(3);
  });

  it('persists CLI stall evidence on task JSON and exposes it through check_agent_jobs(jobId)', async() => {
    // risk: a worker stall diagnosis is lost on restart or is not visible to the parent that must explain the death
    const threadId = `stall-evidence-${ Date.now() }`;
    const job = await registry.createJob([{ agentId: 'codex-sol-worker', label: 'diagnostic', prompt: 'synthetic task', status: 'running', threadId }]);
    const evidence: AgentCliStallEvidence = {
      recordedAt: new Date().toISOString(), provider: 'codex', jobId: job.jobId, taskIndex: 0, threadId,
      events: [{ timestamp: new Date().toISOString(), type: 'item.started' }], toolsInFlight: [{ name: 'command_execution', startedAt: new Date().toISOString() }],
      child: { pid: 72, providerPid: 91, alive: true, exitCode: null, signal: null }, stderrTail: 'synthetic provider diagnostic', lastProviderRetry: null,
      promptLength: 123, processRssBytes: 4096, cgroupMemory: { currentBytes: 8192, maxBytes: 16384 },
      suspendMarks: { lastSuspendAt: null, lastResumeAt: null }, appStartedAt: new Date(Date.now() - 60_000).toISOString(),
    };

    await new AgentJobTaskCliStallEvidenceWriter().save(job.jobId, 0, evidence);

    expect((await registry.getJob(job.jobId))?.tasks[0].cliStallEvidence).toEqual(evidence);
    const check = new CheckAgentJobsHarness();
    const inspected = await check.call({ jobId: job.jobId });
    expect(JSON.parse(inspected.responseString).tasks[0].cliStallEvidence).toEqual(evidence);
  });

  it('queues messages in order and marks each delivered exactly once', async() => {
    const job = await registry.createJob([{ agentId: 'worker', label: 'msg', prompt: 'work', status: 'running', threadId: 'thread-msg' }]);
    const target = (await messaging.AgentJobMessagingModel.targetsForJob(job.jobId))[0];
    const first = await messaging.AgentJobMessagingModel.queueMessage(target, 'first');
    const second = await messaging.AgentJobMessagingModel.queueMessage(target, 'second');
    expect((await messaging.AgentJobMessagingModel.pendingMessagesForThread('thread-msg')).map(item => item.message)).toEqual(['first', 'second']);
    await messaging.AgentJobMessagingModel.markMessagesDelivered([first.id, second.id], 'thread-msg');
    await messaging.AgentJobMessagingModel.markMessagesDelivered([first.id, second.id], 'thread-msg');
    expect(await messaging.AgentJobMessagingModel.pendingMessagesForThread('thread-msg')).toEqual([]);
  });

  it('wakes a parked manager but leaves its message pending until the woken turn actually consumes it', async() => {
    // risk: the ack fires at injection time, before the turn runs, so a dead-on-arrival wake silently loses the message
    const job = await registry.createJob([{ agentId: 'coding-manager', label: 'manager', prompt: 'own', status: 'running', threadId: 'thread-parked-message' }], 'sulla-desktop', 'root-thread');
    await registry.parkJobTask(job.jobId, 0, 1);

    const response = await sendJobMessage({ jobId: job.jobId, message: 'continue the same goal' });

    expect(response.successBoolean).toBe(true);
    expect(wakeParkedAgent).toHaveBeenCalledWith('sulla-desktop', 'thread-parked-message', 'continue the same goal', 'coding-manager', expect.objectContaining({ jobId: job.jobId, taskIndex: 0 }));
    // Ack is written by dispatchToAgent's finally block, only once the woken
    // turn consumed the message — send_job_message itself must not have
    // marked it delivered. See ParkedManagerWakeLifecycle.spec.ts scenario (c)
    // for the full consume-then-ack path with real Postgres.
    expect(await messaging.AgentJobMessagingModel.pendingMessagesForThread('thread-parked-message')).toHaveLength(1);
  });

  it('records one contract return and refuses duplicates and late returns', async() => {
    const job = await registry.createJob([{ agentId: 'worker', label: 'return', prompt: 'work', status: 'running' }], undefined, undefined, { visibility: 'tab' });
    await registry.recordTaskReturn(job.jobId, 0, { result: { answer: 42 }, summary: 'done', status: 'completed' });
    await expect(registry.recordTaskReturn(job.jobId, 0, { result: {}, status: 'completed' })).rejects.toThrow('already returned');
    const stopped = await registry.createJob([{ agentId: 'worker', label: 'stop', prompt: 'work', status: 'running' }]);
    expect(registry.abortJob(stopped.jobId, StopPrincipal.human(), 'test stop')).toBe('stopped');
    expect(registry.getTaskAbortSignal(stopped.jobId, 0)?.aborted).toBe(true);
    expect(registry.abortJob(stopped.jobId, StopPrincipal.human(), 'test stop')).toBe('already-finished');
    expect(registry.abortJob('missing', StopPrincipal.human(), 'test stop')).toBe('not-found');
    await expect(registry.recordTaskReturn(stopped.jobId, 0, { result: {}, status: 'completed' })).rejects.toThrow('no longer accepts');
  });

  it('delivers a durable completion at most once', async() => {
    const job = await registry.createJob([{ agentId: 'worker', label: 'complete', prompt: 'work', status: 'running' }], 'parent', 'completion-parent');
    const result = { label: 'complete', status: 'completed' as const, output: 'ok', threadId: 'child' };
    await registry.recordTaskCompletion(job.jobId, 0, result);
    await registry.completeJob(job.jobId, [result]);
    expect((await registry.getPendingCompletions()).map(item => item.jobId)).toContain(job.jobId);
    await registry.markCompletionDelivered(job.jobId);
    await registry.markCompletionDelivered(job.jobId);
    expect((await registry.getPendingCompletions()).map(item => item.jobId)).not.toContain(job.jobId);
  });

  it('preserves a delivered job and all telemetry across every supervision read path', async() => {
    // risk: reads cascade-delete durable jobs, results, check-ins, and orchestrator messages
    const threadId = `retention-child-${ Date.now() }`;
    const job = await registry.createJob([
      { agentId: 'worker', label: 'retained', prompt: 'work', status: 'running', threadId },
    ], 'parent', 'retention-parent');
    await messaging.AgentJobMessagingModel.appendCheckin(threadId, { step: 'working', summary: 'evidence', percent: 50 });
    const target = (await messaging.AgentJobMessagingModel.targetsForJob(job.jobId))[0];
    await messaging.AgentJobMessagingModel.queueMessage(target, 'retained message');
    await registry.completeJob(job.jobId, [{ label: 'retained', status: 'completed', output: { answer: 42 }, threadId }]);
    await registry.markCompletionDelivered(job.jobId);

    const check = new CheckAgentJobsHarness();
    for (let index = 0; index < 10; index++) await check.call({ jobId: job.jobId });
    await check.call({ scope: 'all' });
    expect((await registry.getJobsForParentThread('retention-parent')).map(item => item.jobId)).toContain(job.jobId);
    expect((await sendJobMessage({ jobId: job.jobId, message: 'lookup only' })).successBoolean).toBe(false);

    const [jobRow] = await database.query<{ results: unknown[] }>('SELECT results FROM agent_jobs WHERE job_id = $1', [job.jobId]);
    const [{ count: checkins }] = await database.query<{ count: string }>('SELECT count(*)::text AS count FROM agent_job_checkins WHERE job_id = $1', [job.jobId]);
    const [{ count: messages }] = await database.query<{ count: string }>('SELECT count(*)::text AS count FROM agent_job_messages WHERE job_id = $1', [job.jobId]);
    expect(jobRow.results).toEqual([{ label: 'retained', status: 'completed', output: { answer: 42 }, threadId }]);
    expect(Number(checkins)).toBe(1);
    expect(Number(messages)).toBe(1);
  });


  it('keeps scope mine isolated across two real chat trees and reports persisted lineage titles', async() => {
    // risk: policy / one chat can inspect another chat's delegated work
    const stamp = Date.now();
    const rootA = `fleet-root-a-${ stamp }`;
    const rootB = `fleet-root-b-${ stamp }`;
    await database.query(`INSERT INTO conversation_history (id, thread_id, type, title) VALUES
      ($1, $1, 'chat', 'Root A title'), ($2, $2, 'chat', 'Root B title')`, [rootA, rootB]);
    const managerA = await registry.createJob([
      { agentId: 'unused', label: 'unused', prompt: 'work', status: 'running', threadId: `fleet-unused-${ stamp }` },
      { agentId: 'manager-a', label: 'manager-a', prompt: 'work', status: 'running', threadId: `fleet-manager-a-${ stamp }` },
    ], 'sulla-desktop', rootA, { parentAgentId: 'sulla' });
    const parentIdentity = new SpawnParentIdentityResolver();
    const workerAIdentity = parentIdentity.resolve({ subAgentDepth: 1, delegatedJobId: managerA.jobId,
      delegatedTaskIndex: 1, threadId: `fleet-manager-a-${ stamp }` })!;
    const workerA = await registry.createJob([
      { agentId: 'worker-a', label: 'worker-a', prompt: 'work', status: 'running', threadId: `fleet-worker-a-${ stamp }` },
    ], 'codex-sol-worker', `fleet-manager-a-${ stamp }`, { parentAgentId: 'manager-a', parentIdentity: workerAIdentity });
    const grandchildAIdentity = parentIdentity.resolve({ subAgentDepth: 2, delegatedJobId: workerA.jobId,
      delegatedTaskIndex: 0, threadId: `fleet-worker-a-${ stamp }` })!;
    const grandchildA = await registry.createJob([
      { agentId: 'grandchild-a', label: 'grandchild-a', prompt: 'work', status: 'running', threadId: `fleet-grandchild-a-${ stamp }` },
    ], 'codex-sol-worker', `fleet-worker-a-${ stamp }`, { parentAgentId: 'worker-a', parentIdentity: grandchildAIdentity });
    const managerB = await registry.createJob([
      { agentId: 'manager-b', label: 'manager-b', prompt: 'work', status: 'running', threadId: `fleet-manager-b-${ stamp }` },
    ], 'sulla-desktop', rootB, { parentAgentId: 'sulla' });

    const check = new CheckAgentJobsHarness();
    check.setState({ metadata: { threadId: rootA } });
    const mine = await check.call({ scope: 'mine' });
    const minePayload = JSON.parse(mine.responseString);
    expect(minePayload.jobs.map((value: any) => value.jobId)).toEqual(expect.arrayContaining([managerA.jobId, workerA.jobId, grandchildA.jobId]));
    expect(minePayload.jobs).toHaveLength(3);
    expect(minePayload.jobs.some((value: any) => value.jobId === managerB.jobId)).toBe(false);
    const projectedWorkerA = minePayload.jobs.find((value: any) => value.jobId === workerA.jobId);
    expect(projectedWorkerA).toMatchObject({
      parentThreadId: `fleet-manager-a-${ stamp }`, parentAgentId: 'manager-a', parentJobId: managerA.jobId,
      parentTaskIndex: 1, rootThreadId: rootA, rootChatTitle: 'Root A title',
    });
    expect(projectedWorkerA.tasks[0]).toMatchObject({ parentJobId: managerA.jobId, parentTaskIndex: 1, rootThreadId: rootA, rootChatTitle: 'Root A title' });

    const all = await check.call({ scope: 'all', limit: 100 });
    const allPayload = JSON.parse(all.responseString);
    expect(allPayload.jobs.map((value: any) => value.jobId)).toEqual(expect.arrayContaining([managerA.jobId, workerA.jobId, grandchildA.jobId, managerB.jobId]));
    expect(allPayload.jobs.find((value: any) => value.jobId === managerB.jobId)).toMatchObject({ rootThreadId: rootB, rootChatTitle: 'Root B title' });
  });

  it('projects one task-scoped RunActivity consistently through every registered supervision surface', async() => {
    // risk: one live model/tool turn appears working in one surface but stale or attached to its sibling elsewhere
    const stamp = Date.now();
    const root = `activity-root-${ stamp }`;
    const startedAt = stamp - 20 * 60_000;
    const created = await registry.createJob([
      { agentId: 'active-worker', label: 'active-worker', prompt: 'work', status: 'running', threadId: `activity-live-${ stamp }`, startedAt },
      { agentId: 'quiet-sibling', label: 'quiet-sibling', prompt: 'work', status: 'running', threadId: `activity-quiet-${ stamp }`, startedAt },
    ], 'sulla-desktop', root);
    const activityKey = `${ created.jobId }#0`;
    RunActivity.begin(activityKey);
    try {
      // Use one fixture-scoped composition root. The process singleton owns mutable runtime
      // state from earlier characterization cases and is not this test's production input.
      const provider = new AgentJobServiceProvider();
      const fleet = await provider.fleet.list({ scope: 'mine', callerThreadId: root, limit: 100 });
      const projected = fleet.find(value => value.jobId === created.jobId)!;
      expect(projected.tasks.map(value => value.state)).toEqual(['working', 'quiet']);
      expect(Date.parse(projected.tasks[0].lastActivityAt)).toBeGreaterThanOrEqual(stamp);
      expect(Date.parse(projected.tasks[1].lastActivityAt)).toBe(startedAt);

      const snapshot = await new AgentStateProjector(provider.states, {
        latest: async(jobId, taskIndex) => (await provider.messaging.telemetryForJob(jobId))[taskIndex]?.latestCheckin ?? null,
      }, Date.now, {}, provider.activity).snapshot();
      const snapshotRows = snapshot.rows.filter(value => value.jobId === created.jobId);
      expect(snapshotRows.map(value => value.state)).toEqual(['working', 'quiet']);
      expect(Date.parse(snapshotRows[0].lastActivityAt)).toBeGreaterThanOrEqual(stamp);
      expect(Date.parse(snapshotRows[1].lastActivityAt)).toBe(startedAt);

      const check = new CheckAgentJobsHarness(provider.fleet);
      check.setState({ metadata: { threadId: root } });
      const list = JSON.parse((await check.call({ scope: 'mine', limit: 100 })).responseString);
      expect(list.jobs.find((value: any) => value.jobId === created.jobId).tasks.map((value: any) => value.state)).toEqual(['working', 'quiet']);
      const tree = JSON.parse((await check.call({ scope: 'mine', view: 'tree', limit: 100 })).responseString);
      expect(tree.tasks.filter((value: any) => value.ref.startsWith(`${ created.jobId }#`)).map((value: any) => value.state)).toEqual(['working', 'quiet']);

      const rollup = new AgentTeamRollupProjector(() => Date.now()).project(fleet);
      expect(rollup.get(`${ created.jobId }#0`)?.states ?? {}).toEqual({});
      const directory = await new SubagentDirectoryBuilder(provider.fleet, new AgentTeamRollupProjector(() => Date.now()), () => Date.now()).build(root);
      expect(directory).toContain('active-worker · hidden · working');
      expect(directory).toContain('quiet-sibling · hidden · quiet');

      const cloud = await new CloudAgentStateProjection(new AgentStateProjector(provider.states, {
        latest: async(jobId, taskIndex) => (await provider.messaging.telemetryForJob(jobId))[taskIndex]?.latestCheckin ?? null,
      }, Date.now, {}, provider.activity)).build('test-device');
      const cloudRows = cloud.filter(value => value.jobId === created.jobId);
      expect(cloudRows.map(value => value.state)).toEqual(['working', 'quiet']);
      expect(Date.parse(cloudRows[0].lastActivityAt)).toBeGreaterThanOrEqual(stamp);
      expect(Date.parse(cloudRows[1].lastActivityAt)).toBe(startedAt);
    } finally {
      RunActivity.end(activityKey);
    }
  });

  it('projects a real manager team tree and clears its unprocessed rollup after task delivery', async() => {
    // risk: durable worker results are lost or attributed to a sibling manager
    const stamp = Date.now();
    const root = `rollup-root-${ stamp }`;
    const manager = await registry.createJob([
      { agentId: 'manager-a', label: 'manager-a', prompt: 'own', status: 'running', threadId: `rollup-manager-a-${ stamp }` },
      { agentId: 'manager-b', label: 'manager-b', prompt: 'own', status: 'running', threadId: `rollup-manager-b-${ stamp }` },
    ], 'sulla-desktop', root);
    const parentIdentity = new SpawnParentIdentityResolver();
    const workerIdentity = parentIdentity.resolve({ subAgentDepth: 1, delegatedJobId: manager.jobId,
      delegatedTaskIndex: 0, threadId: `rollup-manager-a-${ stamp }` })!;
    const worker = await registry.createJob([
      { agentId: 'worker', label: 'worker', prompt: 'work', status: 'running', threadId: `rollup-worker-${ stamp }` },
    ], 'coding-manager', `rollup-manager-a-${ stamp }`, { parentIdentity: workerIdentity });
    await messaging.AgentJobMessagingModel.appendCheckin(`rollup-worker-${ stamp }`, { step: 'blocked', summary: 'waiting', blockers: ['dependency'] });
    const grandchildIdentity = parentIdentity.resolve({ subAgentDepth: 2, delegatedJobId: worker.jobId,
      delegatedTaskIndex: 0, threadId: `rollup-worker-${ stamp }` })!;
    const grandchild = await registry.createJob([
      { agentId: 'grandchild', label: 'grandchild', prompt: 'work', status: 'running', threadId: `rollup-grandchild-${ stamp }` },
    ], 'codex-sol-worker', `rollup-worker-${ stamp }`, { parentIdentity: grandchildIdentity });
    await registry.recordTaskCompletion(grandchild.jobId, 0, { label: 'grandchild', status: 'completed', output: 'done', threadId: `rollup-grandchild-${ stamp }` });

    const { agentJobProvider } = await import('../../../app/Providers/AgentJobServiceProvider');
    const { AgentTeamRollupProjector } = await import('../../../app/Services/AgentTeamRollupProjector');
    const snapshot = await agentJobProvider.fleet.list({ scope: 'mine', callerThreadId: root, limit: 100 });
    const rollups = new AgentTeamRollupProjector(() => Date.now()).project(snapshot);
    expect(rollups.get(`${ manager.jobId }#0`)).toMatchObject({ states: { blocked: 1, done: 1 }, openBlockers: 1, unprocessedResults: 1, workerCount: 2 });
    expect(rollups.has(`${ manager.jobId }#1`)).toBe(false);

    const check = new CheckAgentJobsHarness();
    check.setState({ metadata: { threadId: root } });
    const tree = JSON.parse((await check.call({ scope: 'mine', view: 'tree', limit: 100 })).responseString);
    expect(tree.tasks.map((line: any) => line.ref)).toEqual(expect.arrayContaining([`${ manager.jobId }#0`, `${ worker.jobId }#0`, `${ grandchild.jobId }#0`]));
    expect(tree.tasks.every((line: any) => Buffer.byteLength(JSON.stringify(line), 'utf8') <= 400)).toBe(true);

    await registry.markTaskCompletionDelivered(grandchild.jobId, 0);
    const fresh = await agentJobProvider.fleet.list({ scope: 'mine', callerThreadId: root, limit: 100 });
    expect(new AgentTeamRollupProjector(() => Date.now()).project(fresh).get(`${ manager.jobId }#0`)?.unprocessedResults).toBe(0);
  });

  it('serializes stop attribution in list and detail after a repository reload', async() => {
    // risk: audit attribution disappears from supervision after the process cache is cold.
    const job = await registry.createJob([{ agentId: 'worker', label: 'stopped', prompt: 'work', status: 'running', threadId: `stop-reload-${ Date.now() }` }]);
    await registry.stopJobCascade(job.jobId, StopPrincipal.human(), 'operator requested');
    const { agentJobProvider } = await import('../../../app/Providers/AgentJobServiceProvider');
    agentJobProvider.runtime.evictSettledTerminalJobs(0);

    const check = new CheckAgentJobsHarness();
    const detail = JSON.parse((await check.call({ jobId: job.jobId })).responseString!);
    const list = JSON.parse((await check.call({ scope: 'all', includeFinished: true, limit: 100 })).responseString!);
    const listed = list.jobs.find((item: { jobId: string }) => item.jobId === job.jobId);
    expect(detail).toMatchObject({ stoppedBy: 'human', stopReason: 'operator requested' });
    expect(listed).toMatchObject({ stoppedBy: 'human', stopReason: 'operator requested' });
  });

  it('excludes dismissed jobs from global list reads', async() => {
    // risk: dismissed work resurfaces in the global agent directory
    const job = await registry.createJob([
      { agentId: 'worker', label: 'dismissed', prompt: 'work', status: 'completed' },
    ], 'parent', 'dismissed-parent');
    await registry.completeJob(job.jobId, [{ label: 'dismissed', status: 'completed', output: 'done', threadId: '' }]);
    expect(await registry.dismissJobTask(job.jobId, 'dismissed-parent', 0)).toBe(true);
    expect((await registry.getJobsForList(100, true)).map(item => item.jobId)).not.toContain(job.jobId);
  });

  it('BL-043 bounds terminal history while retaining every active job', async() => {
    const now = Date.now();
    const jobs = Array.from({ length: 2_000 }, (_, index) => ({
      jobId: `finished-${ index }`, status: 'completed' as const, createdAt: now + index, finishedAt: now + index,
      taskCount: 0, results: [], tasks: [],
    }));
    jobs.push({ ...jobs[0], jobId: 'active', status: 'running', finishedAt: null });
    const listed = registry.boundJobList(jobs, 25, true);
    expect(listed).toHaveLength(26);
    expect(listed.some(job => job.jobId === 'active')).toBe(true);
    expect(listed.filter(job => job.status !== 'running')).toHaveLength(25);
  });
  it('renames installed built-ins twice without changing parked jobs, settings ownership or custom agents', async() => {
    const { postgresClient } = await import('../../../database/PostgresClient');
    const { up } = await import('../../../database/migrations/0174_builtin_agent_identities');
    const { AgentDefinitionModel } = await import('../../../database/models/AgentDefinitionModel');

    await database.query(`INSERT INTO agent_definitions (id, slug, name, is_builtin, prompt_content, can_call, enabled)
      VALUES ('quick-row','codex-luna-worker','Codex LUNA Worker',true,'Custom instructions',ARRAY['opus-worker'],false),
        ('advisor-row','opus-worker','Edited Advisor name',true,'User prompt',ARRAY[]::text[],true),
        ('old-builder','codex-sol-worker','Codex SOL Worker',true,'Built-in',ARRAY[]::text[],true),
        ('my-builder','builder','My Builder',false,'Custom builder prompt',ARRAY[]::text[],true)`);
    await database.query("INSERT INTO agent_builtin_seed_ledger (slug) VALUES ('haiku-worker')");
    const binding = { agentId: 'quick-row', revision: 2, candidates: [{ provider: 'codex', model: 'saved-model', effort: 'low' }] };
    await database.query("INSERT INTO sulla_settings (property,value) VALUES ('modelRouting',$1),('productOwnerWorkflow.qa.implementation',$2)",
      [JSON.stringify({ workerBindings: { 'codex-luna-worker': binding } }), JSON.stringify({ agentSlug: 'codex-luna-worker', agentId: 'quick-row', revision: 'saved-revision' })]);
    const created = await registry.createJob([{ agentId: 'codex-luna-worker', label: 'Parked original', prompt: 'Keep', status: 'queued', threadId: 'alias-parked' }], 'parent', 'alias-root');
    await database.query("UPDATE agent_jobs SET status='parked' WHERE job_id=$1", [created.jobId]);
    const before = await database.query('SELECT * FROM agent_jobs WHERE job_id=$1', [created.jobId]);

    await postgresClient.transaction(up);
    const rows = await database.query('SELECT * FROM agent_definitions ORDER BY id');
    await postgresClient.transaction(up);
    expect(await database.query('SELECT * FROM agent_definitions ORDER BY id')).toEqual(rows);
    expect(await database.query('SELECT * FROM agent_jobs WHERE job_id=$1', [created.jobId])).toEqual(before);
    expect(await AgentDefinitionModel.findBySlug('quick-fixer')).toMatchObject({
      id: 'quick-row', slug: 'quick-fixer', name: 'Quick Fixer', can_call: ['advisor'], enabled: false, prompt_content: 'Custom instructions',
    });
    expect(await AgentDefinitionModel.findBySlug('codex-luna-worker')).toMatchObject({ id: 'quick-row', slug: 'quick-fixer' });
    expect(await AgentDefinitionModel.findBySlug('advisor')).toMatchObject({ name: 'Edited Advisor name', prompt_content: 'User prompt' });
    expect(await AgentDefinitionModel.findBySlug('builder')).toMatchObject({ id: 'my-builder', name: 'My Builder' });
    expect(await AgentDefinitionModel.findBySlug('codex-sol-worker')).toMatchObject({ id: 'old-builder', name: 'Builder' });
    expect(await database.query("SELECT slug FROM agent_builtin_seed_ledger WHERE slug='lookup'")).toEqual([{ slug: 'lookup' }]);
    const settings = await database.query<{ property: string; value: string }>("SELECT property,value FROM sulla_settings WHERE property IN ('modelRouting','productOwnerWorkflow.qa.implementation') ORDER BY property");
    expect(JSON.parse(settings[0].value).workerBindings).toEqual({ 'quick-fixer': binding });
    expect(JSON.parse(settings[1].value)).toEqual({ agentSlug: 'quick-fixer', agentId: 'quick-row', revision: 'saved-revision' });
    await database.query('DELETE FROM agent_jobs WHERE job_id=$1', [created.jobId]);
  });
});
