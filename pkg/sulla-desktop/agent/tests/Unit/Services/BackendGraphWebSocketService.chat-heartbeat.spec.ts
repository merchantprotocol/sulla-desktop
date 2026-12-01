// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import '../../Support/TestHomeEnv';
import { MemoryChatHeartbeatStore } from '../../Support/MemoryChatHeartbeatStore';
import { MemoryHeartbeatStore } from '../../Support/MemoryHeartbeatStore';
import type { BaseThreadState } from '../../../nodes/Graph';

vi.mock('electron', () => ({ app: { getPath: () => '/tmp', getVersion: () => 'test', isPackaged: false }, safeStorage: {} }));
vi.mock('@pkg/main/SleepPreventionService', () => ({ acquireChatActivity: vi.fn(), releaseChatActivity: vi.fn() }));
vi.mock('../../../services/ModelProviderService', () => ({
  getModelProviderService: () => ({ isInitialized: () => true, getPrimaryProvider: () => 'codex' }),
}));

const channel = 'heartbeat-test-channel';
const threadId = 'heartbeat-restart-thread';
const minute = 60_000;
const route = async() => ({ channel });

async function fixture(saved: BaseThreadState | null = null) {
  const backend = await import('../../../services/BackendGraphWebSocketService');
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
  vi.spyOn(durable, 'saveThreadState').mockResolvedValue(undefined);
  vi.spyOn(SullaSettingsModel, 'get').mockResolvedValue('');
  vi.spyOn(AgentJobMessagingModel, 'pendingMessagesForThread').mockResolvedValue([]);
  const definition = vi.spyOn(agentDefinitionService, 'findBySlug').mockResolvedValue(null);
  vi.spyOn(agentJobProvider.workSleepPrevention, 'chatRunStarted').mockImplementation(() => {});
  vi.spyOn(agentJobProvider.workSleepPrevention, 'chatRunEnded').mockImplementation(() => {});
  vi.spyOn(parkedAgentRehydrator, 'isTerminalDelegatedThread').mockResolvedValue(false);
  vi.spyOn(parkedAgentRehydrator, 'resolve').mockResolvedValue(null);
  const readiness = vi.spyOn(await import('../../../services/AgentExecutionReadiness'), 'waitForAutomaticAgentExecution').mockResolvedValue(undefined);

  // Run the real transport admission, graph registry and inbox. Stop at the
  // execution boundary rather than invoking an external model or container.
  const execute = vi.spyOn(Graph.prototype, 'execute').mockImplementation(async state => state);
  const activeAborts = new Map();
  const service: InstanceType<typeof backend.BackendGraphWebSocketService> = Object.assign(
    Object.create(backend.BackendGraphWebSocketService.prototype), {
      activeAborts,
      readinessWaits: new Map(),
      dispatchedRuns: new Set(),
      activeCompletionConsumptions: new Map(),
      resumeContexts: new Map(),
      resolveRunLocation: () => 'vm',
      wsService: { send: vi.fn() },
    });
  vi.spyOn(backend, 'getBackendGraphWebSocketService').mockReturnValue(service);
  const wake = vi.spyOn(service, 'wakeChatHeartbeat');
  const records = new MemoryChatHeartbeatStore();
  const makeAuthority = () => new ChatHeartbeatServiceProvider({ records, jobHeartbeats: new MemoryHeartbeatStore() }).scheduler();
  return { makeAuthority, definition, execute, GraphRegistry, wake, activeAborts, readiness };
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

  it.each(['OFF', 'competing run'] as const)('leaves the completion available when %s wins during wake setup', async winner => {
    // risk: a deferred beat steals an unrelated child completion from its real consumer.
    const { enqueueAgentCompletionQuietly, takeAgentCompletions } = await import('../../../services/AgentCompletionInbox');
    const { AbortService } = await import('../../../services/AbortService');
    const f = await fixture();
    enqueueAgentCompletionQuietly(channel, threadId, { jobId: 'child', taskIndex: 0, results: [] } as any);
    const authority = f.makeAuthority();
    const enabled = await authority.configure(threadId, { intervalMinutes: 1, message: 'Check progress' }, route);

    let releaseDefinition!: () => void;
    f.definition.mockImplementationOnce(() => new Promise(resolve => {
      releaseDefinition = () => resolve(null);
    }));
    const competing = new AbortService();
    try {
      await vi.advanceTimersByTimeAsync(minute);
      expect(f.readiness).toHaveBeenCalledTimes(1);
      expect(f.wake).toHaveBeenCalledTimes(1);
      expect(releaseDefinition).toBeTypeOf('function');
      if (winner === 'OFF') {
        const off = await authority.configure(threadId, { intervalMinutes: 0 }, route);
        expect(off.enabled).toBe(false);
        expect(off.revision).toBeGreaterThan(enabled.revision ?? 0);
      } else f.activeAborts.set(`another-channel|${ threadId }`, competing);
    } finally {
      releaseDefinition?.();
    }
    await expect(f.wake.mock.results[0].value).resolves.toBe(false);
    expect(f.execute).not.toHaveBeenCalled();
    expect(competing.signal.aborted).toBe(false);
    expect(takeAgentCompletions(channel, threadId)).toEqual([expect.objectContaining({ jobId: 'child', taskIndex: 0 })]);
  });
});
