// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import '../../Support/TestHomeEnv';

import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { TestDatabase } from '../../Support/TestDatabase';
import { SullaSettingsModel } from '../../../database/models/SullaSettingsModel';
import { modelRouter, recommendedState } from '../../../languagemodels/modelRouter';
import { ChatRunLoopGuard } from '../../../services/ChatRunLoopGuard';
import { TurnOutputCounter } from '../../../services/TurnOutputCounter';
import { ReturnResultWorker } from '../../../tools/agents/return_result';
import { SpawnAgentWorker } from '../../../tools/agents/spawn_agent';
import type { AgentInboxEntry } from '../../../services/AgentInbox';

vi.mock('../../../services/AgentExecutionReadiness', async(importOriginal) => ({
  ...await importOriginal<typeof import('../../../services/AgentExecutionReadiness')>(),
  waitForAutomaticAgentExecution: async() => {},
}));

vi.mock('../../../../main/SleepPreventionService', () => ({ acquireChatActivity: () => {}, releaseChatActivity: () => {} }));

// dispatchToAgent bails out before any of this if the model provider looks
// uninitialized (it waits up to 60s on the real service). This suite's fix
// must never reach dispatchToAgent at all, but stub the provider anyway so a
// regression that does fall through to it fails fast instead of hanging.
vi.mock('../../../services/ModelProviderService', () => ({
  getModelProviderService: () => ({ isInitialized: () => true, getPrimaryProvider: () => 'anthropic' }),
}));

// GraphRegistry pulls in the real tool catalog (`../tools/manifests`), which
// transitively imports AgentContainerLauncher.ts's top-level `import Electron
// from 'electron'`. Outside the Electron runtime that throws ("Electron
// failed to install correctly") the moment the module loads, matching the
// convention backgroundHandoff.spec.ts already uses.
vi.mock('electron', () => ({ app: { getPath: () => tmpdir(), getVersion: () => '0.0.0-test', isPackaged: false }, safeStorage: {} }));

const dbDescribe = TestDatabase.available() ? describe : process.env.CI ? describe : describe.skip;

