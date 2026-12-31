// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Praxeic Inc.
// SPDX-License-Identifier: GPL-2.0-or-later

// The Mac that runs the job hands its already-saved job to the real spawn_agent
// runner. Only the agent turn itself is faked.

import '../../Support/TestHomeEnv';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

import { modelRouter, recommendedState } from '../../../languagemodels/modelRouter';
import { TestDatabase } from '../../Support/TestDatabase';
import { SullaSettingsModel } from '../../../database/models/SullaSettingsModel';
import { toolDecisionPort } from '../../../tools/toolDecisionPort';
import { StopPrincipal } from '../../../app/ValueObjects/StopPrincipal';

vi.mock('@pkg/main/SleepPreventionService', () => ({ acquireChatActivity: vi.fn(), releaseChatActivity: vi.fn() }));
vi.mock('electron', () => ({ app: { getPath: () => tmpdir(), getVersion: () => '0.0.0-test', isPackaged: false }, safeStorage: {} }));
vi.mock('../../../services/ModelProviderService', () => ({
  getModelProviderService: () => ({ isInitialized: () => true, getPrimaryProvider: () => 'anthropic' }),
}));

const dbDescribe = TestDatabase.available() ? describe : process.env.CI ? describe : describe.skip;

dbDescribe('launching a job saved for another Mac\'s parent', () => {
  const database = new TestDatabase();
  let settingsDirectory: string | undefined;
  let registry: typeof import('../../../tools/agents/jobRegistry');
  let service: typeof import('../../../app/Providers/AgentJobServiceProvider').agentJobProvider.service;
  let launch: (jobId: string, parentThreadId: string) => Promise<void>;
  let turns: { prompt: string }[];

  const parentThreadId = 'remote-parent:mac-parent:parent-job:0';

  beforeAll(async() => {
    vi.spyOn(toolDecisionPort.resolve(), 'requiresApproval').mockResolvedValue(false);
    settingsDirectory = await mkdtemp(join(tmpdir(), 'sulla-remote-launch-'));
    SullaSettingsModel.setFallbackFilePath(join(settingsDirectory, 'settings.json'));
    vi.spyOn(modelRouter, 'getEditableState').mockResolvedValue(recommendedState());
    await database.initialize();
    process.env.SULLA_DATABASE_URL = database.appUrl();
    process.env.PGOPTIONS = `-csearch_path=${ database.schema },public`;
    process.env.SULLA_DATABASE_POOL_MAX = '1';
    const { postgresClient } = await import('../../../database/PostgresClient');
    await postgresClient.initialize();
    await postgresClient.query(`SET search_path TO "${ database.schema }", public`);
    await database.applyMigrations();
    registry = await import('../../../tools/agents/jobRegistry');
    service = (await import('../../../app/Providers/AgentJobServiceProvider')).agentJobProvider.service;
    const { agentDefinitionService } = await import('../../../services/AgentDefinitionService');
    vi.spyOn(agentDefinitionService, 'findBySlug').mockResolvedValue({
      id: 'worker-definition', slug: 'codex-sol-worker', name: 'Codex SOL Worker', enabled: true, status: 'active', run_location: 'vm',
    } as any);
    const { HiddenAgentTaskRunner } = await import('../../../services/HiddenAgentTaskRunner');
    vi.spyOn(HiddenAgentTaskRunner.prototype, 'run').mockImplementation(async(input: any) => {
      turns.push({ prompt: input.task.prompt });
      return { status: 'completed', label: input.task.label, output: 'synthetic done', threadId: input.threadId };
    });
    const { SpawnAgentRemoteLaunchDelegate } = await import('../../../app/Services/remoteJobs/SpawnAgentRemoteLaunchDelegate');
    const { HiddenTaskRemoteLaunchAdapter } = await import('../../../app/Services/remoteJobs/HiddenTaskRemoteLaunchAdapter');
    const { SpawnAgentWorker } = await import('../../../tools/agents/spawn_agent');
    const adapter = new HiddenTaskRemoteLaunchAdapter(new SpawnAgentRemoteLaunchDelegate({ create: () => new SpawnAgentWorker() }));
    launch = async(jobId, thread) => {
      const job = (await registry.getJob(jobId))!;
      const task = job.tasks[0];
      await adapter.launch({
        job, taskIndex: 0, threadId: task.threadId!, parentThreadId: thread, parentDepth: 0,
        task: { taskIndex: 0, agentId: task.agentId, label: task.label, prompt: task.prompt },
      });
    };
  }, 60_000);

  afterAll(async() => {
    await database.dispose();
    if (settingsDirectory) await rm(settingsDirectory, { recursive: true, force: true });
  });

  const save = (requestId: string) => registry.createJob([{
    agentId: 'codex-sol-worker', label: requestId, prompt: `synthetic brief ${ requestId }`, status: 'queued',
    threadId: `remote-agent-${ requestId }-0`, inputProducerId: `remote-job-spawn:${ requestId }`, visibility: 'hidden', depth: 1,
  }], 'remote', parentThreadId, { visibility: 'hidden', parentAgentId: 'remote:mac-parent' });

  const jobCount = async() => Number((await database.query('SELECT count(*) AS n FROM agent_jobs'))[0].n);

  // Story: A sub-agent sent to the iMac actually runs there, as the job the parent was told about
  // Asked: 2026-12-30 · Source: FEATURE-mac-to-mac.md, acceptance AC8
  // Catches: the launch being refused, or running under a second job the parent never hears from
  it('runs the saved job once, without creating a second job', async() => {
    turns = [];
    const job = await save('req-run');
    await service.claimQueuedRemoteTaskLaunch(job.jobId, 0, Date.now());
    service.ensureTaskAbortSignal(job.jobId, 0);
    const before = await jobCount();

    await launch(job.jobId, parentThreadId);

    await vi.waitFor(async() => expect((await registry.getJob(job.jobId))!.status).toBe('completed'), { timeout: 10_000 });
    expect(turns).toEqual([{ prompt: 'synthetic brief req-run' }]);
    expect(await jobCount()).toBe(before);
  });

  // Story: A job stopped before it started on the iMac never runs
  // Asked: 2026-12-30 · Source: FEATURE-mac-to-mac.md, acceptance AC11
  // Catches: a stopped job being claimed or launched anyway
  it('cannot claim or launch a job that was stopped first', async() => {
    turns = [];
    const job = await save('req-stopped');
    await service.stopJobTask(job.jobId, 0, StopPrincipal.system('synthetic-stop'), 'test');

    expect(await service.claimQueuedRemoteTaskLaunch(job.jobId, 0, Date.now())).toBeUndefined();
    await expect(launch(job.jobId, parentThreadId)).rejects.toThrow();
    expect(turns).toEqual([]);
  });
});
