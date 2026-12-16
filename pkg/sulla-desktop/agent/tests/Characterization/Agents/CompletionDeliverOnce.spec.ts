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
import { AbortService } from '../../../services/AbortService';
import { ChatRunLoopGuard } from '../../../services/ChatRunLoopGuard';

// The run path awaits automatic-execution readiness (services, database, vault),
// which never opens in a test process; skip it as ParkedManagerInProcessWake does.
vi.mock('../../../services/AgentExecutionReadiness', async(importOriginal) => ({
  ...await importOriginal<typeof import('../../../services/AgentExecutionReadiness')>(),
  waitForAutomaticAgentExecution: async() => {},
}));
vi.mock('../../../../main/SleepPreventionService', () => ({ acquireChatActivity: () => {}, releaseChatActivity: () => {} }));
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
  let settingsDirectory: string | undefined;
  let registry: typeof import('../../../tools/agents/jobRegistry');
  let inbox: typeof import('../../../services/AgentCompletionInbox');
  let BackendGraphWebSocketService: typeof import('../../../services/BackendGraphWebSocketService').BackendGraphWebSocketService;
  let GraphRegistry: typeof import('../../../services/GraphRegistry').GraphRegistry;
  let agentDefinitionService: typeof import('../../../services/AgentDefinitionService').agentDefinitionService;

  beforeAll(async() => {
    // The dispatch path reads model routing through the settings model; outside the
    // app it has no installation file, so give it an isolated one (as ParkedManagerInProcessWake does).
    settingsDirectory = await mkdtemp(join(tmpdir(), 'sulla-completion-deliver-once-'));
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
    inbox = await import('../../../services/AgentCompletionInbox');
    BackendGraphWebSocketService = (await import('../../../services/BackendGraphWebSocketService')).BackendGraphWebSocketService;
    GraphRegistry = (await import('../../../services/GraphRegistry')).GraphRegistry;
    agentDefinitionService = (await import('../../../services/AgentDefinitionService')).agentDefinitionService;
  }, 60_000);
  afterAll(async() => {
    await database.dispose();
    if (settingsDirectory) await rm(settingsDirectory, { recursive: true, force: true });
  });
  // Keep the scripted graphs independent of persisted user model settings.
  beforeEach(() => { vi.spyOn(modelRouter, 'getEditableState').mockResolvedValue(recommendedState()) });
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
    // Class-field initializers skipped by Object.create; the run path reads both.
    (instance as any).activeCompletionConsumptions = new Map();
    (instance as any).completionWakeFlights = new Map();
    (instance as any).completionWakeSettlements = new Set();
    (instance as any).messageWakeAttempts = new Map();
    (instance as any).recoveryAbort = new AbortController();
    // Constructor-assigned collaborators the dispatch path reads (same seeds as ParkedManagerInProcessWake).
    (instance as any).chatRunLoopGuard = new ChatRunLoopGuard();
    (instance as any).runLocationResolver = { resolve: () => 'vm' };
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

  it('a) a result answered before the turn fails is not immediately re-delivered and remains recoverable', async() => {
    // risk: data loss — a model reply is not a durable acknowledgement; a crash before the parent
    // checkpoint must leave this completion eligible for AgentCompletionRecoveryService.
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

    expect(dispatchSpy).toHaveBeenCalledTimes(1); // no immediate follow-up turn re-handing the same result
    expect(inbox.takeAgentCompletions(channelId, threadId)).toEqual([]);
    const afterFailedTurn = await registry.getJob(jobId);
    expect(afterFailedTurn?.tasks[0].completionDeliveredAt).toBeFalsy();
    expect(afterFailedTurn?.completionDeliveredAt).toBeFalsy();

    // Simulate startup/restart recovery before the durable parent checkpoint exists.
    inbox.registerCompletionIdleDispatcher(() => undefined);
    const { recoverPendingAgentCompletions } = await import('../../../services/AgentCompletionRecoveryService');
    await recoverPendingAgentCompletions();
    expect(inbox.takeAgentCompletions(channelId, threadId)).toMatchObject([
      expect.objectContaining({ jobId, taskIndex: 0 }),
    ]);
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
    // Only the delivery that owns the inbox claim may hand a failed result back,
    // so claim it exactly as handleCompletionWake does before dispatching.
    inbox.enqueueAgentCompletion(channelId, threadId, entry);
    const claimed = inbox.takeAgentCompletions(channelId, threadId);
    expect(claimed).toHaveLength(1);
    // Stand-in for handleCompletionWake: the backed-off retry re-enters through the idle dispatcher.
    inbox.registerCompletionIdleDispatcher((channel, thread) => {
      const entries = inbox.takeAgentCompletions(channel, thread);
      if (entries.length) void (instance as any).dispatchToAgent(channel, 'sulla-desktop', inbox.formatCompletionBatch(entries), thread, undefined, 'coding-manager', 'system', {
        source: 'sub_agent_completion', completionEntries: entries,
      });
    });
    await (instance as any).dispatchToAgent(channelId, 'sulla-desktop', inbox.formatCompletionBatch(claimed), threadId, undefined, 'coding-manager', 'system', {
      source: 'sub_agent_completion', completionEntries: claimed,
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
    expect(batches[1].entries).toMatchObject([entry]);
    expect((await registry.getJob(jobId))?.tasks[0].completionDeliveredAt).toBeTruthy();
  });

});
