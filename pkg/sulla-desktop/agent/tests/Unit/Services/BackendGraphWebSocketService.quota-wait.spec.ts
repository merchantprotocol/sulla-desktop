// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Praxeic Inc.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import '../../Support/TestHomeEnv';
import { HeartbeatThreadIdentity } from '../../../services/HeartbeatThreadIdentity';
import { resolveLaunchModelPrecedence } from '../../../languagemodels/modelPrecedence';
import { InMemoryQuotaGateStore } from '../../../languagemodels/quota';
import { ProviderQuotaGateHolder } from '../../../languagemodels/quota/ProviderQuotaGateHolder';
import { ProviderQuotaWaitActive } from '../../../languagemodels/quota/ProviderQuotaWaitActive';

vi.mock('electron', () => ({ app: { getPath: () => '/tmp', getVersion: () => 'test', isPackaged: false }, safeStorage: {} }));
vi.mock('@pkg/main/SleepPreventionService', () => ({ acquireChatActivity: vi.fn(), releaseChatActivity: vi.fn() }));
vi.mock('../../../services/ModelProviderService', () => ({
  getModelProviderService: () => ({ isInitialized: () => true, getPrimaryProvider: () => 'claude-code' }),
}));

const channel = 'sulla-desktop';
const threadId = 'quota-wait-container-thread';

