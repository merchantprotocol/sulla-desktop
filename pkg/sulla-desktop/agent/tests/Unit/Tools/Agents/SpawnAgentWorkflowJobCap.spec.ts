// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import '../../../Support/TestHomeEnv';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { agentToolManifests } from '@pkg/agent/tools/agents/manifests';
import { HiddenAgentTaskRunner } from '@pkg/agent/services/HiddenAgentTaskRunner';
import { SpawnAgentWorker } from '@pkg/agent/tools/agents/spawn_agent';
import { toolDecisionPort } from '@pkg/agent/tools/toolDecisionPort';

const { readPolicy, createJob } = vi.hoisted(() => ({
  readPolicy: vi.fn(async() => ({ machine: { max_concurrent_workers: 1 } })),
  createJob:  vi.fn(async(tasks: any[]) => ({ jobId: 'synthetic-job', tasks, status: 'running' })),
}));

vi.mock('electron', () => ({ app: { getPath: () => '/tmp', getVersion: () => 'test', isPackaged: false }, safeStorage: {} }));
vi.mock('@pkg/agent/services/AgentLaunchPauseService', () => ({ agentLaunchPauseService: { isPaused: () => Promise.resolve(false) } }));
vi.mock('@pkg/agent/services/BudgetPolicyService', () => ({ budgetPolicyService: { read: readPolicy } }));
vi.mock('@pkg/agent/app/Providers/AgentJobServiceProvider', () => ({ agentJobProvider: {
  service:            new Proxy({}, { get: (_target, key) => key === 'createJob' ? createJob : async() => 0 }),
  states:             { onJobChange: () => () => undefined },
  workSleepPrevention: { taskRunnerStarted: vi.fn(), taskRunnerEnded: vi.fn() },
} }));
vi.mock('@pkg/agent/tools/agents/jobRegistry', async(importOriginal) => ({
  ...await importOriginal<object>(),
  createJob,
  getJob:                async() => undefined,
  updateJobTask:         async() => undefined,
  getRunningWorkerCount: async() => 0,
}));
vi.mock('@pkg/agent/services/AgentDefinitionService', () => ({ agentDefinitionService: { findBySlug: async() => null } }));
vi.mock('@pkg/agent/languagemodels/modelRouter', () => ({ modelRouter: { resolve: async() => [], getEditableState: async() => ({ workerBindings: {}, neverUse: [] }), providerInfo: async() => [] } }));
vi.mock('@pkg/agent/services/IntegrationService', () => ({ getIntegrationService: () => ({ getActiveAccountId: async() => 'synthetic' }) }));
vi.mock('@pkg/backend/providerCliUpdates', () => ({ captureProviderCliSnapshot: async() => undefined }));
vi.mock('@pkg/agent/services/GraphRegistry', () => ({ GraphRegistry: {} }));
vi.mock('@pkg/agent/services/WorkerModelRouting', () => ({
  installWorkerRoute: vi.fn(),
  workerModelRouting: { newRoute: () => Promise.resolve(undefined) },
}));

describe('spawn_agent workflow-job policy', () => {
  afterEach(() => vi.restoreAllMocks());

  // Story: Jonathon can launch many agents while the workflow-job cap is one so that agent delegation never waits on a workflow setting
  // Asked: 2026-12-10 · Source: ACCEPTANCE-workflow-job-cap.md W2
  // Catches: max_concurrent_workers rejecting, truncating, or queuing hidden agent tasks
  it('admits every hidden task when max_concurrent_workers is one', async() => {
    vi.spyOn(toolDecisionPort, 'resolve').mockReturnValue({ requiresApproval: async() => false } as any);
    const worker = new SpawnAgentWorker();
    worker.name = 'spawn_agent';
    worker.schemaDef = agentToolManifests.find(manifest => manifest.name === 'spawn_agent')!.schemaDef!;
    worker.setState({ metadata: { subAgentDepth: 0, wsChannel: 'synthetic', threadId: 'parent-thread' } } as any);
    const started: number[] = [];
    vi.spyOn(HiddenAgentTaskRunner.prototype, 'run').mockImplementation(async input => {
      started.push(input.taskIndex);
      return await new Promise(() => {});
    });
    const tasks = Array.from({ length: 10 }, (_, index) => ({ prompt: `synthetic task ${ index }`, visibility: 'hidden' as const }));

    const response = await worker.call({ tasks, parallel: true, async: true });

    expect(response.success, JSON.stringify(response)).toBe(true);
    await vi.waitFor(() => expect(started).toHaveLength(10));
    expect(started.sort((a, b) => a - b)).toEqual(Array.from({ length: 10 }, (_, index) => index));
  });
});
