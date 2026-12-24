// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import { afterEach, describe, expect, it, vi } from 'vitest';

vi.mock('electron', () => ({ app: { getPath: () => '/tmp', getVersion: () => 'test', isPackaged: false }, safeStorage: {} }));
vi.mock('@pkg/main/SleepPreventionService', () => ({ acquireChatActivity: vi.fn(), releaseChatActivity: vi.fn() }));
vi.mock('../../../services/ModelProviderService', () => ({
  getModelProviderService: () => ({ isInitialized: () => true, getPrimaryProvider: () => 'codex' }),
}));

afterEach(() => { vi.restoreAllMocks() });

const CHANNEL = 'resume-live-run';
const THREAD = 'resume-live-run-thread';

async function liveRunService(inject: () => boolean) {
  const { BackendGraphWebSocketService } = await import('../../../services/BackendGraphWebSocketService');
  const { AbortService } = await import('../../../services/AbortService');
  const { parkedAgentRehydrator } = await import('../../../services/ParkedAgentRehydrator');
  const registry = await import('../../../services/GraphRegistry');
  vi.spyOn(registry, 'getAgentIdForTrigger').mockResolvedValue('builder');
  vi.spyOn(registry.GraphRegistry, 'getOrCreateAgentGraph').mockResolvedValue({
    graph: {}, state: { messages: [], metadata: { options: {} } },
  } as never);
  vi.spyOn(parkedAgentRehydrator, 'runningHiddenTask').mockResolvedValue(undefined as never);
  vi.spyOn(parkedAgentRehydrator, 'terminalDelegatedTask').mockResolvedValue(undefined);
  vi.spyOn(parkedAgentRehydrator, 'resolve').mockResolvedValue({
    job: { jobId: 'job-1' }, task: { generation: 2, status: 'running', returnedAt: undefined }, taskIndex: 3, agentId: 'builder',
  } as never);
  const service: any = Object.create(BackendGraphWebSocketService.prototype);
  const liveRun = new AbortService();
  Object.assign(service, {
    activeAborts:              new Map(),
    resumeContexts:            new Map(),
    recoveryAbort:             new AbortController(),
    deliveringDecisionThreads: new Set(),
    decisionThreadOwned:       () => false,
    hasPendingDecision:        vi.fn(() => Promise.resolve(false)),
    injectActiveParentInput:   vi.fn(inject),
    wsService:                 { send: vi.fn() },
  });
  service.activeAborts.set(service.abortKey(CHANNEL, THREAD), liveRun);
  return { service, liveRun };
}

// Story: A wake or quota-cleared resume nudge never aborts a chat run that is already live on the thread
// Asked: 2026-12-23 8:34 PM · Source: orchestrator R4 acceptance (Jonathon: system_resume must not abort an active run)
// Catches: a resume redispatch superseding (aborting) the live run, or claiming "accepted" for a nudge nobody received
describe('resume redispatch with a live run on the thread', () => {
  it.each(['system_resume', 'provider_quota_resume'])('%s injects into the live run, returns accepted and never aborts it', async source => {
    const { service, liveRun } = await liveRunService(() => true);
    const receipt = await service.executeReadyTurn(CHANNEL, 'sulla-desktop', 'Continue', THREAD, undefined, 'builder', 'system', { source });
    expect(receipt).toBe('accepted');
    expect(service.injectActiveParentInput).toHaveBeenCalledTimes(1);
    expect(liveRun.aborted).toBe(false);
    expect(service.activeAborts.get(service.abortKey(CHANNEL, THREAD))).toBe(liveRun);
  });

  it.each(['system_resume', 'provider_quota_resume'])('%s returns deferred, still without aborting, when injection fails', async source => {
    const { service, liveRun } = await liveRunService(() => false);
    const receipt = await service.executeReadyTurn(CHANNEL, 'sulla-desktop', 'Continue', THREAD, undefined, 'builder', 'system', { source });
    expect(receipt).toBe('deferred');
    expect(liveRun.aborted).toBe(false);
  });

  it('restart recovery with a live run skips with accepted and does not inject or abort', async() => {
    const { service, liveRun } = await liveRunService(() => true);
    const receipt = await service.executeReadyTurn(CHANNEL, 'sulla-desktop', '', THREAD, undefined, 'builder', 'system', {
      source: 'runtime_restart_recovery', delegatedJobId: 'job-1', delegatedTaskIndex: 3, generation: 2,
    });
    expect(receipt).toBe('accepted');
    expect(service.injectActiveParentInput).not.toHaveBeenCalled();
    expect(liveRun.aborted).toBe(false);
  });
});
