// SPDX-License-Identifier: GPL-2.0-or-later
import '../../Support/TestHomeEnv';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { agentToolManifests } from '@pkg/agent/tools/agents/manifests';
import { SpawnAgentWorker } from '@pkg/agent/tools/agents/spawn_agent';
import { toolDecisionPort } from '@pkg/agent/tools/toolDecisionPort';

vi.mock('electron', () => ({ app: { getPath: () => '/tmp', getVersion: () => 'test', isPackaged: false }, safeStorage: {} }));
vi.mock('@pkg/agent/services/AgentDefinitionService', () => ({ agentDefinitionService: {
  findBySlug: async(slug: string) => slug === 'luna' ? { id: 'luna-id', slug } : null,
} }));
vi.mock('@pkg/agent/services/AgentLaunchPauseService', () => ({ agentLaunchPauseService: { isPaused: () => Promise.resolve(false) } }));
vi.mock('@pkg/agent/app/Providers/AgentJobServiceProvider', () => ({ agentJobProvider: {
  service: new Proxy({}, { get: () => async() => 0 }),
  states: { onJobChange: () => () => undefined },
  workSleepPrevention: { taskRunnerStarted: vi.fn(), taskRunnerEnded: vi.fn() },
} }));
vi.mock('@pkg/agent/services/GraphRegistry', () => ({ GraphRegistry: {} }));
vi.mock('@pkg/agent/languagemodels/modelRouter', () => ({ modelRouter: {
  resolve: async() => [{ provider: 'codex', model: 'gpt-6-luna' }], getEditableState: async() => ({ workerBindings: {}, neverUse: [] }),
  providerInfo: async() => [{ id: 'codex', connected: true, models: [{ id: 'gpt-6-luna' }] }],
} }));
vi.mock('@pkg/agent/services/IntegrationService', () => ({ getIntegrationService: () => ({ getActiveAccountId: async() => 'approved' }) }));
vi.mock('@pkg/backend/providerCliUpdates', () => ({ captureProviderCliSnapshot: async() => undefined }));
vi.mock('@pkg/agent/services/WorkerModelRouting', async(importOriginal) => {
  const { workerModelRouting } = await importOriginal<typeof import('@pkg/agent/services/WorkerModelRouting')>();
  return { installWorkerRoute: vi.fn(), workerModelRouting: {
    explicitTierRoute: workerModelRouting.explicitTierRoute.bind(workerModelRouting),
    newRoute: vi.fn(async() => undefined), subscriptionConnections: vi.fn(async() => ({})),
  } };
});

function harness() {
  vi.spyOn(toolDecisionPort.resolve(), 'requiresApproval').mockResolvedValue(false);
  const worker = new SpawnAgentWorker(); worker.name = 'spawn_agent';
  worker.setState({ metadata: { subAgentDepth: 0, wsChannel: 'coding-manager' } } as any);
  worker.schemaDef = agentToolManifests.find(m => m.name === 'spawn_agent')!.schemaDef!;
  const launch = vi.spyOn(worker as any, 'launchHidden').mockResolvedValue({ successBoolean: true, responseString: 'accepted', result: {} });
  return { worker, launch };
}
afterEach(() => vi.restoreAllMocks());

describe('spawn_agent "sandboxed" override', () => {
  // Story: A single spawn can force an agent into its own container (sandboxed:true) or the shared workspace (sandboxed:false)
  // Asked: 2026-12-23 · Source: Jonathon, shared-workspaces BRIEF.md (Change 1, 9:08 PM)
  // Catches: spawn_agent rejecting a valid override, dropping it before launch, or inventing one when none was given
  it.each([true, false])('passes sandboxed:%s through to the launch', async(sandboxed) => {
    const { worker, launch } = harness();
    const result: any = await worker.call({ tasks: [{ prompt: 'synthetic work', agentId: 'luna', sandboxed }] });
    expect(result.success, JSON.stringify(result)).toBe(true);
    expect((launch.mock.calls[0][0] as any[])[0].sandboxed).toBe(sandboxed);
  });

  it('leaves the override unset when the spawn does not give one', async() => {
    const { worker, launch } = harness();
    const result: any = await worker.call({ tasks: [{ prompt: 'synthetic work', agentId: 'luna' }] });
    expect(result.success, JSON.stringify(result)).toBe(true);
    expect((launch.mock.calls[0][0] as any[])[0].sandboxed).toBeUndefined();
  });

  it('refuses a non-boolean value and launches nothing', async() => {
    const { worker, launch } = harness();
    const result: any = await worker.call({ tasks: [{ prompt: 'synthetic work', agentId: 'luna', sandboxed: 'yes' }] });
    expect(result.success).toBe(false);
    expect(launch).not.toHaveBeenCalled();
  });
});
