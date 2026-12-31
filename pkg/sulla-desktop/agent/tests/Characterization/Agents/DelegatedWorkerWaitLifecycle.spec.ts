// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Praxeic Inc.
// SPDX-License-Identifier: GPL-2.0-or-later

import '../../Support/TestHomeEnv';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { TestDatabase } from '../../Support/TestDatabase';
import { SullaSettingsModel } from '../../../database/models/SullaSettingsModel';
import { modelRouter, recommendedState } from '../../../languagemodels/modelRouter';
import { AgentCliSelfCheckError } from '../../../services/AgentContainerCliSelfCheck';
import { ReturnResultWorker } from '../../../tools/agents/return_result';
import { SpawnAgentWorker } from '../../../tools/agents/spawn_agent';
import { AgentWaitRequest } from '../../../services/AgentWaitRequest';
import { StopPrincipal } from '../../../app/ValueObjects/StopPrincipal';
import { TurnOutputCounter } from '../../../services/TurnOutputCounter';

vi.mock('../../../services/ModelProviderService', () => ({
  getModelProviderService: () => ({ isInitialized: () => true, getPrimaryProvider: () => 'anthropic' }),
}));
// Only the container test below launches a container; every other worker here runs in the VM.
const { createAgentContainerLifecycle } = vi.hoisted(() => ({ createAgentContainerLifecycle: vi.fn() }));
vi.mock('../../../services/AgentContainerLauncher', async importOriginal => ({ ...await importOriginal<object>(), createAgentContainerLifecycle }));
vi.mock('electron', () => ({ app: { getPath: () => tmpdir(), getVersion: () => '0.0.0-test', isPackaged: false }, safeStorage: {} }));

const dbDescribe = TestDatabase.available() ? describe : process.env.CI ? describe : describe.skip;

