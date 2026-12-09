// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import { afterEach, describe, expect, it, vi } from 'vitest';

vi.mock('electron', () => ({ app: { getPath: () => '/tmp', getVersion: () => 'test', isPackaged: false }, safeStorage: {} }));
vi.mock('@pkg/main/SleepPreventionService', () => ({ acquireChatActivity: vi.fn(), releaseChatActivity: vi.fn() }));
vi.mock('../../../services/ModelProviderService', () => ({
  getModelProviderService: () => ({ isInitialized: () => true, getPrimaryProvider: () => 'codex' }),
}));

afterEach(async() => {
  vi.restoreAllMocks();
  const { clearCompletionInboxes } = await import('../../../services/AgentCompletionInbox');
  clearCompletionInboxes();
});

describe('restart completion claim ownership', () => {
  it.each([
    ['generation mismatch', { generation: 1, status: 'running' }, 2, false],
    ['status mismatch', { generation: 2, status: 'parked' }, 2, false],
    ['pending decision', { generation: 2, status: 'running' }, 2, true],
  ])('leaves completions unclaimed when restart recovery is rejected for %s', async(_name, task, generation, pendingDecision) => {
    const channel = `restart-${ String(_name).replaceAll(' ', '-') }`;
    const threadId = `${ channel }-thread`;
    const { enqueueAgentCompletion, takeAgentCompletions } = await import('../../../services/AgentCompletionInbox');
    const completion = { jobId: `${ channel }-child`, taskIndex: 0, results: [] } as any;
    enqueueAgentCompletion(channel, threadId, completion);

    const { BackendGraphWebSocketService } = await import('../../../services/BackendGraphWebSocketService');
    const { parkedAgentRehydrator } = await import('../../../services/ParkedAgentRehydrator');
    vi.spyOn(await import('../../../services/GraphRegistry'), 'getAgentIdForTrigger').mockResolvedValue('builder');
    vi.spyOn(parkedAgentRehydrator, 'resolve').mockResolvedValue({
      job: { jobId: 'job-1' }, task: { ...task, returnedAt: undefined }, taskIndex: 3, agentId: 'builder',
    } as any);
    const service = Object.create(BackendGraphWebSocketService.prototype);
    Object.assign(service, {
      activeAborts:              new Map(),
      resumeContexts:            new Map(),
      recoveryAbort:             new AbortController(),
      deliveringDecisionThreads: new Set(),
      decisionThreadOwned:       () => false,
      hasPendingDecision:        vi.fn(() => Promise.resolve(pendingDecision)),
      wsService:                 { send: vi.fn() },
    });

    await expect(service.executeReadyTurn(channel, 'sulla-desktop', '', threadId, undefined, 'builder', 'system', {
      source: 'runtime_restart_recovery', delegatedJobId: 'job-1', delegatedTaskIndex: 3, generation,
    })).resolves.toBe('deferred');

    expect(takeAgentCompletions(channel, threadId)).toEqual([expect.objectContaining({ jobId: completion.jobId, taskIndex: 0 })]);
  });

  it('requeues a returned result when an idle parked parent wake is deferred, then suppresses duplicates after receipt', async() => {
    const channel = 'parked-parent-retry';
    const threadId = 'parked-parent-retry-thread';
    const entry = { jobId: 'parked-child', taskIndex: 0, results: [{ label: 'worker', status: 'completed', output: 'done', threadId: 'child' }] } as any;
    const inbox = await import('../../../services/AgentCompletionInbox');
    const { agentCompletionProvider } = await import('../../../app/Providers/AgentCompletionServiceProvider');
    inbox.clearCompletionInboxes();
    const wakeHints = vi.fn();
    inbox.registerCompletionIdleDispatcher(wakeHints);
    const pendingRetries: Array<() => void> = [];
    const inboxService = agentCompletionProvider.inbox as any;
    const originalBackoff = inboxService.backoff;
    inboxService.backoff = {
      isWaiting: () => false,
      schedule: (_key: string, retry: () => void) => { pendingRetries.push(retry); return 1_000; },
      clear: () => undefined,
    };

    try {
      const readiness = await import('../../../services/AgentExecutionReadiness');
      vi.spyOn(readiness, 'waitForAutomaticAgentExecution').mockResolvedValue();
      const { BackendGraphWebSocketService } = await import('../../../services/BackendGraphWebSocketService');
      const { GraphRegistry } = await import('../../../services/GraphRegistry');
      const { parkedAgentRehydrator } = await import('../../../services/ParkedAgentRehydrator');
      vi.spyOn(GraphRegistry, 'get').mockReturnValue(undefined);
      vi.spyOn(parkedAgentRehydrator, 'isTerminalDelegatedThread').mockResolvedValue(false);
      vi.spyOn(parkedAgentRehydrator, 'resolve').mockResolvedValue(null);
      inbox.enqueueAgentCompletion(channel, threadId, entry);

      const service = Object.create(BackendGraphWebSocketService.prototype);
      const dispatch = vi.fn().mockResolvedValueOnce('deferred').mockResolvedValueOnce('accepted');
      Object.assign(service, {
        recoveryAbort: new AbortController(),
        completionHandoff: { deliver: vi.fn(async() => false) },
        hasActiveRun: vi.fn(() => false),
        dispatchToAgent: dispatch,
      });

      await service.handleCompletionWake(channel, threadId);
      await vi.waitFor(() => expect(dispatch).toHaveBeenCalledOnce(), { timeout: 1_000, interval: 10 });
      await vi.waitFor(() => expect(pendingRetries).toHaveLength(1), { timeout: 1_000, interval: 10 });
      expect(inbox.takeAgentCompletions(channel, threadId)).toEqual([]);

      pendingRetries[0]();
      expect(wakeHints).toHaveBeenCalledTimes(2);
      expect(inboxService.pendingCount()).toBe(1);
      await service.handleCompletionWake(channel, threadId);
      await vi.waitFor(() => expect(dispatch).toHaveBeenCalledTimes(2));
      inbox.completionInboxStore.acknowledge(entry);

      expect(inbox.enqueueAgentCompletion(channel, threadId, entry)).toBe(false);
      expect(wakeHints).toHaveBeenCalledTimes(2);
    } finally {
      inboxService.backoff = originalBackoff;
    }
  });
});