async function createServiceFixture() {
  const backend = await import('../../../services/BackendGraphWebSocketService');
  const { AgentOrchestratorMessageFormatter } = await import('../../../services/AgentOrchestratorMessageFormatter');
  const { ChatRunLoopGuard } = await import('../../../services/ChatRunLoopGuard');
  const { ConsumedInputRegistry } = await import('../../../services/ConsumedInputRegistry');
  const { ParentInputWaitRecorder } = await import('../../../services/ParentInputWaitRecorder');
  const { GraphRegistry } = await import('../../../services/GraphRegistry');
  const { parkedAgentRehydrator } = await import('../../../services/ParkedAgentRehydrator');
  const { SullaSettingsModel } = await import('../../../database/models/SullaSettingsModel');
  const { AgentJobMessagingModel } = await import('../../../database/models/AgentJobMessagingModel');
  const { agentDefinitionService } = await import('../../../services/AgentDefinitionService');
  const { agentJobProvider } = await import('../../../app/Providers/AgentJobServiceProvider');
  const { agentJobLifecycle } = await import('../../../services/AgentJobLifecycleService');
  const { agentWaitProvider } = await import('../../../services/AgentWaitServices');
  const { agentExecutionReadiness } = await import('../../../services/AgentExecutionReadiness');
  const durable = await import('../../../nodes/ThreadStateStore');
  const { modelRouter } = await import('../../../languagemodels/modelRouter');
  const { workerModelRouting } = await import('../../../services/WorkerModelRouting');

  let storedState: any = null;
  vi.spyOn(durable, 'loadThreadState').mockImplementation(async () => storedState);
  vi.spyOn(durable, 'saveThreadState').mockImplementation(async state => {
    storedState = state;
  });

  const settings = new Map<string, unknown>();
  vi.spyOn(SullaSettingsModel, 'get').mockImplementation(async (key: string, defaultValue?: unknown) =>
    settings.has(key) ? settings.get(key) : (defaultValue ?? ''));
  vi.spyOn(SullaSettingsModel, 'set').mockImplementation(async (key: string, value: unknown) => {
    settings.set(key, value);
  });

  vi.spyOn(AgentJobMessagingModel, 'pendingMessagesForThread').mockResolvedValue([]);
  vi.spyOn(agentDefinitionService, 'findBySlug').mockResolvedValue(null);
  vi.spyOn(agentJobProvider.jobs, 'findByTaskThread').mockResolvedValue(undefined);
  vi.spyOn(agentJobProvider.workSleepPrevention, 'chatRunStarted').mockImplementation(() => {});
  vi.spyOn(agentJobProvider.workSleepPrevention, 'chatRunEnded').mockImplementation(() => {});
  vi.spyOn(parkedAgentRehydrator, 'isTerminalDelegatedThread').mockResolvedValue(false);
  vi.spyOn(parkedAgentRehydrator, 'terminalDelegatedTask').mockResolvedValue(undefined);
  const resolveParked = vi.spyOn(parkedAgentRehydrator, 'resolve').mockResolvedValue(null);
  vi.spyOn(agentExecutionReadiness, 'wait').mockResolvedValue(undefined);
  vi.spyOn(await import('../../../services/AgentExecutionReadiness'), 'waitForAutomaticAgentExecution').mockResolvedValue(undefined);
  vi.spyOn(workerModelRouting, 'newRoute').mockResolvedValue(undefined);
  vi.spyOn(agentJobLifecycle, 'beginWakeTurn').mockResolvedValue(undefined);
  vi.spyOn(agentJobLifecycle, 'endDormantWakeTurn').mockResolvedValue(undefined);
  const parkTask = vi.spyOn(agentWaitProvider.parking, 'park').mockImplementation(
    async(parkJobId, taskIndex, request) => ({
      waitId: 'quota-wait-1',
      jobId: parkJobId,
      taskIndex,
      wakeAt: request.wakeAt,
      reason: request.reason,
      state: 'scheduled' as const,
    }),
  );

  const sent: Array<{ channel: string; msg: any }> = [];
  const consumedInputRegistry = new ConsumedInputRegistry();
  const waitRecorder = new ParentInputWaitRecorder(
    { log: vi.fn() }, Date.now, consumedInputRegistry, undefined, { acknowledge: vi.fn(async () => {}) },
  );

  const service: InstanceType<typeof backend.BackendGraphWebSocketService> = Object.assign(
    Object.create(backend.BackendGraphWebSocketService.prototype), {
      recoveryAbort:                new AbortController(),
      heartbeatThreadIdentityInstance: new HeartbeatThreadIdentity(),
      activeAborts:                 new Map(),
      orchestratorMessageFormatter: new AgentOrchestratorMessageFormatter(),
      readinessWaits:               new Map(),
      dispatchedRuns:               new Set(),
      activeCompletionConsumptions: new Map(),
      quotaWaitServiceRetries:      new Map(),
      chatRunLoopGuard:             new ChatRunLoopGuard(),
      consumedInputRegistry,
      parentInputWaitRecorder:      waitRecorder,
      resumeContexts:               new Map(),
      humanSendReceipts:            new Map(),
      humanSendDurability: new Map(),
      pendingChatTurns: {
        accept: vi.fn(async() => ({ accepted: true, dispatch: true, durable: true })),
        markCompleted: vi.fn(async() => undefined),
        markFailed: vi.fn(async() => undefined),
        cancel: vi.fn(async() => undefined),
      },
      runtimeLeaseService: { runtimeId: 'test-runtime', start() {}, stop: async() => {} },
      cancelledHumanSends:          new Set(),
      humanSendInFlight:            new Set(),
      humanSendWaitRecorder:        { accepted: vi.fn() },
      resolveRunLocation:           () => 'container',
      wsService:                    { send: vi.fn((targetChannel: string, msg: any) => { sent.push({ channel: targetChannel, msg }); }) },
      // Keep tests offline/isolated without spawning real QuotaWaitNotifier or DB queries.
      startQuotaWaitHandling:       vi.fn(async () => {}),
    });

  return {
    service,
    sent,
    settings,
    modelRouter,
    resolveParked,
    parkTask,
    GraphRegistry,
    getStoredState: () => storedState,
  };
}

