// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import '../../Support/TestHomeEnv';
import { MemoryChatHeartbeatStore } from '../../Support/MemoryChatHeartbeatStore';
import { MemoryHeartbeatStore } from '../../Support/MemoryHeartbeatStore';
import type { BaseThreadState } from '../../../nodes/Graph';
import type { ParkedAgentIdentity } from '../../../services/ParkedAgentRehydrator';

vi.mock('electron', () => ({ app: { getPath: () => '/tmp', getVersion: () => 'test', isPackaged: false }, safeStorage: {} }));
vi.mock('@pkg/main/SleepPreventionService', () => ({ acquireChatActivity: vi.fn(), releaseChatActivity: vi.fn() }));
vi.mock('../../../services/ModelProviderService', () => ({
  getModelProviderService: () => ({ isInitialized: () => true, getPrimaryProvider: () => 'codex' }),
}));

const channel = 'heartbeat-test-channel';
const humanChannel = 'chat-test-channel';
const threadId = 'heartbeat-restart-thread';
const minute = 60_000;
const route = async() => ({ channel });

async function fixture(saved: BaseThreadState | null = null) {
  const backend = await import('../../../services/BackendGraphWebSocketService');
  const { AgentOrchestratorMessageFormatter } = await import('../../../services/AgentOrchestratorMessageFormatter');
  const { ChatHeartbeatServiceProvider } = await import('../../../app/Providers/ChatHeartbeatServiceProvider');
  const { Graph } = await import('../../../nodes/Graph');
  const { GraphRegistry } = await import('../../../services/GraphRegistry');
  const { parkedAgentRehydrator } = await import('../../../services/ParkedAgentRehydrator');
  const { SullaSettingsModel } = await import('../../../database/models/SullaSettingsModel');
  const { AgentJobMessagingModel } = await import('../../../database/models/AgentJobMessagingModel');
  const { agentDefinitionService } = await import('../../../services/AgentDefinitionService');
  const { agentJobProvider } = await import('../../../app/Providers/AgentJobServiceProvider');
  const durable = await import('../../../nodes/ThreadStateStore');
  vi.spyOn(durable, 'loadThreadState').mockResolvedValue(saved);
  const save = vi.spyOn(durable, 'saveThreadState').mockResolvedValue(undefined);
  vi.spyOn(SullaSettingsModel, 'get').mockResolvedValue('');
  vi.spyOn(AgentJobMessagingModel, 'pendingMessagesForThread').mockResolvedValue([]);
  const definition = vi.spyOn(agentDefinitionService, 'findBySlug').mockResolvedValue(null);
  vi.spyOn(agentJobProvider.workSleepPrevention, 'chatRunStarted').mockImplementation(() => {});
  vi.spyOn(agentJobProvider.workSleepPrevention, 'chatRunEnded').mockImplementation(() => {});
  const terminal = vi.spyOn(parkedAgentRehydrator, 'isTerminalDelegatedThread').mockResolvedValue(false);
  const parked = vi.spyOn(parkedAgentRehydrator, 'resolve').mockResolvedValue(null);
  const { agentExecutionReadiness } = await import('../../../services/AgentExecutionReadiness');
  const readiness = vi.spyOn(await import('../../../services/AgentExecutionReadiness'), 'waitForAutomaticAgentExecution').mockResolvedValue(undefined);
  vi.spyOn(agentExecutionReadiness, 'wait').mockResolvedValue(undefined);
  vi.spyOn((await import('../../../services/WorkerModelRouting')).workerModelRouting, 'newRoute').mockResolvedValue(undefined);
  const firstDelivered = vi.spyOn(agentJobProvider.jobs, 'markTaskCompletionFirstDelivered').mockResolvedValue(true);
  const delivered = vi.spyOn(agentJobProvider.service, 'markTaskCompletionDelivered').mockResolvedValue(undefined);

  // Run the real transport admission, graph registry and inbox. Stop at the
  // execution boundary rather than invoking an external model or container.
  const execute = vi.spyOn(Graph.prototype, 'execute').mockImplementation(async state => state);
  const activeAborts = new Map();
  const service: InstanceType<typeof backend.BackendGraphWebSocketService> = Object.assign(
    Object.create(backend.BackendGraphWebSocketService.prototype), {
      recoveryAbort: new AbortController(),
      activeAborts,
      orchestratorMessageFormatter: new AgentOrchestratorMessageFormatter(),
      readinessWaits: new Map(),
      dispatchedRuns: new Set(),
      activeCompletionConsumptions: new Map(),
      resumeContexts: new Map(),
      humanSendReceipts: new Map(),
      cancelledHumanSends: new Set(),
      humanSendInFlight: new Set(),
      humanSendWaitRecorder: { accepted: vi.fn() },
      resolveRunLocation: () => 'vm',
      wsService: { send: vi.fn() },
    });
  vi.spyOn(backend, 'getBackendGraphWebSocketService').mockReturnValue(service);
  const wake = vi.spyOn(service, 'wakeChatHeartbeat');
  const records = new MemoryChatHeartbeatStore();
  const makeAuthority = () => new ChatHeartbeatServiceProvider({ records, jobHeartbeats: new MemoryHeartbeatStore() }).scheduler();
  const sendHuman = (target = humanChannel) => (service as any).handleChannelMessage(target, 'sulla-desktop', {
    type: 'user_message',
    data: { content: 'Keep this human input', threadId, humanSend: { sendId: 'cross-channel-human' } },
  });
  const stop = (target: string) => (service as any).handleChannelMessage(target, 'sulla-desktop', {
    type: 'stop_run', data: { threadId },
  });
  return { makeAuthority, definition, execute, GraphRegistry, wake, activeAborts, readiness, sendHuman, stop, service, save, firstDelivered, delivered, parked, terminal };
}