dbDescribe('delegated worker durable wait lifecycle (real Postgres)', () => {
  const database = new TestDatabase();
  let settingsDirectory: string | undefined;
  let registry: typeof import('../../../tools/agents/jobRegistry');
  let GraphRegistry: typeof import('../../../services/GraphRegistry').GraphRegistry;
  let agentDefinitionService: typeof import('../../../services/AgentDefinitionService').agentDefinitionService;
  let lifecycle: typeof import('../../../services/AgentJobLifecycleService').agentJobLifecycle;
  let waits: typeof import('../../../services/AgentWaitServices').agentWaitProvider;

  beforeAll(async() => {
    settingsDirectory = await mkdtemp(join(tmpdir(), 'sulla-delegated-wait-lifecycle-'));
    SullaSettingsModel.setFallbackFilePath(join(settingsDirectory, 'settings.json'));
    await database.initialize();
    process.env.SULLA_DATABASE_URL = database.appUrl();
    process.env.PGOPTIONS = `-csearch_path=${ database.schema },public`;
    process.env.SULLA_DATABASE_POOL_MAX = '1';
    const { postgresClient } = await import('../../../database/PostgresClient');
    await postgresClient.initialize();
    await postgresClient.query(`SET search_path TO "${ database.schema }", public`);
    await database.applyMigrations();
    registry = await import('../../../tools/agents/jobRegistry');
    GraphRegistry = (await import('../../../services/GraphRegistry')).GraphRegistry;
    agentDefinitionService = (await import('../../../services/AgentDefinitionService')).agentDefinitionService;
    lifecycle = (await import('../../../services/AgentJobLifecycleService')).agentJobLifecycle;
    waits = (await import('../../../services/AgentWaitServices')).agentWaitProvider;
  }, 60_000);
  afterAll(async() => {
    await database.dispose();
    if (settingsDirectory) await rm(settingsDirectory, { recursive: true, force: true });
  });
  afterEach(() => vi.restoreAllMocks());

  class SpawnHarness extends SpawnAgentWorker {
    runHarness(input: unknown) {
      this.setState({ metadata: { threadId: `wait-parent-${ Date.now() }`, wsChannel: 'sulla-desktop' } } as any);
      return this.runValidated(input as any);
    }
  }
  class ReturnHarness extends ReturnResultWorker {
    runHarness(threadId: string) { this.setState({ metadata: { threadId } } as any); return this._validatedCall({ result: { ok: true }, summary: 'done' }); }
  }

  const launch = async(execute: (state: any, threadId: string, call: number) => Promise<void>, agent: Record<string, unknown> = {}) => {
    vi.spyOn(agentDefinitionService, 'findBySlug').mockResolvedValue({ slug: 'codex-sol-worker', enabled: true, status: 'production', run_location: 'vm' } as any);
    // Spawn setup reads model routing before executing the scripted graph; keep this legacy fixture independent of persisted user settings.
    vi.spyOn(modelRouter, 'getEditableState').mockResolvedValue(recommendedState());
    let threadId = '';
    let calls = 0;
    const state: any = { metadata: { wsChannel: 'codex-sol-worker', options: {}, agent, cycleComplete: false }, messages: [] };
    const graph = { execute: vi.fn(async() => {
      calls++;
      await execute(state, threadId, calls);
      // A scripted graph response must advance output accounting before marking the cycle complete.
      new TurnOutputCounter(state.metadata).record();
      state.metadata.cycleComplete = true;
      return state;
    }) };
    vi.spyOn(GraphRegistry, 'getOrCreateAgentGraph').mockImplementation((async(_channel: string, id: string) => {
      threadId = id;
      state.metadata.threadId = id;
      return { graph, state };
    }) as any);
    vi.spyOn(GraphRegistry, 'get').mockImplementation((id: string) => id === threadId ? { graph, state } as any : null);
    const response = JSON.parse((await new SpawnHarness().runHarness({
      tasks: [{ agentId: 'codex-sol-worker', label: 'waiter', prompt: 'wait repeatedly', contract: { name: 'wait-result', schema: { type: 'object', required: ['ok'], properties: { ok: { type: 'boolean' } }, additionalProperties: false } } }], async: true,
    })).responseString!);
    return { jobId: response.jobId as string, graph, state, threadId: () => threadId };
  };

  // Story: A delegated worker can complete two long park/wake cycles on one thread without a false missing-contract reminder
  // Asked: 2026-12-14 · Source: multi-domain memory epic lifecycle fix brief
  // Catches: a healthy worker being killed or disconnected after its second long wait
  // Story: A delegated worker can park and wake repeatedly without losing its wait record or turn
  // Asked: 2026-12-10 · Source: ACCEPTANCE-container-lifecycle.md C2-C3 and approved design
  // Catches: a second park being killed as an unreturned task or its durable wait becoming unclaimable
  it('parks and wakes twice on one thread, then completes without a reminder', async() => {
    // risk: a second long wait is mistaken for a missing contract and kills a healthy worker
    const run = await launch(async(state, threadId, call) => {
      if (call <= 2) {
        // This scenario drives the timer wake synchronously. Give the durable
        // wait an already-due clock so repository.claim() exercises the real
        // timer lease instead of depending on host/DB clock drift.
        await waits.parking.park(state.metadata.delegatedJobId, 0, AgentWaitRequest.create(1, `park-${ call }`, new Date(Date.now() - 2_000)));
        state.messages.push({ role: 'assistant', content: `scheduled park ${ call }`, tool_calls: [{ name: 'agents/wait' }] });
        return;
      }
      const result = await new ReturnHarness().runHarness(threadId);
      expect(result.successBoolean).toBe(true);
      state.messages.push({ role: 'assistant', content: 'contract returned' });
    });

    for (let park = 1; park <= 2; park++) {
      await vi.waitFor(async() => expect((await waits.repository.pending(run.jobId, 0))?.reason).toBe(`park-${ park }`), { timeout: 2_000, interval: 10 });
      const pending = await waits.repository.pending(run.jobId, 0);
      expect(pending).not.toBeNull();
      await waits.repository.schedule({ ...pending!, wakeAt: new Date(0) });
      expect(await waits.repository.claim(run.jobId, 0, pending!.waitId)).not.toBeNull();
      lifecycle.wake(run.threadId());
    }
    await vi.waitFor(async() => expect((await registry.getJob(run.jobId))?.status).toBe('completed'), { timeout: 2_000, interval: 10 });
    expect(run.graph.execute).toHaveBeenCalledTimes(3);
    expect(run.state.messages.some((message: any) => String(message.content).includes('Return contract reminder'))).toBe(false);
  });

  it('wakes immediately for a manager message and makes the later timer a no-op', async() => {
    // risk: a manager message racing waiter registration starts a disconnected turn or permits a second timer wake
    const run = await launch(async(state, threadId, call) => {
      if (call === 1) {
        await waits.parking.park(state.metadata.delegatedJobId, 0, AgentWaitRequest.create(14_400, 'message-wait'));
        state.messages.push({ role: 'assistant', content: 'parked for manager', tool_calls: [{ name: 'agents/wait' }] });
        return;
      }
      expect(state.messages.some((message: any) => String(message.content).includes('manager says continue'))).toBe(true);
      await new ReturnHarness().runHarness(threadId);
      state.messages.push({ role: 'assistant', content: 'done after manager message' });
    });
    await vi.waitFor(async() => expect((await waits.repository.pending(run.jobId, 0))?.reason).toBe('message-wait'), { timeout: 2_000, interval: 10 });
    const { BackendGraphWebSocketService } = await import('../../../services/BackendGraphWebSocketService');
    const backend = Object.create(BackendGraphWebSocketService.prototype) as any;
    backend.activeAborts = new Map();
    backend.recoveryAbort = new AbortController();
    const { AgentOrchestratorMessageFormatter } = await import('../../../services/AgentOrchestratorMessageFormatter');
    backend.orchestratorMessageFormatter = new AgentOrchestratorMessageFormatter();
    expect(await backend.wakeParkedAgent('codex-sol-worker', run.threadId(), 'manager says continue', 'codex-sol-worker')).toBe(true);
    await vi.waitFor(async() => expect((await registry.getJob(run.jobId))?.status).toBe('completed'), { timeout: 2_000, interval: 10 });
    expect(await waits.repository.claim(run.jobId, 0)).toBeNull();
    expect(run.graph.execute).toHaveBeenCalledTimes(2);
  });

  it('honours a wait scheduled during the reminder turn', async() => {
    // risk: reminderSent is treated as terminal even though the reminder turn explicitly parked
    const run = await launch(async(state, threadId, call) => {
      if (call === 1) { state.messages.push({ role: 'assistant', content: 'not ready yet' }); return; }
      if (call === 2) {
        await waits.parking.park(state.metadata.delegatedJobId, 0, AgentWaitRequest.create(14_400, 'reminder-wait'));
        state.messages.push({ role: 'assistant', content: 'waiting after reminder', tool_calls: [{ name: 'agents/wait' }] });
        return;
      }
      await new ReturnHarness().runHarness(threadId);
      state.messages.push({ role: 'assistant', content: 'done after reminder wait' });
    });
    await vi.waitFor(async() => expect((await waits.repository.pending(run.jobId, 0))?.reason).toBe('reminder-wait'), { timeout: 2_000, interval: 10 });
    await waits.repository.claim(run.jobId, 0);
    lifecycle.wake(run.threadId());
    await vi.waitFor(async() => expect((await registry.getJob(run.jobId))?.status).toBe('completed'), { timeout: 2_000, interval: 10 });
    expect(run.graph.execute).toHaveBeenCalledTimes(3);
  });

  it('cancels a scheduled wait when the task is stopped and never leaves it claimable', async() => {
    // risk: a stopped task is resurrected by its old timer
    const run = await launch(async(state, threadId) => {
      await waits.parking.park(state.metadata.delegatedJobId, 0, AgentWaitRequest.create(14_400, 'stop-me'));
      state.messages.push({ role: 'assistant', content: 'parked until stopped', tool_calls: [{ name: 'agents/wait' }] });
    });
    await vi.waitFor(async() => expect(await waits.repository.pending(run.jobId, 0)).not.toBeNull(), { timeout: 2_000, interval: 10 });
    registry.abortJob(run.jobId, StopPrincipal.system('DelegatedWorkerWaitLifecycleTest'), 'test stop');
    await vi.waitFor(async() => expect(await waits.repository.pending(run.jobId, 0)).toBeNull(), { timeout: 2_000, interval: 10 });
    expect(await waits.repository.claim(run.jobId, 0)).toBeNull();
  });

  it('sends exactly one reminder, then records the last assistant text in the typed failure', async() => {
    // risk: no-contract failures hide the worker's real last output behind a fabricated provider error
    const run = await launch(async(state, _threadId, call) => {
      state.messages.push({ role: 'assistant', content: call === 1 ? 'first ending' : 'last assistant explanation' });
    });
    await vi.waitFor(async() => expect((await registry.getJob(run.jobId))?.status).toBe('failed'), { timeout: 2_000, interval: 10 });
    const job = await registry.getJob(run.jobId);
    expect(run.graph.execute).toHaveBeenCalledTimes(2);
    expect(run.state.messages.filter((message: any) => String(message.content).includes('Return contract reminder'))).toHaveLength(1);
    expect(job?.tasks[0].completion?.output).toContain('missing_contract_after_reminder');
    expect(job?.tasks[0].completion?.output).toContain('last assistant explanation');
  });

  // Story: a worker whose container CLI is broken shows as blocked to its manager, with the CLI's error, instead of looking busy
  // Asked: 2026-12-30 · Source: Jonathon, agent-container CLI fix brief (acceptance 7)
  // Catches: the failed self-check recorded as a generic error, the CLI text lost, or the agent running anyway
  it('records a failed container CLI self-check as blocked and never runs the agent', async() => {
    const execute = vi.fn(async() => undefined);
    vi.spyOn(modelRouter, 'resolve').mockResolvedValue([{ provider: 'codex', model: 'fixture-model' }] as any);
    createAgentContainerLifecycle.mockRejectedValue(new AgentCliSelfCheckError('No current lease for this tool session'));
    const run = await launch(execute, { runLocation: 'container' });
    await vi.waitFor(async() => expect((await registry.getJob(run.jobId))?.status).not.toBe('running'), { timeout: 5_000, interval: 10 });
    const task = (await registry.getJob(run.jobId))!.tasks[0];
    expect(task.status).toBe('blocked');
    expect(JSON.stringify(await registry.getJob(run.jobId))).toContain('No current lease for this tool session');
    expect(execute).not.toHaveBeenCalled();
  });
});