describe('backend pre-graph quota wait parking', () => {
  beforeEach(() => {
    ProviderQuotaGateHolder.reset();
    vi.useFakeTimers();
    vi.setSystemTime(1_000_000);
  });

  afterEach(async () => {
    ProviderQuotaGateHolder.reset();
    vi.useRealTimers();
    vi.restoreAllMocks();
    const { GraphRegistry } = await import('../../../services/GraphRegistry');
    const { clearCompletionInboxes } = await import('../../../services/AgentCompletionInbox');
    GraphRegistry.delete(threadId);
    clearCompletionInboxes();
  });

  it('parks the chat and defers subsequent 1-minute heartbeats instead of emitting Agent error', async () => {
    const gate = ProviderQuotaGateHolder.configure({
      clock: { now: () => Date.now() },
      timer: { set: () => ({}), clear: () => {} },
      store: new InMemoryQuotaGateStore(),
      logger: { warn: () => {} },
    });
    await gate.init();
    const decision = gate.recordFailure('claude-code', undefined, {
      cli: 'claude-code', phase: 'provider', outcome: 'failed', reason: 'quota_usage', status: 429,
      code: 'usage_limit_reached', resetAfterSeconds: 1_800,
    });
    if (!decision.blocked) throw new Error('expected blocked quota decision');

    const f = await createServiceFixture();
    const resolveModel = vi.spyOn(f.modelRouter, 'resolve').mockRejectedValue(
      new ProviderQuotaWaitActive('claude-code', undefined, decision.untilMs, decision.reason, Date.now()),
    );

    const receipt = await f.service.dispatchToAgent(channel, 'sulla-desktop', 'Hello Claude', threadId);
    expect(receipt).toBe('accepted');
    expect(resolveModel).toHaveBeenCalledTimes(1);

    const errors = f.sent.filter(item =>
      item.msg?.type === 'assistant_message' && String(item.msg?.data?.content ?? '').includes('Agent error:'));
    expect(errors).toEqual([]);

    const notice = f.sent.find(item => item.msg?.type === 'assistant_message' && item.msg?.data?.kind === 'notice');
    expect(notice?.msg?.data?.content).toContain('Waiting for Claude quota reset');
    expect(notice?.msg?.data?.runEnded).toBe(true);

    const complete = f.sent.find(item => item.msg?.type === 'transfer_data' && item.msg?.data?.content === 'graph_execution_complete');
    expect(complete?.msg?.data?.thread_id).toBe(threadId);

    const state = f.GraphRegistry.get(threadId)?.state ?? f.getStoredState();
    expect(state?.metadata?.quotaWait).toMatchObject({ providerId: 'claude-code', untilMs: decision.untilMs });
    expect(state?.metadata?.agent).toMatchObject({ status: 'blocked' });
    expect(state?.metadata?.waitingForUser).toBe(true);

    // A subsequent 1-minute heartbeat must defer immediately without calling modelRouter again.
    const beatDelivered = await f.service.wakeChatHeartbeat(channel, threadId, 'Check progress', 1, {
      canDispatch: () => true,
    });
    expect(beatDelivered).toBe(false);
    expect(resolveModel).toHaveBeenCalledTimes(1);
    expect(f.sent.filter(item =>
      item.msg?.type === 'assistant_message' && String(item.msg?.data?.content ?? '').includes('Agent error:'))).toEqual([]);
  });

  it('parks a delegated task until the quota deadline instead of returning failed for a 1-minute retry', async () => {
    const gate = ProviderQuotaGateHolder.configure({
      clock: { now: () => Date.now() },
      timer: { set: () => ({}), clear: () => {} },
      store: new InMemoryQuotaGateStore(),
      logger: { warn: () => {} },
    });
    await gate.init();
    const decision = gate.recordFailure('claude-code', undefined, {
      cli: 'claude-code', phase: 'provider', outcome: 'failed', reason: 'quota_usage', status: 429,
      code: 'usage_limit_reached', resetAfterSeconds: 1_800,
    });
    if (!decision.blocked) throw new Error('expected blocked quota decision');

    const f = await createServiceFixture();
    f.resolveParked.mockResolvedValue({
      job: { jobId: 'job-quota', parentChannel: channel, tasks: [{ threadId, status: 'parked', agentId: 'sulla', metadata: {} }] } as any,
      taskIndex: 0,
      task: { threadId, status: 'parked', agentId: 'sulla', metadata: {} } as any,
      agentId: 'sulla',
      modelPrecedence: resolveLaunchModelPrecedence({}),
    });
    const resolveModel = vi.spyOn(f.modelRouter, 'resolve').mockRejectedValue(
      new ProviderQuotaWaitActive('claude-code', undefined, decision.untilMs, decision.reason, Date.now()),
    );

    const woken = await f.service.wakeParkedAgent(channel, threadId, 'Wake up', 'sulla', {
      source: 'agent_wait_timer',
    });
    expect(woken).toBe(true);
    expect(f.parkTask).toHaveBeenCalledOnce();
    const waitRequest = f.parkTask.mock.calls[0]?.[2];
    expect(waitRequest?.wakeAt.getTime()).toBeGreaterThanOrEqual(decision.untilMs);
    expect(f.sent.filter(item =>
      item.msg?.type === 'assistant_message' && String(item.msg?.data?.content ?? '').includes('Agent error:'))).toEqual([]);

    // Next 1-minute heartbeat skips the parked task before resolving any model.
    const beatDelivered = await f.service.wakeChatHeartbeat(channel, threadId, 'Check progress', 1, {
      canDispatch: () => true,
    });
    expect(beatDelivered).toBe(false);
    expect(resolveModel).toHaveBeenCalledTimes(1);
  });
});