describe('backend chat-heartbeat dispatch', () => {
  beforeEach(() => { vi.useFakeTimers(); vi.setSystemTime(10_000) });
  afterEach(async() => {
    const { GraphRegistry } = await import('../../../services/GraphRegistry');
    const { clearCompletionInboxes } = await import('../../../services/AgentCompletionInbox');
    GraphRegistry.delete(threadId);
    clearCompletionInboxes();
    vi.restoreAllMocks();
    vi.clearAllTimers();
    vi.useRealTimers();
  });

  it('does not report a parked delegated runner as an active heartbeat owner', async() => {
    // risk: a parent waiting on child results stays heartbeat-paused until its 6-hour expiry.
    const { BackendGraphWebSocketService } = await import('../../../services/BackendGraphWebSocketService');
    const backend = await import('../../../services/BackendGraphWebSocketService');
    const { GraphRegistry } = await import('../../../services/GraphRegistry');
    const { agentJobLifecycle } = await import('../../../services/AgentJobLifecycleService');
    const webSocketClient = await import('../../../services/WebSocketClientService');
    // The dispatch wrapper can remain registered while a delegated runner is parked in waitForWake().
    // Suppress service startup here; this ownership probe only needs its in-memory active-run map.
    vi.spyOn(webSocketClient, 'getWebSocketClientService').mockReturnValue({
      connect: vi.fn(), onMessage: vi.fn(() => undefined), send: vi.fn(),
    } as any);
    const initialize = vi.spyOn(BackendGraphWebSocketService.prototype as any, 'initialize').mockImplementation(() => {});
    const service = backend.getBackendGraphWebSocketService() as any;
    initialize.mockRestore();
    const activeRunKey = `heartbeat-test-channel|${ threadId }`;
    service.activeAborts.set(activeRunKey, new AbortController());
    vi.spyOn(GraphRegistry, 'get').mockReturnValue({ state: {
      metadata: { runtimeRunnerActive: true, delegatedRunActive: false },
    } } as any);
    vi.spyOn(agentJobLifecycle, 'hasLiveWaiter').mockReturnValue(true);

    try {
      expect(BackendGraphWebSocketService.isThreadExecutionOwned(threadId)).toBe(false);
    } finally {
      service.activeAborts.delete(activeRunKey);
    }
  });

  it('routes an explicit interrupted-reply retry to the requested thread', async() => {
    // risk: the visible retry affordance could silently no-op on the main-process graph path.
    const f = await fixture();
    const state = { metadata: { threadId, graphAbort: 'interrupted' } } as any;
    vi.spyOn(f.GraphRegistry, 'get').mockReturnValue({ state } as any);
    const dispatch = vi.fn(async() => 'accepted');
    (f.service as any).dispatchToAgent = dispatch;

    await (f.service as any).handleChannelMessage('sulla-desktop', 'sulla-desktop', {
      type: 'continue_run', data: { threadId },
    });

    expect(dispatch).toHaveBeenCalledWith(
      'sulla-desktop', 'sulla-desktop', '', threadId, undefined, undefined, 'system', { source: 'interrupted_retry' },
    );
  });

  it.each(['empty', 'mismatched'] as const)('runs the first due wake once after restart with %s graph state', async cache => {
    // risk: allocation leaves cycleComplete=false before ownership, self-fencing every beat.
    const saved = cache === 'mismatched' ? {
      messages: [{ role: 'user', content: 'Previous chat turn' }],
      metadata: { agentId: 'old-agent', wsChannel: channel, cycleComplete: true },
    } as BaseThreadState : null;
    const f = await fixture(saved);
    await f.makeAuthority().configure(threadId, { intervalMinutes: 1, message: 'Check progress' }, route);
    // A process restart cancels timers, but it does not rewind wall time.
    const restartedAt = Date.now();
    vi.clearAllTimers();
    vi.setSystemTime(restartedAt);
    const authority = f.makeAuthority();
    await authority.hydrate();

    expect(f.GraphRegistry.get(threadId)).toBeNull();
    await vi.advanceTimersByTimeAsync(minute);
    expect(f.wake).toHaveBeenCalledTimes(1);
    await expect(f.wake.mock.results[0].value).resolves.toBe(true);
    expect(f.execute).toHaveBeenCalledTimes(1);
    const [state, entry] = f.execute.mock.calls[0] as [BaseThreadState, string];
    expect(entry).toBe('input_handler');
    expect(state.messages.at(-1)?.metadata?.source).toBe('agent_heartbeat');
    if (saved) expect(state.messages[0]?.content).toBe('Previous chat turn');
  });

  it('routes a targetless wake to the authenticated parked task identity', async() => {
    // risk: an unresolved/stale task-link fallback reaches dispatch without delegated identity and is deferred.
    const f = await fixture();
    const { ChatHeartbeatServiceProvider } = await import('../../../app/Providers/ChatHeartbeatServiceProvider');
    const { ChatHeartbeatDeliveryService } = await import('../../../services/ChatHeartbeatDeliveryService');
    const { resolveLaunchModelPrecedence } = await import('../../../languagemodels/modelPrecedence');
    const task = { threadId, status: 'parked', agentId: 'worker' };
    const identity = {
      agentId: 'worker', job: { jobId: 'authenticated-job', status: 'parked', parentChannel: 'owning-channel', tasks: [task] },
      task, taskIndex: 0, modelPrecedence: resolveLaunchModelPrecedence({}),
    } as ParkedAgentIdentity;
    f.parked.mockImplementation(async requestedThread => requestedThread === threadId ? identity : null);
    const { agentJobLifecycle } = await import('../../../services/AgentJobLifecycleService');
    vi.spyOn(agentJobLifecycle, 'beginWakeTurn').mockResolvedValue(undefined);
    vi.spyOn(agentJobLifecycle, 'endDormantWakeTurn').mockResolvedValue(undefined);
    const provider = new ChatHeartbeatServiceProvider({
      records: new MemoryChatHeartbeatStore(), jobHeartbeats: new MemoryHeartbeatStore(), getJob: async() => undefined,
      taskForThread: async() => { throw new Error('task link unavailable'); },
    });
    const route = await provider.route(threadId, 'authenticated-caller-channel');
    expect(route).toEqual({ channel: 'authenticated-caller-channel' });
    const delivery = new ChatHeartbeatDeliveryService({
      getJob: async() => undefined,
      wakeParkedAgent: (wakeChannel, wakeThread, wakeMessage, agentId, metadata, options) =>
        f.service.wakeParkedAgent(wakeChannel, wakeThread, wakeMessage, agentId, metadata, options),
      wakeChat: (wakeChannel, wakeThread, wakeMessage, intervalMinutes, options) =>
        f.service.wakeChatHeartbeat(wakeChannel, wakeThread, wakeMessage, intervalMinutes, options),
      send: async() => false,
      now: Date.now,
    });

    const delivered = await delivery.deliver(route.channel, threadId, 'Check the resumed work', 5, route.target, {
      canDispatch: () => true, actor: 'agent', changedAt: Date.now(),
    });

    expect(delivered).toBe(true);
    expect(f.execute).toHaveBeenCalledTimes(1);
    const state = f.execute.mock.calls[0][0] as BaseThreadState;
    expect(state.metadata).toMatchObject({
      wsChannel: 'owning-channel', agentId: 'worker', delegatedJobId: 'authenticated-job', delegatedTaskIndex: 0,
    });
    expect(state.messages.at(-1)?.content).toContain('Check the resumed work');
  });

  it('does not dispatch a targetless heartbeat into a terminal historical thread', async() => {
    // risk: a stale heartbeat route resurrects a stopped or completed delegated task.
    const f = await fixture();
    f.terminal.mockResolvedValue(true);
    f.parked.mockResolvedValue(null);

    await expect(f.service.wakeChatHeartbeat(channel, threadId, 'Do not resurrect', 5, {
      canDispatch: () => true,
    })).resolves.toBe(false);

    expect(f.execute).not.toHaveBeenCalled();
  });

  it.each(['human', 'heartbeat'] as const)('keeps one graph owner when %s starts first on another channel', async first => {
    // risk: one window overwrites the live graph's response channel/abort or drops the human send.
    const f = await fixture();
    const authority = f.makeAuthority();
    await authority.configure(threadId, { intervalMinutes: 1, message: 'Check progress' }, route);
    let releaseFirst!: () => void;
    const firstSettles = new Promise<void>(resolve => { releaseFirst = resolve });
    f.execute.mockImplementationOnce(async state => { await firstSettles; return state });

    if (first === 'human') await f.sendHuman();
    await vi.advanceTimersByTimeAsync(first === 'heartbeat' ? minute : 0);
    expect(f.execute).toHaveBeenCalledTimes(1);
    const state = f.execute.mock.calls[0][0] as BaseThreadState;
    const owner = first === 'heartbeat' ? channel : humanChannel;
    const abort = state.metadata.options.abort;
    expect(state.metadata.wsChannel).toBe(owner);
    let releaseSave!: () => void;
    f.save.mockImplementationOnce(() => new Promise(resolve => {
      releaseSave = resolve;
    }));
    try {
      if (first === 'heartbeat') {
        await f.sendHuman();
        await vi.advanceTimersByTimeAsync(0);
        expect(f.execute).toHaveBeenCalledTimes(1);
        expect(state.messages.some(message => message.metadata?.humanSendId === 'cross-channel-human')).toBe(false);
        expect((f.service as any).wsService.send.mock.calls.some(([target, event]: any[]) =>
          target === humanChannel && event.type === 'human_send_receipt')).toBe(false);
      } else {
        // Use the real backend entry point with its instance-level ownership
        // fence while the ordinary graph really is in flight on another channel.
        await expect(f.service.wakeChatHeartbeat(channel, threadId, 'Competing beat', 1, { canDispatch: () => true })).resolves.toBe(false);
        expect(f.execute).toHaveBeenCalledTimes(1);
      }
      expect(state.metadata.wsChannel).toBe(owner);
      expect(state.metadata.options.abort).toBe(abort);
      expect(abort?.signal.aborted).toBe(false);
      expect([...f.activeAborts.keys()]).toEqual([`${ owner }|${ threadId }`]);
    } finally {
      releaseFirst();
      try {
        await vi.advanceTimersByTimeAsync(0);
        expect(releaseSave).toBeTypeOf('function');
        expect(f.activeAborts.size).toBe(0);
        if (first === 'human') {
          // Even after activeAborts is clear, this turn still owns the save.
          await expect(f.service.wakeChatHeartbeat(channel, threadId, 'Beat during save', 1, { canDispatch: () => true }))
            .resolves.toBe(false);
        }
        expect(f.execute).toHaveBeenCalledTimes(1);
      } finally {
        releaseSave?.();
      }
    }
    await vi.advanceTimersByTimeAsync(0);
    if (first === 'heartbeat') {
      await expect(f.wake.mock.results[0].value).resolves.toBe(true);
      expect(f.execute).toHaveBeenCalledTimes(2);
      expect(f.execute.mock.calls[1][0]).toBe(state);
      expect(state.metadata.wsChannel).toBe(humanChannel);
      expect(state.metadata.options.abort).not.toBe(abort);
      expect((f.service as any).wsService.send).toHaveBeenCalledWith(humanChannel, expect.objectContaining({
        type: 'human_send_receipt',
        data: expect.objectContaining({ sendId: 'cross-channel-human', status: 'accepted' }),
      }));
    }
    expect(state.messages.filter(message => message.metadata?.humanSendId === 'cross-channel-human')
      .map(message => message.content)).toEqual(['Keep this human input']);
  });

  it('releases the heartbeat thread before a reentrant inbox dispatch completes', async() => {
    // risk: inbox flush waits for a dispatch that waits for the heartbeat to release ownership.
    const f = await fixture();
    const inboxDelivery = vi.fn(async() => (f.service as any).handleChannelMessage(channel, 'sulla-desktop', {
      type: 'user_message', data: { content: 'Queued input', threadId, metadata: { inputSource: 'system' } },
    }));
    (f.service as any).agentInbox = { flush: vi.fn().mockImplementationOnce(inboxDelivery).mockResolvedValue(undefined) };
    const wake = f.service.wakeChatHeartbeat(channel, threadId, 'Check progress', 1, { canDispatch: () => true });
    await vi.advanceTimersByTimeAsync(0);
    await expect(wake).resolves.toBe(true);
    expect(inboxDelivery).toHaveBeenCalledTimes(1);
    await inboxDelivery.mock.results[0].value;
    expect(f.execute).toHaveBeenCalledTimes(2);
    expect(f.execute.mock.calls[1][0].messages.at(-1)?.content).toBe('Queued input');
  });

  it('stops a heartbeat before it registers its graph abort handle', async() => {
    // risk: a stopped automatic turn launches once its pending setup returns.
    const f = await fixture();
    let releaseDefinition!: () => void;
    f.definition.mockImplementationOnce(() => new Promise(resolve => {
      releaseDefinition = () => resolve(null);
    }));
    const wake = f.service.wakeChatHeartbeat(channel, threadId, 'Check progress', 1, { canDispatch: () => true });
    try {
      await vi.advanceTimersByTimeAsync(0);
      expect(releaseDefinition).toBeTypeOf('function');
      expect(f.activeAborts.size).toBe(0);
      await f.stop(channel);
    } finally {
      releaseDefinition?.();
    }
    await expect(wake).resolves.toBe(false);
    expect(f.execute).not.toHaveBeenCalled();
  });

  it('cancels a waiting human turn without aborting the heartbeat on the other channel', async() => {
    // risk: Stop affects the wrong owner or a cancelled send executes after Stop.
    const f = await fixture();
    let releaseHeartbeat!: () => void;
    const heartbeatSettles = new Promise<void>(resolve => { releaseHeartbeat = resolve });
    f.execute.mockImplementationOnce(async state => { await heartbeatSettles; return state });
    const wake = f.service.wakeChatHeartbeat(channel, threadId, 'Check progress', 1, { canDispatch: () => true });
    try {
      await vi.advanceTimersByTimeAsync(0);
      expect(f.execute).toHaveBeenCalledTimes(1);
      await f.sendHuman();
      await vi.advanceTimersByTimeAsync(0);
      await f.stop(humanChannel);
      await vi.advanceTimersByTimeAsync(0);
      expect(f.execute.mock.calls[0][0].metadata.options.abort?.signal.aborted).toBe(false);
      expect((f.service as any).wsService.send).toHaveBeenCalledWith(humanChannel, expect.objectContaining({
        type: 'human_send_receipt',
        data: expect.objectContaining({ sendId: 'cross-channel-human', status: 'rejected' }),
      }));
    } finally {
      releaseHeartbeat();
    }
    await expect(wake).resolves.toBe(true);
    expect(f.execute).toHaveBeenCalledTimes(1);
  });

  it('releases backend ownership when the dormant heartbeat cannot settle its job', async() => {
    // risk: persistent stale abort ownership blocks subsequent heartbeats and misroutes human sends.
    const f = await fixture();
    const { agentJobLifecycle } = await import('../../../services/AgentJobLifecycleService');
    const { resolveLaunchModelPrecedence } = await import('../../../languagemodels/modelPrecedence');
    const task = { threadId, status: 'parked' };
    f.parked.mockResolvedValue({
      agentId: 'sulla-desktop',
      job: { jobId: 'parked-job', tasks: [task] },
      task, taskIndex: 0, modelPrecedence: resolveLaunchModelPrecedence({}),
    } as ParkedAgentIdentity);
    vi.spyOn(agentJobLifecycle, 'beginWakeTurn').mockResolvedValue(undefined);
    const settlement = vi.spyOn(agentJobLifecycle, 'endDormantWakeTurn').mockRejectedValueOnce(new Error('Job store unavailable'));
    // Attach the rejection handler before advancing the clock or awaiting any work.
    await expect(f.service.wakeParkedAgent(channel, threadId, 'Check progress', 'sulla-desktop', {
      delegatedJobId: 'parked-job', delegatedTaskIndex: 0,
    }, { canDispatch: () => true, readinessSignal: new AbortController().signal })).rejects.toThrow('Job store unavailable');
    expect(settlement).toHaveBeenCalledExactlyOnceWith('parked-job', 0);
    expect(f.execute).toHaveBeenCalledTimes(1);
    expect(f.activeAborts.size).toBe(0);
    f.parked.mockResolvedValue(null);
    await f.sendHuman();
    await vi.advanceTimersByTimeAsync(0);
    expect(f.execute).toHaveBeenCalledTimes(2);
    expect(f.execute.mock.calls[1][0].metadata.wsChannel).toBe(humanChannel);
  });

  it.each(['OFF', 'revision change', 'expiry'] as const)('lets the next human turn consume and acknowledge the completion after %s', async winner => {
    // risk: a deferred beat claims an unrelated child completion and its actual consumer never sees it.
    const { enqueueAgentCompletionQuietly, takeAgentCompletions } = await import('../../../services/AgentCompletionInbox');
    const f = await fixture();
    const completion = { jobId: 'child', taskIndex: 0, results: [] };
    enqueueAgentCompletionQuietly(channel, threadId, completion);
    const authority = f.makeAuthority();
    const enabled = await authority.configure(threadId, { intervalMinutes: 1, message: 'Check progress' }, route);

    let releaseDefinition!: () => void;
    f.definition.mockImplementationOnce(() => new Promise(resolve => {
      releaseDefinition = () => resolve(null);
    }));
    try {
      await vi.advanceTimersByTimeAsync(minute);
      expect(f.readiness).toHaveBeenCalledTimes(1);
      expect(f.wake).toHaveBeenCalledTimes(1);
      expect(releaseDefinition).toBeTypeOf('function');
      if (winner === 'OFF') {
        const off = await authority.configure(threadId, { intervalMinutes: 0 }, route);
        expect(off.enabled).toBe(false);
        expect(off.revision).toBeGreaterThan(enabled.revision ?? 0);
      } else if (winner === 'revision change') {
        const updated = await authority.configure(threadId, { intervalMinutes: 2 }, route);
        expect(updated.enabled).toBe(true);
        expect(updated.revision).toBeGreaterThan(enabled.revision ?? 0);
      } else {
        expect(enabled.expiresAt).toBeGreaterThan(Date.now());
        // Advance wall time with setup still in flight; don't run intervening beats.
        vi.setSystemTime(enabled.expiresAt!);
      }
    } finally {
      releaseDefinition?.();
    }
    await expect(f.wake.mock.results[0].value).resolves.toBe(false);
    expect(f.execute).not.toHaveBeenCalled();
    expect(f.delivered).not.toHaveBeenCalled();
    const consumed: unknown[] = [];
    f.execute.mockImplementationOnce(async state => {
      consumed.push(state.messages.at(-1)?.metadata?.completionEntries);
      expect(f.delivered).not.toHaveBeenCalled();
      return state;
    });
    await f.sendHuman(channel);
    await vi.advanceTimersByTimeAsync(0);
    expect(f.execute).toHaveBeenCalledTimes(1);
    expect(consumed).toEqual([[expect.objectContaining(completion)]]);
    expect(f.firstDelivered).toHaveBeenCalledExactlyOnceWith('child', 0, expect.any(Number));
    expect(f.delivered).toHaveBeenCalledExactlyOnceWith('child', 0);
    expect(takeAgentCompletions(channel, threadId)).toEqual([]);
    expect(enqueueAgentCompletionQuietly(channel, threadId, completion)).toBe(false);
  });
});
