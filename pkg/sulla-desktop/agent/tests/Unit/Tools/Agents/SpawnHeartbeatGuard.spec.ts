// SPDX-License-Identifier: GPL-2.0-or-later
import '../../../Support/TestHomeEnv';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { toolDecisionPort } from '@pkg/agent/tools/toolDecisionPort';
import { agentToolManifests } from '@pkg/agent/tools/agents/manifests';
import { SpawnAgentWorker } from '@pkg/agent/tools/agents/spawn_agent';

const f = vi.hoisted(() => ({
  create: vi.fn(async(tasks: any[]) => ({ jobId: 'job', tasks })),
  reject: vi.fn(async(_delegation: unknown, _reason: string) => undefined),
}));
vi.mock('electron', () => ({ app: { getPath: () => '/tmp', getVersion: () => 'test', isPackaged: false }, safeStorage: {} }));
vi.mock('@pkg/agent/services/AgentDefinitionService', () => ({ agentDefinitionService: {
  findBySlug: async(slug: string) => ['heartbeat', 'luna'].includes(slug) ? { id: `${ slug }-id`, slug } : null,
} }));
vi.mock('@pkg/agent/services/AgentLaunchPauseService', () => ({ agentLaunchPauseService: { isPaused: () => Promise.resolve(false) } }));
vi.mock('@pkg/agent/app/Providers/AgentJobServiceProvider', () => ({ agentJobProvider: {
  service: new Proxy({}, { get: (_target, key) => key === 'createJob' ? f.create : async() => 0 }),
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
// The refusal is recorded in the delegation log; keep that write off the database in this unit spec.
vi.mock('@pkg/agent/database/models/AgentDelegationModel', async(importOriginal) => ({ ...await importOriginal<object>(), safeRejectDelegation: f.reject }));
vi.mock('@pkg/agent/tools/agents/jobRegistry', async(importOriginal) => ({ ...await importOriginal<object>(), createJob: f.create }));
vi.mock('@pkg/agent/services/WorkerModelRouting', async(importOriginal) => {
  const { workerModelRouting } = await importOriginal<typeof import('@pkg/agent/services/WorkerModelRouting')>();
  return { installWorkerRoute: vi.fn(), workerModelRouting: {
    explicitTierRoute: workerModelRouting.explicitTierRoute.bind(workerModelRouting),
    newRoute: vi.fn(async() => undefined), subscriptionConnections: vi.fn(async() => ({})),
  } };
});

function harness(wsChannel = 'coding-manager') {
  vi.spyOn(toolDecisionPort.resolve(), 'requiresApproval').mockResolvedValue(false);
  const worker = new SpawnAgentWorker(); worker.name = 'spawn_agent';
  worker.setState({ metadata: { subAgentDepth: 0, wsChannel } } as any);
  worker.schemaDef = agentToolManifests.find(m => m.name === 'spawn_agent')!.schemaDef!;
  const launch = vi.spyOn(worker as any, 'launchHidden').mockResolvedValue({ successBoolean: true, responseString: 'accepted', result: {} });
  return { worker, launch };
}
afterEach(() => { vi.restoreAllMocks(); f.reject.mockClear() });

// Story: No agent can spawn a second Heartbeat; Heartbeat stays a singleton reached only via <channel:heartbeat>
// Asked: 2026-12-23 · Source: Jonathon via PO brief (Heartbeat is a singleton)
// Catches: spawn_agent launching an additional Heartbeat instance by agentId or agentName
describe('spawn_agent refuses to spawn Heartbeat', () => {
  for (const field of ['agentId', 'agentName'] as const) {
    it(`rejects ${ field }: heartbeat and launches nothing`, async() => {
      const { worker, launch } = harness();
      const result = await worker.call({ tasks: [{ prompt: 'synthetic work', [field]: 'heartbeat' }] });
      expect(result.success).toBe(false);
      expect(JSON.stringify(result)).toContain('channel:heartbeat');
      expect(launch).not.toHaveBeenCalled();
      expect(f.reject).toHaveBeenCalledWith(expect.objectContaining({ childAgentId: 'heartbeat' }), expect.stringContaining('channel:heartbeat'));
    });
  }

  it('rejects a batch when any one task targets Heartbeat', async() => {
    const { worker, launch } = harness();
    const result = await worker.call({ tasks: [{ prompt: 'a', agentId: 'luna' }, { prompt: 'b', agentId: 'heartbeat' }] });
    expect(result.success).toBe(false);
    expect(launch).not.toHaveBeenCalled();
  });

  it('still launches other agents', async() => {
    const { worker, launch } = harness();
    const result = await worker.call({ tasks: [{ prompt: 'synthetic work', agentId: 'luna' }] });
    expect(result.success, JSON.stringify(result)).toBe(true);
    expect(launch).toHaveBeenCalledTimes(1);
  });

  it('a task with no agentId spawned from a Heartbeat parent is still allowed', async() => {
    const { worker, launch } = harness('heartbeat');
    const result = await worker.call({ tasks: [{ prompt: 'synthetic work' }] });
    expect(result.success, JSON.stringify(result)).toBe(true);
    expect(launch).toHaveBeenCalledTimes(1);
  });
});