dbDescribe('a parked manager wakes itself through its own in-process loop (real Postgres)', () => {
  const database = new TestDatabase();
  let settingsDirectory: string | undefined;
  let registry: typeof import('../../../tools/agents/jobRegistry');
  let jobDelivery: typeof import('../../../tools/agents/jobDelivery');
  let inbox: typeof import('../../../services/AgentCompletionInbox');
  let agentJobLifecycle: typeof import('../../../services/AgentJobLifecycleService').agentJobLifecycle;
  let GraphRegistry: typeof import('../../../services/GraphRegistry').GraphRegistry;
  let agentDefinitionService: typeof import('../../../services/AgentDefinitionService').agentDefinitionService;
  let BackendGraphWebSocketService: typeof import('../../../services/BackendGraphWebSocketService').BackendGraphWebSocketService;

  beforeAll(async() => {
    // Spawn setup reads model routing through the settings model; outside the
    // app it has no installation file, so give it an isolated one.
    settingsDirectory = await mkdtemp(join(tmpdir(), 'sulla-parked-manager-wake-'));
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
    jobDelivery = await import('../../../tools/agents/jobDelivery');
    inbox = await import('../../../services/AgentCompletionInbox');
    agentJobLifecycle = (await import('../../../services/AgentJobLifecycleService')).agentJobLifecycle;
    GraphRegistry = (await import('../../../services/GraphRegistry')).GraphRegistry;
    agentDefinitionService = (await import('../../../services/AgentDefinitionService')).agentDefinitionService;
    BackendGraphWebSocketService = (await import('../../../services/BackendGraphWebSocketService')).BackendGraphWebSocketService;
  }, 60_000);
  afterAll(async() => {
    await database.dispose();
    if (settingsDirectory) await rm(settingsDirectory, { recursive: true, force: true });
  });
  // Keep the scripted graphs independent of persisted user model settings.
  beforeEach(() => { vi.spyOn(modelRouter, 'getEditableState').mockResolvedValue(recommendedState()) });
  afterEach(() => {
    inbox.clearCompletionInboxes();
    inbox.registerCompletionIdleDispatcher(() => undefined);
    vi.restoreAllMocks();
  });

  class SpawnHarness extends SpawnAgentWorker {
    runHarness(threadId: string, wsChannel: string, input: unknown) {
      this.setState({ metadata: { threadId, wsChannel } } as any);
      return this.runValidated(input as any);
    }
  }

  class ReturnResultHarness extends ReturnResultWorker {
    runHarness(threadId: string, input: unknown) {
      this.setState({ metadata: { threadId } } as any);
      return this._validatedCall(input);
    }
  }

  /**
   * A bare, un-constructed instance — skips the constructor's initialize()
   * (WebSocket channel subscriptions, scheduler, completion-recovery sweep),
   * matching the convention ParkedManagerWakeBusyGuard.spec.ts already uses.
   * Only handleCompletionWake's own reads (activeAborts) are seeded.
   */
  function bareInstance(): InstanceType<typeof BackendGraphWebSocketService> {
    const instance = Object.create(BackendGraphWebSocketService.prototype);
    (instance as any).activeAborts = new Map();
    (instance as any).resumeContexts = new Map();
    (instance as any).readinessWaits = new Map();
    (instance as any).dispatchedRuns = new Set();
    (instance as any).activeCompletionConsumptions = new Map();
    (instance as any).completionWakeFlights = new Map();
    (instance as any).completionWakeSettlements = new Set();
    (instance as any).messageWakeAttempts = new Map();
    // handleCompletionWake awaits automatic-execution readiness on this signal.
    (instance as any).recoveryAbort = new AbortController();
    (instance as any).runLocationResolver = { resolve: () => 'vm' };
    (instance as any).wsService = { send: vi.fn() };
    (instance as any).chatRunLoopGuard = new ChatRunLoopGuard();
    return instance;
  }

  /**
   * The real constructor registers handleCompletionWake as the completion idle
   * dispatcher; bareInstance() skips it, so a backed-off retry would have no
   * receiver. Stand in for it the same way CompletionDeliverOnce.spec.ts does.
   */
  function routeCompletionRetries(service: InstanceType<typeof BackendGraphWebSocketService>) {
    inbox.registerCompletionIdleDispatcher((channel, thread) => {
      const entries = inbox.takeAgentCompletions(channel, thread);
      if (entries.length) void (service as any).dispatchToAgent(channel, 'sulla-desktop', inbox.formatCompletionBatch(entries), thread, undefined, 'coding-manager', 'system', {
        source: 'sub_agent_completion', completionEntries: entries,
      });
    });
  }

  async function attachRealLifecycleInbox(service: InstanceType<typeof BackendGraphWebSocketService>) {
    const [{ AgentInbox }, { PostgresAgentInboxRepository }, { DesktopPostgresConnection }, { AgentParentLifecycleNoticeService },
      { AgentParentLifecycleWakePolicy }, { ReceiverRunGuard }, { ParentInputWaitRecorder }, { agentJobProvider },
      { agentWaitProvider }, { postgresClient }] = await Promise.all([
      import('../../../services/AgentInbox'),
      import('../../../app/Repositories/PostgresAgentInboxRepository'),
      import('../../../app/Database/DesktopPostgresConnection'),
      import('../../../app/Services/AgentParentLifecycleNoticeService'),
      import('../../../app/Services/AgentParentLifecycleWakePolicy'),
      import('../../../services/ReceiverRunGuard'),
      import('../../../services/ParentInputWaitRecorder'),
      import('../../../app/Providers/AgentJobServiceProvider'),
      import('../../../services/AgentWaitServices'),
      import('../../../database/PostgresClient'),
    ]);
    const runGuard = new ReceiverRunGuard();
    const inbox = new AgentInbox(new PostgresAgentInboxRepository(new DesktopPostgresConnection(postgresClient)), {
      isRunning: target => runGuard.isActive(target) || (service as any).inboxThread(target) !== undefined,
      wake: (target, batch, entries, context) => (service as any).wakeInbox(target, batch, entries, context),
      canWake: (target, entries) => (service as any).canWakeParentLifecycleNotice(target, entries),
    }, runGuard);
    Object.assign(service as any, {
      agentInbox: inbox,
      inboxRunGuard: runGuard,
      parentLifecycleWakePolicy: new AgentParentLifecycleWakePolicy(agentJobProvider.jobs, {
        hasPendingDecision: threadId => (service as any).hasPendingDecision(threadId),
      }),
      parentInputWaitRecorder: new ParentInputWaitRecorder({ log: () => undefined }),
      activeCompletionConsumptions: new Map(),
    });
    const notices = new AgentParentLifecycleNoticeService(agentJobProvider.states, inbox);
    return { inbox, notices, agentWaitProvider, runGuard };
  }

  it('redelivers an ordinary completion after graph execution fails, then acknowledges it exactly once after success', async() => {
    // risk: ordinary dispatch acknowledges a child completion before the graph
    // consumes it, so an exception loses the only durable wake permanently.
    vi.spyOn(agentDefinitionService, 'findBySlug').mockResolvedValue({ slug: 'coding-manager', enabled: true, status: 'production', run_location: 'vm' } as any);
    const childThread = `ordinary-ack-child-${ Date.now() }`;
    const parentThread = `ordinary-ack-parent-${ Date.now() }`;
    const child = await registry.createJob(
      [{ agentId: 'codex-sol-worker', label: 'child', prompt: 'work', status: 'running', threadId: childThread }],
      'coding-manager', parentThread,
    );
    const result = { label: 'child', status: 'completed' as const, output: 'done', threadId: childThread };
    await registry.recordTaskCompletion(child.jobId, 0, result);
    const completion = { jobId: child.jobId, taskIndex: 0, results: [result] };
    const state: any = {
      metadata: { options: {}, agent: { runLocation: 'vm' }, cycleComplete: false },
      messages: [], llmTools: [], nodeHistory: [],
    };
    let executions = 0;
    const graph = { execute: vi.fn(async() => {
      executions++;
      if (executions === 1) throw new Error('fail before consuming completion');
      state.metadata.cycleComplete = true;
      return state;
    }) };
    vi.spyOn(GraphRegistry, 'getOrCreateAgentGraph').mockResolvedValue({ graph, state } as any);
    vi.spyOn(GraphRegistry, 'get').mockReturnValue({ graph, state } as any);
    const service = bareInstance();
    // Only the delivery that owns the inbox claim may hand a failed result back,
    // so claim it exactly as handleCompletionWake does before dispatching.
    inbox.enqueueAgentCompletion('coding-manager', parentThread, completion);
    const claimed = inbox.takeAgentCompletions('coding-manager', parentThread);
    expect(claimed).toHaveLength(1);
    routeCompletionRetries(service);

    await (service as any).dispatchToAgent(
      'coding-manager', 'sulla-desktop', 'child finished', parentThread,
      undefined, 'coding-manager', 'system',
      { source: 'sub_agent_completion', completionEntries: claimed },
    );

    await vi.waitFor(() => expect(graph.execute).toHaveBeenCalledTimes(2), { timeout: 2_000, interval: 10 });
    await vi.waitFor(async() => expect((await registry.getJob(child.jobId))?.tasks[0].completionDeliveredAt).toEqual(expect.any(Number)), { timeout: 2_000, interval: 10 });
    expect(state.messages.filter((message: any) => message.metadata?.source === 'sub_agent_completion')).toHaveLength(2);
  });

  it('requeues a stranded steer consumed by a delegated turn that fails, then durably acknowledges one successful retry', async() => {
    // risk: durable alert loss -- a live delegated turn removes the notice from the inbox before graph execution can fail
    vi.spyOn(agentDefinitionService, 'findBySlug').mockResolvedValue({ slug: 'coding-manager', enabled: true, status: 'production', run_location: 'vm' } as any);
    const managerJobId = `stranded-steer-${ Date.now() }`;
    const parentThread = `${ managerJobId }-parent`;
    const stateKey = `stranded:${ managerJobId }:0:parked-without-live-children:1:0:`;
    await database.query(`INSERT INTO agent_jobs (job_id, status, task_count, parent_channel, parent_thread_id, tasks, visibility)
      VALUES ($1, 'parked', 1, 'coding-manager', $2, $3::jsonb, 'hidden')`, [managerJobId, parentThread,
      JSON.stringify([{ agentId: 'coding-manager', label: 'Manager', prompt: 'manage', status: 'parked', threadId: parentThread }])]);
    await database.query(`INSERT INTO agent_stranded_episodes
      (manager_job_id, manager_task_index, state_key, parent_channel, parent_thread_id, label, reason)
      VALUES ($1, 0, $2, 'coding-manager', $3, 'Manager', 'parked')`, [managerJobId, stateKey, parentThread]);
    const completion = { jobId: managerJobId, taskIndex: 0, results: [], notice: 'stranded manager Manager', dedupeKey: stateKey };
    inbox.enqueueAgentCompletion('coding-manager', parentThread, completion);
    const [claimed] = inbox.takeAgentCompletions('coding-manager', parentThread);
    const state: any = {
      metadata: { options: {}, agent: { runLocation: 'vm' }, cycleComplete: false, delegatedRunActive: true },
      messages: [{ role: 'user', content: claimed.notice, metadata: { source: 'sub_agent_completion', completionEntries: [claimed], steerDeliveredAt: Date.now() } }],
      llmTools: [], nodeHistory: [],
    };
    let executions = 0; const actionableCounts: number[] = [];
    const graph = { execute: vi.fn(async() => {
      executions++;
      actionableCounts.push(state.messages.filter((message: any) => Array.isArray(message.metadata?.completionEntries) && message.metadata.completionEntries.length > 0).length);
      if (executions === 1) throw new Error('delegated turn failed after consuming steer');
      state.metadata.cycleComplete = true;
      return state;
    }) };
    vi.spyOn(GraphRegistry, 'getOrCreateAgentGraph').mockResolvedValue({ graph, state } as any);
    vi.spyOn(GraphRegistry, 'get').mockReturnValue({ graph, state } as any);

    const service = bareInstance();
    routeCompletionRetries(service);
    await (service as any).dispatchToAgent('coding-manager', 'sulla-desktop', 'resume', parentThread,
      undefined, 'coding-manager', 'system', {});

    await vi.waitFor(() => expect(graph.execute).toHaveBeenCalledTimes(2), { timeout: 2_000, interval: 10 });
    await vi.waitFor(async() => {
      const [episode] = await database.query<{ status: string }>('SELECT status FROM agent_stranded_episodes WHERE state_key = $1', [stateKey]);
      expect(episode.status).toBe('delivered');
    }, { timeout: 2_000, interval: 10 });
    expect(inbox.takeAgentCompletions('coding-manager', parentThread)).toEqual([]);
    expect(actionableCounts).toEqual([1, 1]);
    expect(state.messages.filter((message: any) => message.metadata?.source === 'sub_agent_completion')).toHaveLength(2);
  });

  it('does not resurrect an aborted parent and leaves its stranded notice pending for an explicit retry', async() => {
    // risk: user stop -- aborting a parent must not auto-launch another turn merely because its durable alert is retryable
    vi.spyOn(agentDefinitionService, 'findBySlug').mockResolvedValue({ slug: 'coding-manager', enabled: true, status: 'production', run_location: 'vm' } as any);
    const managerJobId = `stranded-abort-${ Date.now() }`; const parentThread = `${ managerJobId }-parent`;
    const stateKey = `stranded:${ managerJobId }:0:parked-without-live-children:1:0:`;
    await database.query(`INSERT INTO agent_jobs (job_id, status, task_count, parent_channel, parent_thread_id, tasks, visibility)
      VALUES ($1, 'parked', 1, 'coding-manager', $2, $3::jsonb, 'hidden')`, [managerJobId, parentThread,
      JSON.stringify([{ agentId: 'coding-manager', label: 'Manager', prompt: 'manage', status: 'parked', threadId: parentThread }])]);
    await database.query(`INSERT INTO agent_stranded_episodes
      (manager_job_id, manager_task_index, state_key, parent_channel, parent_thread_id, label, reason)
      VALUES ($1, 0, $2, 'coding-manager', $3, 'Manager', 'parked')`, [managerJobId, stateKey, parentThread]);
    const completion = { jobId: managerJobId, taskIndex: 0, results: [], notice: 'stranded manager Manager', dedupeKey: stateKey };
    inbox.enqueueAgentCompletion('coding-manager', parentThread, completion);
    const [claimed] = inbox.takeAgentCompletions('coding-manager', parentThread);
    const state: any = { metadata: { options: {}, agent: { runLocation: 'vm' }, cycleComplete: false }, messages: [], llmTools: [], nodeHistory: [] };
    let service: InstanceType<typeof BackendGraphWebSocketService>; let executions = 0; const actionableCounts: number[] = [];
    const graph = { execute: vi.fn(async() => {
      executions++;
      actionableCounts.push(state.messages.filter((message: any) => Array.isArray(message.metadata?.completionEntries) && message.metadata.completionEntries.length > 0).length);
      if (executions === 1) {
        const abort = [...(service as any).activeAborts.values()][0] as AbortController;
        abort.abort();
        throw Object.assign(new Error('stopped'), { name: 'AbortError' });
      }
      state.metadata.cycleComplete = true; return state;
    }) };
    vi.spyOn(GraphRegistry, 'getOrCreateAgentGraph').mockResolvedValue({ graph, state } as any);
    vi.spyOn(GraphRegistry, 'get').mockReturnValue({ graph, state } as any);
    service = bareInstance();
    await (service as any).dispatchToAgent('coding-manager', 'sulla-desktop', claimed.notice, parentThread,
      undefined, 'coding-manager', 'system', { source: 'sub_agent_completion', completionEntries: [claimed] });
    expect(graph.execute).toHaveBeenCalledTimes(1);
    const [pending] = await database.query<{ status: string }>('SELECT status FROM agent_stranded_episodes WHERE state_key = $1', [stateKey]);
    expect(pending.status).toBe('pending');
    const [retry] = inbox.takeAgentCompletions('coding-manager', parentThread);
    expect(retry.dedupeKey).toBe(stateKey);
    await (service as any).dispatchToAgent('coding-manager', 'sulla-desktop', retry.notice, parentThread,
      undefined, 'coding-manager', 'system', { source: 'sub_agent_completion', completionEntries: [retry] });
    expect(graph.execute).toHaveBeenCalledTimes(2);
    const [delivered] = await database.query<{ status: string }>('SELECT status FROM agent_stranded_episodes WHERE state_key = $1', [stateKey]);
    expect(delivered.status).toBe('delivered');
    expect(inbox.takeAgentCompletions('coding-manager', parentThread)).toEqual([]);
    expect(actionableCounts).toEqual([1, 1]);
    expect(state.messages.filter((message: any) => message.metadata?.source === 'sub_agent_completion')).toHaveLength(2);
  });

  it('wakes the manager as itself exactly once, completes its own job, delivers exactly one completion to its parent, and leaves no waiter or Promise behind', async() => {
    // risk: a worker's completion re-enters a parked manager's thread through
    // a brand-new, disconnected dispatchToAgent turn instead of releasing the
    // manager's own still-blocked spawn_agent loop — the manager's job then
    // never reaches 'completed' and its parent never hears back, while the
    // original Promise and in-process waiter leak forever
    vi.spyOn(agentDefinitionService, 'findBySlug').mockImplementation(async(slug: string) =>
      (['coding-manager', 'codex-sol-worker'].includes(slug) ? { slug, enabled: true, status: 'production', run_location: 'vm' } as any : null));

    let managerThreadId = '';
    let workerJobId = '';
    const workerThreadIds = ['in-process-wake-worker-0', 'in-process-wake-worker-1'];
    const fakeState: any = { metadata: { wsChannel: 'coding-manager', options: {}, agent: {}, cycleComplete: false }, messages: [] };
    const executeCalls: number[] = [];
    const fakeGraph = {
      execute: vi.fn(async() => {
        // Match Graph.execute's real stale-cycle behavior. Without the
        // production fresh-turn preparer, a wake returns immediately here.
        if (fakeState.metadata.cycleComplete) return fakeState;
        executeCalls.push(executeCalls.length + 1);
        if (executeCalls.length === 1) {
          // The manager's own first turn: spawns an async worker (its own
          // nested spawn_agent call, modeled directly through the registry
          // the same way it would land) and ends its turn without returning
          // its own contract — the exact shape the blocker describes.
          const worker = await registry.createJob(
            workerThreadIds.map((threadId, index) => ({ agentId: 'codex-sol-worker', label: `worker-${ index }`, prompt: 'build', status: 'running', threadId, depth: 2 })),
            'coding-manager', managerThreadId,
          );
          workerJobId = worker.jobId;
          fakeState.metadata.cycleComplete = true;
          return fakeState;
        }
        // The first child wake is a real follow-up turn, then the manager
        // parks again while its sibling remains open. The second wake returns
        // the manager's own contract.
        fakeState.metadata.cycleComplete = true;
        if (executeCalls.length === 2) {
          fakeState.messages.push({ role: 'assistant', content: 'worker 0 acknowledged; waiting for worker 1' });
          new TurnOutputCounter(fakeState.metadata).record();
          return fakeState;
        }
        const rr = new ReturnResultHarness();
        const result = await rr.runHarness(managerThreadId, { result: { ok: true }, summary: 'epic done' });
        if (!result.successBoolean) throw new Error(`return_result failed: ${ result.responseString }`);
        fakeState.metadata.cycleComplete = true;
        return fakeState;
      }),
    };
    vi.spyOn(GraphRegistry, 'getOrCreateAgentGraph').mockImplementation((async(_channel: string, threadId: string) => {
      managerThreadId = threadId;
      fakeState.metadata.threadId = threadId;
      return { graph: fakeGraph, state: fakeState };
    }) as any);
    vi.spyOn(GraphRegistry, 'get').mockImplementation((threadId: string) =>
      (threadId === managerThreadId ? { graph: fakeGraph, state: fakeState } as any : null));

    const spawn = new SpawnHarness();
    const launch = JSON.parse((await spawn.runHarness('grandparent-root-thread', 'sulla-desktop', {
      tasks: [{ agentId: 'coding-manager', label: 'manager', prompt: 'own epic' }],
      async: true,
    })).responseString!);
    expect(launch.mode).toBe('async');
    const managerJobId = launch.jobId as string;

    // The manager's first turn ran and parked in-process waiting on its child.
    await vi.waitFor(() => expect(executeCalls).toEqual([1]), { timeout: 2_000, interval: 10 });
    expect(await agentJobLifecycle.openChildren(managerThreadId)).toBe(2);
    await vi.waitFor(() => expect(agentJobLifecycle.hasLiveWaiter(managerThreadId)).toBe(true), { timeout: 2_000, interval: 10 });
    expect((await registry.getJob(managerJobId))?.status).toBe('parked');

    // Task zero settles while task one remains open: per-task delivery wakes
    // immediately and must not wait for the sibling.
    const firstResult = { label: 'worker-0', status: 'completed' as const, output: 'built-0', threadId: workerThreadIds[0] };
    await registry.recordTaskCompletion(workerJobId, 0, firstResult);
    expect(await jobDelivery.wakeParentGraph('coding-manager', managerThreadId, workerJobId, [firstResult], undefined, 0)).toBe(true);

    // Simulate the idle-dispatcher firing (instead of waiting its real 2s
    // coalesce timer) — the exact method the real constructor wires to the
    // completion inbox.
    const service = bareInstance();
    (service as any).handleCompletionWake('coding-manager', managerThreadId);

    // The manager's own in-process loop resumed and ran its second turn
    // itself — not a disconnected dispatchToAgent turn.
    await vi.waitFor(() => expect(executeCalls).toEqual([1, 2]), { timeout: 2_000, interval: 10 });
    expect(await agentJobLifecycle.openChildren(managerThreadId)).toBe(1);
    await vi.waitFor(async() => {
      const job = await registry.getJob(managerJobId);
      expect(job?.tasks[0]?.status, JSON.stringify({ jobStatus: job?.status, error: job?.error, taskStatus: job?.tasks[0]?.status })).toBe('parked');
      expect(agentJobLifecycle.hasLiveWaiter(managerThreadId)).toBe(true);
    }, { timeout: 2_000, interval: 10 });
    expect((await registry.getJob(managerJobId))?.status).toBe('parked');

    // Task one settles later and causes a distinct second follow-up turn.
    const secondResult = { label: 'worker-1', status: 'completed' as const, output: 'built-1', threadId: workerThreadIds[1] };
    await registry.recordTaskCompletion(workerJobId, 1, secondResult);
    await registry.completeJob(workerJobId, [firstResult, secondResult]);
    expect(await jobDelivery.wakeParentGraph('coding-manager', managerThreadId, workerJobId, [secondResult], undefined, 1)).toBe(true);
    (service as any).handleCompletionWake('coding-manager', managerThreadId);
    await vi.waitFor(() => expect(executeCalls).toEqual([1, 2, 3]), { timeout: 2_000, interval: 10 });

    // The injected completion content actually reached the manager's own
    // live state before its second turn ran.
    expect(fakeState.messages.filter((m: any) => typeof m.content === 'string' && m.content.includes(workerJobId))).toHaveLength(2);
    expect(fakeState.messages.some((m: any) => typeof m.content === 'string' && m.content.includes('built-0'))).toBe(true);
    expect(fakeState.messages.some((m: any) => typeof m.content === 'string' && m.content.includes('built-1'))).toBe(true);

    // The waiter is gone — released exactly once, not leaked.
    expect(agentJobLifecycle.hasLiveWaiter(managerThreadId)).toBe(false);

    // The manager's OWN job reaches 'completed' — driven by the grandparent's
    // own spawn_agent executeAll().then() handler once its while loop exits,
    // not stranded inside the still-blocked Promise.
    await vi.waitFor(async() => expect((await registry.getJob(managerJobId))?.status).toBe('completed'), { timeout: 2_000, interval: 10 });

    // The grandparent (the manager's own parent thread) receives exactly one
    // completion for the manager's job — not zero (stranded) and not two
    // (double-delivered by both the old and new paths). completeJob (awaited
    // above via the status check) and the inbox enqueue are two separate
    // awaits further down the same executeAll().then() chain, so the enqueue
    // can still be a few microtask ticks behind the status flip.
    const grandparentCompletions = await vi.waitFor(() => {
      const completions = inbox.takeAgentCompletions('sulla-desktop', 'grandparent-root-thread');
      expect(completions.map(c => c.jobId)).toEqual([managerJobId]);
      return completions;
    }, { timeout: 2_000, interval: 10 });

    expect((await registry.getJob(workerJobId))?.tasks.map((task: any) => Boolean(task.completionDeliveredAt))).toEqual([true, true]);
    expect((await registry.getJob(managerJobId))?.error).toBeFalsy();
    expect(fakeGraph.execute).toHaveBeenCalledTimes(3);
  });

  it('reports a specific internal lifecycle error when a completion wake is still unconsumed after its retry', async() => {
    // risk: a stale/no-op wake is mislabeled as a provider failure, hiding the
    // job and completion input needed to diagnose the lifecycle defect.
    vi.spyOn(agentDefinitionService, 'findBySlug').mockResolvedValue({ slug: 'coding-manager', enabled: true, status: 'production', run_location: 'vm' } as any);
    let managerThreadId = '';
    let workerJobId = '';
    const fakeState: any = { metadata: { wsChannel: 'coding-manager', options: {}, agent: {}, cycleComplete: false }, messages: [] };
    let realTurns = 0;
    const fakeGraph = {
      execute: vi.fn(async() => {
        if (fakeState.metadata.cycleComplete) return fakeState;
        realTurns++;
        if (realTurns === 1) {
          const worker = await registry.createJob(
            [{ agentId: 'codex-sol-worker', label: 'worker', prompt: 'build', status: 'running', threadId: 'o13-worker', depth: 2 }],
            'coding-manager', managerThreadId,
          );
          workerJobId = worker.jobId;
        }
        fakeState.metadata.cycleComplete = true;
        return fakeState;
      }),
    };
    vi.spyOn(GraphRegistry, 'getOrCreateAgentGraph').mockImplementation((async(_channel: string, threadId: string) => {
      managerThreadId = threadId;
      fakeState.metadata.threadId = threadId;
      return { graph: fakeGraph, state: fakeState };
    }) as any);
    vi.spyOn(GraphRegistry, 'get').mockImplementation((threadId: string) =>
      (threadId === managerThreadId ? { graph: fakeGraph, state: fakeState } as any : null));

    const launch = JSON.parse((await new SpawnHarness().runHarness('o13-parent', 'sulla-desktop', {
      tasks: [{ agentId: 'coding-manager', label: 'manager', prompt: 'own epic' }], async: true,
    })).responseString!);
    await vi.waitFor(() => expect(agentJobLifecycle.hasLiveWaiter(managerThreadId)).toBe(true), { timeout: 2_000, interval: 10 });

    const result = { label: 'worker', status: 'completed' as const, output: 'built', threadId: 'o13-worker' };
    await registry.recordTaskCompletion(workerJobId, 0, result);
    await registry.completeJob(workerJobId, [result]);
    await jobDelivery.wakeParentGraph('coding-manager', managerThreadId, workerJobId, [result], undefined, 0);
    (bareInstance() as any).handleCompletionWake('coding-manager', managerThreadId);

    // An empty wake with a completion still waiting parks and retries; the job fails only once
    // the empty-wake bound is spent. Keep waking the parked runner until it gives up.
    await vi.waitFor(async() => {
      if (agentJobLifecycle.hasLiveWaiter(managerThreadId)) agentJobLifecycle.wake(managerThreadId);
      const job = await registry.getJob(launch.jobId);
      expect(job?.status).toBe('failed');
      // The failure row and its lifecycle diagnostic are the observable unit;
      // don't stop waiting at an unrelated intermediate failed rollup.
      expect(job?.error).toContain(`job=${ launch.jobId }`);
    }, { timeout: 5_000, interval: 10 });
    const failed = await registry.getJob(launch.jobId);
    expect(failed?.error).toContain(`job=${ launch.jobId }`);
    expect(failed?.error).toContain('wake=sub_agent_completion');
    expect(failed?.error).toContain(`unconsumedCompletionJobs=${ workerJobId }`);
    expect(failed?.error).not.toContain('Worker stopped before answering');
  });

  it('routes the real settleTask path above a manager that becomes terminal before its child settles', async() => {
    // risk: production settleTask bypasses orphan classification and wakes a
    // terminal manager even though compatibility delivery tests pass.
    vi.spyOn(agentDefinitionService, 'findBySlug').mockResolvedValue({ slug: 'codex-sol-worker', enabled: true, status: 'production', run_location: 'vm' } as any);
    const managerThreadId = 'real-settle-orphan-manager';
    const manager = await registry.createJob(
      [{ agentId: 'coding-manager', label: 'manager', prompt: 'own', status: 'running', threadId: managerThreadId, depth: 1 }],
      'sulla-desktop', 'real-settle-orphan-root',
    );
    let release!: () => void;
    const runGate = new Promise<void>(resolve => { release = resolve; });
    const childState: any = {
      metadata: { wsChannel: 'codex-sol-worker', options: {}, agent: {} },
      messages: [],
    };
    vi.spyOn(GraphRegistry, 'getOrCreateAgentGraph').mockResolvedValue({
      graph: { execute: vi.fn(async() => {
        await runGate;
        childState.messages.push({ role: 'assistant', content: 'built through real spawn path' });
        return childState;
      }) },
      state: childState,
    } as any);

    const spawn = new SpawnHarness();
    const launch = JSON.parse((await spawn.runHarness(managerThreadId, 'coding-manager', {
      tasks: [{ agentId: 'codex-sol-worker', label: 'late real worker', prompt: 'build' }],
      async: true,
    })).responseString!);
    await registry.completeJob(manager.jobId, [{ label: 'manager', status: 'completed', output: 'finished early', threadId: managerThreadId }]);
    release();

    await vi.waitFor(async() => expect((await registry.getJob(launch.jobId))?.status).toBe('completed'), { timeout: 2_000, interval: 10 });
    const root = await vi.waitFor(() => {
      const notices = inbox.takeAgentCompletions('sulla-desktop', 'real-settle-orphan-root');
      expect(notices).toHaveLength(1);
      return notices;
    }, { timeout: 2_000, interval: 10 });
    expect(root[0]).toMatchObject({ jobId: launch.jobId, taskIndex: 0, failureReason: expect.stringContaining('orphaned child result') });
    expect(inbox.takeAgentCompletions('coding-manager', managerThreadId)).toEqual([]);
    expect((await registry.getJob(manager.jobId))?.status).toBe('completed');
    expect((await registry.getJob(manager.jobId))?.orphanedChildNotices).toHaveLength(1);
  });

  it('delivers a real child transition through the durable inbox into a dormant timed-parked parent graph', async() => {
    // risk: a normal timed park with no in-process owner must receive an immediate child notice, use the real parked graph rehydration path, and cancel its later timer to prevent a duplicate turn.
    vi.spyOn(agentDefinitionService, 'findBySlug').mockImplementation(async(slug: string) =>
      ({ slug, enabled: true, status: 'production', run_location: 'vm' } as any));
    const parentThread = `lifecycle-dormant-parent-${ Date.now() }`;
    const parent = await registry.createJob([
      { agentId: 'coding-manager', label: 'parent', prompt: 'manage', status: 'running', threadId: parentThread, depth: 1 },
    ]);
    const { agentWaitProvider } = await import('../../../services/AgentWaitServices');
    const { AgentWaitRequest } = await import('../../../services/AgentWaitRequest');
    await agentWaitProvider.parking.park(parent.jobId, 0, AgentWaitRequest.create(3_600, 'wait until scheduled wake'));
    expect((await agentWaitProvider.repository.pending(parent.jobId, 0))?.state).toBe('scheduled');

    const childThread = `lifecycle-dormant-child-${ Date.now() }`;
    const child = await registry.createJob([
      { agentId: 'codex-sol-worker', label: 'child', prompt: 'build', status: 'running', threadId: childThread, depth: 2 },
    ], 'coding-manager', parentThread);
    const state: any = {
      metadata: { threadId: parentThread, wsChannel: 'coding-manager', options: {}, agent: { runLocation: 'vm' }, cycleComplete: false },
      messages: [], llmTools: [], nodeHistory: [],
    };
    const graph = { execute: vi.fn(async(currentState: any) => {
      currentState.metadata.cycleComplete = true;
      return currentState;
    }) };
    vi.spyOn(GraphRegistry, 'get').mockReturnValue(null);
    vi.spyOn(GraphRegistry, 'getOrCreateAgentGraph').mockResolvedValue({ graph, state } as any);

    const service = bareInstance();
    const dispatch = vi.spyOn(service as any, 'dispatchToAgent');
    const { notices } = await attachRealLifecycleInbox(service);
    notices.start();
    try {
      await registry.updateJobTask(child.jobId, 0, { status: 'blocked' });
      await vi.waitFor(async() => {
        const rows = await database.query<{ message_id: string }>(
          `SELECT message_id FROM agent_inbox_messages WHERE ids->>'parentLifecycleNotice'='true' AND ids->>'jobId'=$1`, [child.jobId]);
        expect(rows).toHaveLength(1);
      }, { timeout: 2_000, interval: 10 });
      await vi.waitFor(() => expect(graph.execute).toHaveBeenCalledTimes(1), { timeout: 2_000, interval: 10 });
      const inboxRows = await vi.waitFor(async() => {
        const rows = await database.query<{ message_id: string; delivered_at: unknown; body: string }>(
          `SELECT message_id, delivered_at, body FROM agent_inbox_messages
           WHERE ids->>'parentLifecycleNotice'='true' AND ids->>'jobId'=$1`, [child.jobId]);
        expect(rows).toHaveLength(1);
        expect(rows[0].delivered_at).toBeTruthy();
        return rows;
      }, { timeout: 2_000, interval: 10 });
      expect(inboxRows[0].body).toContain('A child agent entered the blocked state.');
      expect(state.messages.some((message: any) => message.content?.includes('[Direct child lifecycle notice]'))).toBe(true);
      expect(dispatch).toHaveBeenCalledTimes(1);
      expect(await agentWaitProvider.repository.pending(parent.jobId, 0)).toBeNull();
      const waitRows = await database.query<{ state: string }>(
        'SELECT state FROM agent_task_waits WHERE job_id=$1 AND task_index=0', [parent.jobId]);
      expect(waitRows).toHaveLength(1);
      expect(waitRows[0].state).toBe('cancelled');
      expect((await registry.getJob(parent.jobId))?.tasks[0].status).toBe('parked');
    } finally {
      notices.stop();
      await agentWaitProvider.cancel(parent.jobId, 0);
    }
  });

  it('keeps a parent parked for an unanswered decision and leaves the child notice unread', async() => {
    // risk: permissions/lifecycle — a child-state notice is not consent to resume a parent whose human decision is still pending.
    const parentThread = `lifecycle-decision-parent-${ Date.now() }`;
    const decisionId = `lifecycle-decision-${ Date.now() }`;
    const parent = await registry.createJob([
      { agentId: 'coding-manager', label: 'parent', prompt: 'manage', status: 'running', threadId: parentThread, depth: 1 },
    ], 'sulla-desktop', 'lifecycle-decision-root');
    const { agentWaitProvider } = await import('../../../services/AgentWaitServices');
    const { AgentWaitRequest } = await import('../../../services/AgentWaitRequest');
    await database.query('INSERT INTO human_decisions (id, session_id, status, record) VALUES ($1, $2, $3, $4::jsonb)', [
      decisionId,
      'lifecycle-decision-test',
      'pending',
      JSON.stringify({
        id: decisionId, conversationId: parentThread, channel: 'coding-manager', kind: 'question',
        status: 'pending', attention: 'active', createdAt: Date.now(), expiresAt: Date.now() + 3_600_000,
        payload: { answerRoute: 'inbox' },
      }),
    ]);
    await agentWaitProvider.parking.park(parent.jobId, 0,
      AgentWaitRequest.create(4 * 60 * 60, `Waiting for decision ${ decisionId }`));
    const child = await registry.createJob([
      { agentId: 'codex-sol-worker', label: 'child', prompt: 'build', status: 'running', threadId: `lifecycle-decision-child-${ Date.now() }`, depth: 2 },
    ], 'coding-manager', parentThread);
    const service = bareInstance();
    const { notices } = await attachRealLifecycleInbox(service);
    const batchWake = vi.spyOn(service as any, 'wakeInboxBatch');
    const graphCreation = vi.spyOn(GraphRegistry, 'getOrCreateAgentGraph');
    notices.start();
    try {
      expect(await (service as any).hasPendingDecision(parentThread)).toBe(true);
      await registry.updateJobTask(child.jobId, 0, { status: 'blocked' });
      const inboxRows = await vi.waitFor(async() => {
        const rows = await database.query<{ message_id: string; delivered_at: unknown }>(
          `SELECT message_id, delivered_at FROM agent_inbox_messages
           WHERE ids->>'parentLifecycleNotice'='true' AND ids->>'jobId'=$1`, [child.jobId]);
        expect(rows).toHaveLength(1);
        return rows;
      }, { timeout: 2_000, interval: 10 });

      expect((await registry.getJob(parent.jobId))?.tasks[0]).toMatchObject({ status: 'parked', waitReason: `Waiting for decision ${ decisionId }` });
      expect((await agentWaitProvider.repository.pending(parent.jobId, 0))?.state).toBe('scheduled');
      expect(inboxRows[0].delivered_at).toBeNull();
      expect(batchWake).not.toHaveBeenCalled();
      expect(graphCreation).not.toHaveBeenCalled();
      expect(await (service as any).hasPendingDecision(parentThread)).toBe(true);
    } finally {
      notices.stop();
      await agentWaitProvider.cancel(parent.jobId, 0);
      await database.query('DELETE FROM human_decisions WHERE id=$1', [decisionId]);
      // This test intentionally leaves the notice unread; remove it so later replay tests start clean.
      await database.query(
        `DELETE FROM agent_inbox_messages WHERE ids->>'parentLifecycleNotice'='true' AND ids->>'jobId'=$1`, [child.jobId]);
    }
  });

  it('replays only lifecycle inbox rows after the resume subscription is ready', async() => {
    // risk: lifecycle — reinitialize(false) must recover durable lifecycle mail without replaying other queued system work.
    const parentThread = `lifecycle-resume-parent-${ Date.now() }`;
    const lifecycleId = `resume-lifecycle-${ Date.now() }`;
    const unrelatedId = `resume-unrelated-${ Date.now() }`;
    const [{ AgentInbox }, { PostgresAgentInboxRepository }, { DesktopPostgresConnection }, { AgentParentLifecycleNoticeService },
      { ReceiverRunGuard }, { postgresClient }] = await Promise.all([
      import('../../../services/AgentInbox'),
      import('../../../app/Repositories/PostgresAgentInboxRepository'),
      import('../../../app/Database/DesktopPostgresConnection'),
      import('../../../app/Services/AgentParentLifecycleNoticeService'),
      import('../../../services/ReceiverRunGuard'),
      import('../../../database/PostgresClient'),
    ]);
    // Isolation: replay covers every pending lifecycle target, so drop unread rows earlier tests left behind.
    await database.query(`DELETE FROM agent_inbox_messages WHERE ids->>'parentLifecycleNotice'='true' AND delivered_at IS NULL`);
    const wakes: Array<AgentInboxEntry[]> = [];
    const repository = new PostgresAgentInboxRepository(new DesktopPostgresConnection(postgresClient));
    const inbox = new AgentInbox(repository, {
      isRunning: () => false,
      canWake: async() => true,
      wake: async(_target, _batch, entries) => { wakes.push(entries); return 'accepted'; },
    }, new ReceiverRunGuard());
    const target = { channel: 'coding-manager', threadId: parentThread };
    const lifecycleEntry: AgentInboxEntry = {
      target,
      envelope: { from: 'sulla-desktop', kind: 'parent', body: 'child state changed', ids: { messageId: lifecycleId, threadId: parentThread, parentLifecycleNotice: true } },
    };
    const unrelatedEntry: AgentInboxEntry = {
      target,
      envelope: { from: 'sulla-desktop', kind: 'parent', body: 'unrelated system work', ids: { messageId: unrelatedId, threadId: parentThread } },
    };
    await inbox.queue(lifecycleEntry);
    await inbox.queue(unrelatedEntry);
    const lifecycleService = new AgentParentLifecycleNoticeService({
      onJobChange: () => () => undefined,
      pendingParentLifecycleNoticeJobIds: async() => [],
    } as any, inbox);
    const service = bareInstance();
    Object.assign(service as any, { recoveryAbort: new AbortController(), parentLifecycleNotices: lifecycleService });
    vi.spyOn(service as any, 'subscribeToAgentChannels').mockResolvedValue(undefined);
    const { agentExecutionReadiness } = await import('../../../services/AgentExecutionReadiness');
    vi.spyOn(agentExecutionReadiness, 'wait').mockResolvedValue(undefined);
    lifecycleService.start();
    lifecycleService.stop(); // Mirrors reinitialize() disposing retry timers before initialize(false).
    lifecycleService.start();
    try {
      await (service as any).subscribeWhenReady();
      const rows = await database.query<{ message_id: string; delivered_at: unknown }>(
        'SELECT message_id, delivered_at FROM agent_inbox_messages WHERE message_id=ANY($1::text[])', [[lifecycleId, unrelatedId]]);

      expect(wakes).toHaveLength(1);
      expect(wakes[0].map(entry => entry.envelope.ids.messageId)).toEqual([lifecycleId]);
      expect(rows.find(row => row.message_id === lifecycleId)?.delivered_at).toBeTruthy();
      expect(rows.find(row => row.message_id === unrelatedId)?.delivered_at).toBeNull();
    } finally {
      lifecycleService.stop();
      await database.query('DELETE FROM agent_inbox_messages WHERE message_id=ANY($1::text[])', [[lifecycleId, unrelatedId]]);
    }
  });

  it('injects and releases a live parked manager through the real inbox handoff without starting a second graph', async() => {
    // risk: a durable child notice can be stored but never release the in-process manager waiter, or be duplicated by a disconnected graph turn.
    const parentThread = `lifecycle-active-parent-${ Date.now() }`;
    const parent = await registry.createJob([
      { agentId: 'coding-manager', label: 'parent', prompt: 'manage', status: 'running', threadId: parentThread, depth: 1 },
    ]);
    await registry.parkJobTask(parent.jobId, 0, 1);
    const childThread = `lifecycle-active-child-${ Date.now() }`;
    const child = await registry.createJob([
      { agentId: 'codex-sol-worker', label: 'child', prompt: 'build', status: 'running', threadId: childThread, depth: 2 },
    ], 'coding-manager', parentThread);
    const state: any = {
      metadata: { threadId: parentThread, wsChannel: 'coding-manager', delegatedRunActive: true, options: {}, agent: { runLocation: 'vm' } },
      messages: [], llmTools: [], nodeHistory: [],
    };
    vi.spyOn(GraphRegistry, 'get').mockImplementation((threadId: string) =>
      threadId === parentThread ? { graph: {}, state } as any : null);
    const service = bareInstance();
    (service as any).activeAborts.set(`coding-manager|${ parentThread }`, {});
    const dispatch = vi.spyOn(service as any, 'dispatchToAgent');
    const { notices } = await attachRealLifecycleInbox(service);
    const waiting = agentJobLifecycle.waitForWake(parentThread);
    await vi.waitFor(() => expect(agentJobLifecycle.hasLiveWaiter(parentThread)).toBe(true), { timeout: 2_000, interval: 10 });
    notices.start();
    try {
      await registry.updateJobTask(child.jobId, 0, { status: 'blocked' });
      await vi.waitFor(() => expect(state.messages.some((message: any) =>
        message.metadata?.source === 'agent_inbox' && message.metadata?.parentInputWait?.length)).toBe(true), { timeout: 2_000, interval: 10 });
      await waiting;

      expect(agentJobLifecycle.hasLiveWaiter(parentThread)).toBe(false);
      expect(dispatch).not.toHaveBeenCalled();
      const steer = state.messages.find((message: any) => message.metadata?.source === 'agent_inbox');
      expect(steer.content).toContain('A child agent entered the blocked state.');
      const beforeBoundary = await database.query<{ delivered_at: unknown }>(
        `SELECT delivered_at FROM agent_inbox_messages WHERE ids->>'parentLifecycleNotice'='true' AND ids->>'jobId'=$1`, [child.jobId]);
      expect(beforeBoundary).toHaveLength(1);
      expect(beforeBoundary[0].delivered_at).toBeNull();

      const { markSteerDelivered, awaitSteerAcknowledgements } = await import('../../../utils/steerChannel');
      markSteerDelivered(steer as any);
      await awaitSteerAcknowledgements(state as any);
      const afterBoundary = await database.query<{ delivered_at: unknown }>(
        `SELECT delivered_at FROM agent_inbox_messages WHERE ids->>'parentLifecycleNotice'='true' AND ids->>'jobId'=$1`, [child.jobId]);
      expect(afterBoundary[0].delivered_at).toBeTruthy();
      expect(dispatch).not.toHaveBeenCalled();
    } finally {
      notices.stop();
      if (agentJobLifecycle.hasLiveWaiter(parentThread)) agentJobLifecycle.wake(parentThread);
    }
  });

  it('delivers a newer human decision answer behind an older blocked child lifecycle notice, then drains the lifecycle notice once the remaining decision clears', async() => {
    // risk: primary HOL deadlock — a parked parent with an older pending card and a blocked child lifecycle notice must still receive the human answer to a second card.
    const parentThread = `lifecycle-hol-parent-${ Date.now() }`;
    const pendingDecisionId = `lifecycle-hol-pending-${ Date.now() }`;
    const answeredDecisionId = `lifecycle-hol-answered-${ Date.now() }`;
    const parent = await registry.createJob([
      { agentId: 'coding-manager', label: 'parent', prompt: 'manage', status: 'running', threadId: parentThread, depth: 1 },
    ], 'sulla-desktop', 'lifecycle-hol-root');
    const child = await registry.createJob([
      { agentId: 'codex-sol-worker', label: 'child', prompt: 'build', status: 'running', threadId: `lifecycle-hol-child-${ Date.now() }`, depth: 2 },
    ], 'coding-manager', parentThread);
    await database.query('INSERT INTO human_decisions (id, session_id, status, record) VALUES ($1, $2, $3, $4::jsonb)', [
      pendingDecisionId,
      'lifecycle-hol-test',
      'pending',
      JSON.stringify({
        id: pendingDecisionId, conversationId: parentThread, channel: 'coding-manager', kind: 'question',
        status: 'pending', attention: 'active', createdAt: Date.now(), expiresAt: Date.now() + 3_600_000,
        payload: { answerRoute: 'inbox' },
      }),
    ]);

    const service = bareInstance();
    const { inbox, notices, runGuard } = await attachRealLifecycleInbox(service);
    const wokenBatches: string[][] = [];
    vi.spyOn(service as any, 'wakeInbox').mockImplementation(async(...args: unknown[]) => {
      const entries = args[2] as AgentInboxEntry[];
      wokenBatches.push(entries.map(entry => entry.envelope.ids.messageId));
      return 'accepted';
    });
    const target = { channel: 'coding-manager', threadId: parentThread };
    notices.start();
    try {
      await registry.updateJobTask(child.jobId, 0, { status: 'blocked' });
      const [lifecycleRow] = await vi.waitFor(async() => {
        const rows = await database.query<{ message_id: string; delivered_at: unknown; lease_owner: string | null }>(
          `SELECT message_id, delivered_at, lease_owner FROM agent_inbox_messages
           WHERE ids->>'parentLifecycleNotice'='true' AND ids->>'jobId'=$1`, [child.jobId]);
        expect(rows).toHaveLength(1);
        expect(rows[0].lease_owner).toBeNull();
        expect((await registry.getJob(child.jobId))?.tasks[0]?.parentLifecycleNotices ?? []).toHaveLength(0);
        expect((notices as any).drains.size).toBe(0);
        expect(runGuard.isActive(target)).toBe(false);
        return rows;
      }, { timeout: 2_000, interval: 10 });
      notices.stop();
      expect(lifecycleRow.delivered_at).toBeNull();
      expect(wokenBatches).toEqual([]);
      await database.query(`UPDATE agent_inbox_messages SET created_at = now() - interval '60 seconds' WHERE message_id = $1`, [lifecycleRow.message_id]);

      const humanAnswerId = `decision-answer:${ answeredDecisionId }`;
      await inbox.queue({
        target,
        envelope: { from: 'human', kind: 'human', body: 'Choose?: B', ids: { messageId: humanAnswerId, threadId: parentThread } },
      });

      expect(await inbox.flush(target)).toBe(1);
      expect(wokenBatches).toEqual([[humanAnswerId]]);
      const afterAnswer = await database.query<{ message_id: string; delivered_at: unknown; lease_owner: string | null }>(
        `SELECT message_id, delivered_at, lease_owner FROM agent_inbox_messages WHERE message_id = ANY($1::text[])`,
        [[lifecycleRow.message_id, humanAnswerId]],
      );
      expect(afterAnswer.find(row => row.message_id === humanAnswerId)?.delivered_at).not.toBeNull();
      expect(afterAnswer.find(row => row.message_id === lifecycleRow.message_id)).toMatchObject({ delivered_at: null, lease_owner: null });

      await database.query(`UPDATE human_decisions SET status = 'answered', record = jsonb_set(record, '{status}', '"answered"'::jsonb) WHERE id = $1`, [pendingDecisionId]);
      expect(await inbox.wakePending(target, { lifecycleOnly: true })).toBe(1);
      expect(wokenBatches).toEqual([[humanAnswerId], [lifecycleRow.message_id]]);
      const [afterUnblock] = await database.query<{ delivered_at: unknown }>(
        `SELECT delivered_at FROM agent_inbox_messages WHERE message_id = $1`, [lifecycleRow.message_id]);
      expect(afterUnblock.delivered_at).not.toBeNull();
    } finally {
      notices.stop();
      await database.query('DELETE FROM human_decisions WHERE id=$1', [pendingDecisionId]);
      await database.query('DELETE FROM agent_inbox_messages WHERE receiver_thread_id=$1', [parentThread]);
      void parent;
    }
  });

});
