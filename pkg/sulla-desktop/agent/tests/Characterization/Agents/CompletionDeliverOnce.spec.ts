// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import '../../Support/TestHomeEnv';

import { tmpdir } from 'node:os';

import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';

import { TestDatabase } from '../../Support/TestDatabase';
import { AbortService } from '../../../services/AbortService';

vi.mock('../../../services/ModelProviderService', () => ({
  getModelProviderService: () => ({ isInitialized: () => true, getPrimaryProvider: () => 'anthropic' }),
}));
vi.mock('electron', () => ({ app: { getPath: () => tmpdir(), getVersion: () => '0.0.0-test', isPackaged: false }, safeStorage: {} }));

const dbDescribe = TestDatabase.available() ? describe : process.env.CI ? describe : describe.skip;

/**
 * A finished child's result must reach its parent exactly once: never
 * re-handed after the parent's model already read it, and never dropped
 * when the parent was busy at the moment of delivery.
 */
dbDescribe('BackendGraphWebSocketService child result delivers once (real Postgres)', () => {
  const database = new TestDatabase();
  const channelId = 'sulla-desktop';
  let registry: typeof import('../../../tools/agents/jobRegistry');
  let inbox: typeof import('../../../services/AgentCompletionInbox');
  let BackendGraphWebSocketService: typeof import('../../../services/BackendGraphWebSocketService').BackendGraphWebSocketService;
  let GraphRegistry: typeof import('../../../services/GraphRegistry').GraphRegistry;
  let agentDefinitionService: typeof import('../../../services/AgentDefinitionService').agentDefinitionService;

  beforeAll(async() => {
    await database.initialize();
    process.env.SULLA_DATABASE_URL = database.appUrl();
    process.env.PGOPTIONS = `-csearch_path=${ database.schema },public`;
    process.env.SULLA_DATABASE_POOL_MAX = '1';
    const { postgresClient } = await import('../../../database/PostgresClient');
    await postgresClient.initialize();
    await postgresClient.query(`SET search_path TO "${ database.schema }", public`);
    await database.applyMigrations();
    registry = await import('../../../tools/agents/jobRegistry');
    inbox = await import('../../../services/AgentCompletionInbox');
    BackendGraphWebSocketService = (await import('../../../services/BackendGraphWebSocketService')).BackendGraphWebSocketService;
    GraphRegistry = (await import('../../../services/GraphRegistry')).GraphRegistry;
    agentDefinitionService = (await import('../../../services/AgentDefinitionService')).agentDefinitionService;
  }, 60_000);
  afterAll(async() => database.dispose());
  afterEach(() => {
    vi.restoreAllMocks();
    inbox.registerCompletionIdleDispatcher(() => undefined);
  });

  function bareInstance(): InstanceType<typeof BackendGraphWebSocketService> {
    const instance = Object.create(BackendGraphWebSocketService.prototype);
    (instance as any).activeAborts = new Map();
    (instance as any).resumeContexts = new Map();
    (instance as any).readinessWaits = new Map();
    (instance as any).dispatchedRuns = new Set();
    (instance as any).wsService = { send: () => undefined, connect: () => undefined, onMessage: () => undefined };
    return instance;
  }

  async function finishedChild(parentThreadId: string, output: string) {
    const child = await registry.createJob(
      [{ agentId: 'opus-worker', label: 'worker', prompt: 'do it', status: 'running', threadId: `${ parentThreadId }-child`, depth: 2 }],
      channelId, parentThreadId,
    );
    const result = { label: 'worker', status: 'completed' as const, output, threadId: `${ parentThreadId }-child` };
    await registry.recordTaskCompletion(child.jobId, 0, result);
    return { jobId: child.jobId, entry: { jobId: child.jobId, taskIndex: 0, results: [result] } };
  }

  function fakeGraph(threadId: string, execute: (state: any) => Promise<void>) {
    vi.spyOn(agentDefinitionService, 'findBySlug').mockImplementation(async(slug: string) =>
      (slug === 'coding-manager' ? { slug, enabled: true, status: 'production', run_location: 'vm' } as any : null));
    vi.spyOn(GraphRegistry, 'getOrCreateAgentGraph').mockImplementation(async() => {
      const state = { metadata: { threadId, wsChannel: channelId, options: {}, agent: {} }, messages: [] as any[] };
      return { graph: { execute: vi.fn(async() => execute(state)) }, state } as any;
    });
  }

  it('a) a result the parent model already answered is not re-delivered when the turn later fails', async() => {
    // risk: duplicate delivery — the turn read the child result, then a later model/tool step threw; the
    // result was released, requeued and re-dispatched to the parent as if it were new.
    const threadId = 'deliver-once-answered-then-failed';
    const { jobId, entry } = await finishedChild(threadId, 'PR #1 merged');
    fakeGraph(threadId, async(state) => {
      state.messages.push({ id: 'reply', role: 'assistant', content: 'Got the worker result, reviewing.' });
      throw new Error('provider exploded on the next model call');
    });

    const instance = bareInstance();
    const dispatchSpy = vi.spyOn(instance as any, 'dispatchToAgent');
    await (instance as any).dispatchToAgent(channelId, 'sulla-desktop', inbox.formatCompletionBatch([entry]), threadId, undefined, 'coding-manager', 'system', {
      source: 'sub_agent_completion', completionEntries: [entry],
    });

    expect(dispatchSpy).toHaveBeenCalledTimes(1); // no follow-up turn re-handing the same result
    expect((await registry.getJob(jobId))?.tasks[0].completionDeliveredAt).toBeTruthy(); // durable ack kept
    expect(inbox.takeAgentCompletions(channelId, threadId)).toEqual([]);
  });

  it('b) a result the turn failed before any model reply is handed back for another turn after a backoff', async() => {
    // risk: data loss — the deliver-once guard must not swallow a result the parent never read;
    // risk: liveness — the retry must wait, not re-run a failing parent turn immediately.
    const threadId = 'deliver-once-failed-before-reply';
    const { jobId, entry } = await finishedChild(threadId, 'tests pass');
    let calls = 0;
    fakeGraph(threadId, async() => {
      calls++;
      if (calls === 1) throw new Error('provider unavailable');
    });

    const instance = bareInstance();
    const dispatchSpy = vi.spyOn(instance as any, 'dispatchToAgent');
    // Stand-in for handleCompletionWake: the backed-off retry re-enters through the idle dispatcher.
    inbox.registerCompletionIdleDispatcher((channel, thread) => {
      const entries = inbox.takeAgentCompletions(channel, thread);
      if (entries.length) void (instance as any).dispatchToAgent(channel, 'sulla-desktop', inbox.formatCompletionBatch(entries), thread, undefined, 'coding-manager', 'system', {
        source: 'sub_agent_completion', completionEntries: entries,
      });
    });
    await (instance as any).dispatchToAgent(channelId, 'sulla-desktop', inbox.formatCompletionBatch([entry]), threadId, undefined, 'coding-manager', 'system', {
      source: 'sub_agent_completion', completionEntries: [entry],
    });
    expect(calls).toBe(1); // no immediate re-run of the failing turn

    await vi.waitFor(() => expect(calls).toBe(2), { timeout: 5_000, interval: 25 });
    await vi.waitFor(() => expect(instance.hasActiveRun(channelId, threadId)).toBe(false), { timeout: 2_000, interval: 10 });
    expect(dispatchSpy).toHaveBeenCalledTimes(2);
    expect(dispatchSpy.mock.calls[1][7]).toMatchObject({ source: 'sub_agent_completion', completionEntries: [expect.objectContaining({ jobId })] });
    expect((await registry.getJob(jobId))?.tasks[0].completionDeliveredAt).toBeTruthy();
  });

  it('c) a result deferred because the parent is busy stays queued instead of being dropped', async() => {
    // risk: stranded result — the deferred path re-added an already-claimed entry with enqueue, which
    // treats it as a duplicate of its own claim and drops it; the recovery sweep is dropped the same way.
    const threadId = 'deliver-once-busy-parent';
    const { entry } = await finishedChild(threadId, 'blocked on review');
    fakeGraph(threadId, async() => undefined);
    inbox.enqueueAgentCompletion(channelId, threadId, entry);
    const claimed = inbox.takeAgentCompletions(channelId, threadId); // what handleCompletionWake does
    expect(claimed).toHaveLength(1);

    const instance = bareInstance();
    const liveAbort = new AbortService();
    (instance as any).activeAborts.set(`${ channelId }|${ threadId }`, liveAbort);
    const receipt = await (instance as any).dispatchToAgent(channelId, 'sulla-desktop', inbox.formatCompletionBatch(claimed), threadId, undefined, 'coding-manager', 'system', {
      source: 'sub_agent_completion', completionEntries: claimed,
    });

    expect(receipt).toBe('deferred');
    expect(liveAbort.aborted).toBe(false);
    expect(inbox.takeAgentCompletions(channelId, threadId)).toEqual([expect.objectContaining({ jobId: entry.jobId, taskIndex: 0 })]);
  });
  it('d) the busy drain drops a stale stall but preserves a same-task return', async() => {
    // risk: job/task-only dedupe can discard a terminal return in favor of its obsolete advisory.
    const threadId = 'deliver-once-stall-and-return';
    const { jobId, entry } = await finishedChild(threadId, 'real child return');
    const instance = bareInstance();
    const batches: { text: string; entries: unknown[] }[] = [];
    fakeGraph(threadId, async(state) => {
      const message = state.messages.at(-1);
      if (!batches.length) {
        batches.push({ text: message.content, entries: [] });
        inbox.enqueueAgentCompletion(channelId, threadId, {
          jobId, taskIndex: 0, results: [], notice: 'obsolete-stall', noticeKind: 'stall',
          stall: { childThread: 'settled-child', baseline: 'old' }, dedupeKey: `stall-test:${ jobId }`,
        });
        inbox.enqueueAgentCompletion(channelId, threadId, entry);
        return;
      }
      batches.push({ text: message.content, entries: message.metadata.completionEntries });
    });
    inbox.completionInboxStore.registerStallValidator(async() => false);
    await (instance as any).executeReadyTurn(channelId, 'sulla-desktop', 'current parent turn', threadId,
      undefined, 'coding-manager', 'system');
    await vi.waitFor(() => expect(batches).toHaveLength(2));
    expect(batches[1].text).toContain('real child return');
    expect(batches[1].text).not.toContain('obsolete-stall');
    expect(batches[1].entries).toEqual([entry]);
    expect((await registry.getJob(jobId))?.tasks[0].completionDeliveredAt).toBeTruthy();
  });


  // Story: A manager receives every substantive helper result once while its active turn keeps ownership
  // Asked: 2026-12-14 · Source: MESSAGE-WAKE-BRIEF.md W2/W4/W6
  // Catches: mixed completion vetting dropping claim metadata, injecting an empty steer, or acknowledging a failed handoff instead of bounded retry
  it('MF1 vets mixed completion claims before handing only substantive payload to the active owner', async() => {
    const threadId = 'mf1-vetted-active-owner';
    const { entry: eligible } = await finishedChild(threadId, 'eligible result');
    const stale = {
      jobId: 'stale-advisory', taskIndex: 0, results: [], notice: '', noticeKind: 'stall' as const,
      stall: { childThread: 'finished-child', baseline: 'old' }, dedupeKey: 'mf1-stale', queuedAtMs: 2,
    };
    const state: any = { metadata: { threadId, wsChannel: channelId, options: {}, agent: {} }, messages: [] };
    vi.spyOn(agentDefinitionService, 'findBySlug').mockResolvedValue({ slug: 'coding-manager', enabled: true, status: 'production', run_location: 'vm' } as any);
    vi.spyOn(GraphRegistry, 'getOrCreateAgentGraph').mockResolvedValue({ graph: { execute: vi.fn() }, state } as any);
    vi.spyOn(GraphRegistry, 'get').mockReturnValue({ graph: {} as any, state } as any);
    inbox.completionInboxStore.registerStallValidator(async() => false);

    const service = bareInstance() as any;
    service.activeCompletionConsumptions = new Map();
    service.activeAborts.set(`${ channelId }|${ threadId }`, new AbortService());
    const handedOff: any[] = [];
    const receipt = await service.dispatchToAgent(channelId, 'sulla-desktop', '', threadId, undefined, 'coding-manager', 'system', {
      source: 'sub_agent_completion', completionEntries: [stale, eligible], renderCompletionEntries: true,
    }, undefined, undefined, undefined, undefined, (entries: any[]) => handedOff.push(...entries));

    expect(receipt).toBe('deferred');
    expect(state.messages).toHaveLength(1);
    expect(state.messages[0].content).toContain('eligible result');
    expect(state.messages[0].content).not.toContain('stale-advisory');
    expect(state.messages[0].metadata.completionEntries).toEqual([eligible]);
    expect(handedOff).toEqual([eligible]);

    state.messages.length = 0;
    const emptyReceipt = await service.dispatchToAgent(channelId, 'sulla-desktop', '', threadId, undefined, 'coding-manager', 'system', {
      source: 'sub_agent_completion', completionEntries: [stale], renderCompletionEntries: true,
    }, undefined, undefined, undefined, undefined, (entries: any[]) => handedOff.push(...entries));
    expect(emptyReceipt).toBe('accepted');
    expect(state.messages).toEqual([]);
    expect(handedOff).toEqual([eligible]);

    const failed = (await finishedChild(threadId, 'retry me')).entry;
    const { agentCompletionProvider } = await import('../../../app/Providers/AgentCompletionServiceProvider');
    const retry = vi.spyOn(agentCompletionProvider.inbox, 'requeueAfterFailure');
    vi.mocked(GraphRegistry.get).mockReturnValue(undefined);
    Object.assign(service, {
      completionWakeFlights: new Map(), completionWakeSettlements: new Set(), recoveryAbort: new AbortController(),
    });
    inbox.enqueueAgentCompletion(channelId, threadId, failed);
    await expect(service.handleCompletionWake(channelId, threadId)).resolves.toBeUndefined();
    expect(retry).toHaveBeenCalledWith(channelId, threadId, expect.objectContaining({ jobId: failed.jobId }));
    expect(retry.mock.results[0].value).toBe(1_000);
    expect(inbox.takeAgentCompletions(channelId, threadId)).toEqual([]);
  });

  // Story: A parked manager receives a helper result that arrives while its wake turn is starting without waiting for the first handler to finish
  // Asked: 2026-12-14 · Source: MESSAGE-WAKE-BRIEF.md W4/W6
  // Catches: startup coalescing self-awaiting, losing the second result, or leaving it claimed after the live graph owns the thread
  it('MF2 drains a second startup arrival into the live graph before the original wake handler settles', async() => {
    const threadId = 'mf2-start-boundary';
    const first = (await finishedChild(threadId, 'first result')).entry;
    const second = (await finishedChild(threadId, 'second result')).entry;
    const started = { resolve: undefined as undefined | (() => void), promise: undefined as any };
    started.promise = new Promise<void>(resolve => { started.resolve = resolve });
    const finish = { resolve: undefined as undefined | (() => void), promise: undefined as any };
    finish.promise = new Promise<void>(resolve => { finish.resolve = resolve });
    const startupEntered = { resolve: undefined as undefined | (() => void), promise: undefined as any };
    startupEntered.promise = new Promise<void>(resolve => { startupEntered.resolve = resolve });
    const releaseStartup = { resolve: undefined as undefined | (() => void), promise: undefined as any };
    releaseStartup.promise = new Promise<void>(resolve => { releaseStartup.resolve = resolve });
    const state: any = { metadata: { threadId, wsChannel: channelId, options: {}, agent: {} }, messages: [] };
    const graph = { execute: vi.fn(async() => { started.resolve?.(); await finish.promise }) };
    vi.spyOn(agentDefinitionService, 'findBySlug').mockImplementation(async() => {
      startupEntered.resolve?.();
      await releaseStartup.promise;
      return { slug: 'coding-manager', enabled: true, status: 'production', run_location: 'vm' } as any;
    });
    vi.spyOn(GraphRegistry, 'getOrCreateAgentGraph').mockResolvedValue({ graph, state } as any);
    vi.spyOn(GraphRegistry, 'get').mockReturnValue({ graph, state } as any);
    const { parkedAgentRehydrator } = await import('../../../services/ParkedAgentRehydrator');
    vi.spyOn(parkedAgentRehydrator, 'isTerminalDelegatedThread').mockResolvedValue(false);
    vi.spyOn(parkedAgentRehydrator, 'resolve').mockResolvedValue(undefined);

    const service = bareInstance() as any;
    Object.assign(service, {
      activeCompletionConsumptions: new Map(), completionWakeFlights: new Map(), completionWakeSettlements: new Set(),
      recoveryAbort: new AbortController(), runLocationResolver: { resolve: () => 'vm' },
    });
    inbox.enqueueAgentCompletion(channelId, threadId, first);
    let originalSettled = false;
    const originalWake = service.handleCompletionWake(channelId, threadId);
    void originalWake.then(() => { originalSettled = true }, () => { originalSettled = true });
    await startupEntered.promise;
    inbox.enqueueAgentCompletion(channelId, threadId, second);
    let coalescedSettled = false;
    const coalescedWake = service.handleCompletionWake(channelId, threadId);
    void coalescedWake.then(() => { coalescedSettled = true }, () => { coalescedSettled = true });
    releaseStartup.resolve?.();

    try {
      await started.promise;
      await vi.waitFor(() => expect(state.messages.some((message: any) =>
        message.metadata?.completionEntries?.some((entry: any) => entry.jobId === second.jobId))).toBe(true));
      expect(originalSettled).toBe(false);
      expect(coalescedSettled).toBe(false);
      const secondSteer = state.messages.find((message: any) =>
        message.metadata?.completionEntries?.some((entry: any) => entry.jobId === second.jobId));
      const { markSteerDelivered } = await import('../../../utils/steerChannel');
      markSteerDelivered(secondSteer, 'api_prompt');
      expect(graph.execute).toHaveBeenCalledTimes(1);
    } finally {
      finish.resolve?.();
    }
    await expect(originalWake).resolves.toBeUndefined();
    await expect(coalescedWake).resolves.toBeUndefined();
    expect(inbox.takeAgentCompletions(channelId, threadId)).toEqual([]);
  });

});
