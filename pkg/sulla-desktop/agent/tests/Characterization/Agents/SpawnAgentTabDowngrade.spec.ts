// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import '../../Support/TestHomeEnv';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { modelRouter, recommendedState } from '../../../languagemodels/modelRouter';
import { TestDatabase } from '../../Support/TestDatabase';
import { SullaSettingsModel } from '../../../database/models/SullaSettingsModel';
import { SpawnAgentWorker } from '../../../tools/agents/spawn_agent';
import { toolDecisionPort } from '../../../tools/toolDecisionPort';

vi.mock('electron', () => ({ app: { getPath: () => tmpdir(), getVersion: () => '0.0.0-test', isPackaged: false }, safeStorage: {} }));
vi.mock('../../../services/ModelProviderService', () => ({
  getModelProviderService: () => ({ isInitialized: () => true, getPrimaryProvider: () => 'anthropic' }),
}));

const dbDescribe = TestDatabase.available() ? describe : process.env.CI ? describe : describe.skip;

dbDescribe('spawn_agent records a tab downgrade instead of hiding it (real tool and repository)', () => {
  const database = new TestDatabase();
  let settingsDirectory: string | undefined;
  let registry: typeof import('../../../tools/agents/jobRegistry');

  // The code-only kill switch is set off explicitly: tabs are on by default, and this spec covers the off path.
  class SpawnHarness extends SpawnAgentWorker {
    name = 'spawn_agent';
    constructor() { super(); this.allowVisibleTabs = false; }
    schemaDef: any = {
      tasks: { type: 'array', items: { type: 'any' } },
      async: { type: 'boolean', optional: true },
      parallel: { type: 'boolean', optional: true },
    };

    run(parentThreadId: string, input: unknown) {
      this.setState({ metadata: { threadId: parentThreadId, wsChannel: 'coding-manager', routedAgentId: 'coding-manager' } } as any);
      return this.call(input);
    }
  }

  beforeAll(async() => {
    vi.spyOn(toolDecisionPort.resolve(), 'requiresApproval').mockResolvedValue(false);
    settingsDirectory = await mkdtemp(join(tmpdir(), 'sulla-spawn-qa-'));
    SullaSettingsModel.setFallbackFilePath(join(settingsDirectory, 'settings.json'));
    // This legacy-launch fixture has no owner-configured worker bindings.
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
    const { agentDefinitionService } = await import('../../../services/AgentDefinitionService');
    // Echo the requested slug so a slug-keyed worker mapping (coding-manager below) resolves to this definition.
    vi.spyOn(agentDefinitionService, 'findBySlug').mockImplementation(async(slug: string) => ({
      id: 'worker-definition', slug, name: `Fixture ${ slug }`, enabled: true, status: 'active', run_location: 'vm',
    } as any));
  }, 60_000);

  afterAll(async() => {
    await database.dispose();
    if (settingsDirectory) await rm(settingsDirectory, { recursive: true, force: true });
  });

  it('downgrades a tab request to hidden with tab_launch_disabled on the response and the stored task', async() => {
    const parent = `downgrade-${ Date.now() }`; // risk: silent downgrade hides why a visible tab did not open
    const response = await new SpawnHarness().run(parent, {
      tasks: [{ agentId: 'codex-sol-worker', label: 'downgraded-tab', prompt: 'do the work', visibility: 'tab' }],
    });

    expect(response.result, JSON.stringify(response)).toMatchObject({
      taskVisibility: [{ index: 0, visibility: 'hidden', requestedVisibility: 'tab', downgradeReason: 'tab_launch_disabled' }],
    });

    const jobId = (response.result as { jobId: string }).jobId;
    const stored = await registry.getJob(jobId);
    expect(stored?.tasks[0]).toMatchObject({
      visibility: 'hidden', requestedVisibility: 'tab', downgradeReason: 'tab_launch_disabled',
    });
  });

  it('keeps a plain hidden spawn free of downgrade fields', async() => {
    const parent = `plain-${ Date.now() }`; // risk: false downgrade record on normal background work
    const response = await new SpawnHarness().run(parent, {
      tasks: [{ agentId: 'codex-sol-worker', label: 'plain-hidden', prompt: 'do the work' }],
    });

    expect(response.result, JSON.stringify(response)).toMatchObject({ taskVisibility: [{ index: 0, visibility: 'hidden' }] });
    expect((response.result as { taskVisibility: Record<string, unknown>[] }).taskVisibility[0]).not.toHaveProperty('downgradeReason');
    const stored = await registry.getJob((response.result as { jobId: string }).jobId);
    expect(stored?.tasks[0]?.requestedVisibility).toBeUndefined();
  });
  it('snapshots the named worker mapping instead of a stale caller model and effort', async() => {
    const route = { agentId: 'worker-definition', revision: 2, editToken: 'fixture-owner-edit', connections: { codex: 'fixture-subscription' }, candidates: [{ provider: 'codex', model: 'gpt-6-luna', effort: 'max' }] };
    vi.mocked(modelRouter.getEditableState).mockResolvedValue({ ...recommendedState(), workerBindings: { 'coding-manager': route } });
    vi.spyOn(modelRouter, 'workerLaunchCandidates').mockImplementation(rows => Promise.resolve(rows));
    const response = await new SpawnHarness().run(`mapped-${ Date.now() }`, { tasks: [{ agentId: 'coding-manager', label: 'mapped-worker', prompt: 'do the work' }] });
    expect(response.success, JSON.stringify(response)).toBe(true);
    const stored = await registry.getJob((response.result as { jobId: string }).jobId);
    expect(stored?.tasks[0]).toMatchObject({ agentId: 'coding-manager', workerModelRoute: { ...route, slug: 'coding-manager', version: 1, selected: 0 } });
    route.candidates[0].effort = 'high';
    expect((await registry.getJob(stored!.jobId))?.tasks[0].workerModelRoute?.candidates[0].effort).toBe('max');
  });
});
