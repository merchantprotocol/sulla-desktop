// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import { afterEach, describe, expect, it, vi } from 'vitest';
import { DelegatedDecisionWakeAdapter } from '../../../services/DelegatedDecisionWakeAdapter';
import { ReceiverRunGuard } from '../../../services/ReceiverRunGuard';
import type { ChatMessage } from '../../../languagemodels/BaseLanguageModel';
import { admitDelegatedDecisionSteer, awaitSteerAcknowledgements, markSteerDelivered } from '../../../utils/steerChannel';

vi.mock('electron', () => ({ app: { getPath: () => '/tmp', getVersion: () => '0.0.0-test', isPackaged: false }, safeStorage: {} }));
vi.mock('../../../../utils/logging', () => ({ default: { perf: { log: () => undefined } } }));
const stores = vi.hoisted(() => ({
  job: vi.fn(), decisionMessageState: vi.fn(), pendingDecisionMessageIds: vi.fn(),
  claimDecisionMessage: vi.fn(), consumeDecisionMessage: vi.fn(),
  releaseUnsubmittedDecisionMessage: vi.fn(), hasUnresolvedDecisionMail: vi.fn(),
}));
vi.mock('../../../app/Providers/AgentJobServiceProvider', () => ({ agentJobProvider: {
  jobs: { job: stores.job }, messaging: stores,
} }));
vi.mock('../../../services/AgentExecutionReadiness', async importOriginal => ({
  ...await importOriginal<typeof import('../../../services/AgentExecutionReadiness')>(),
  waitForAutomaticAgentExecution: async() => undefined,
}));
vi.mock('../../../database/models/AgentJobMessagingModel', () => ({ AgentJobMessagingModel: {} }));

const original = { jobId: 'job', taskIndex: 0, threadId: 'thread', generation: 2 };
const mailId = 'decision-answer:card';

async function fixture({ active = true, tab = false, parked = false } = {}) {
  const { BackendGraphWebSocketService } = await import('../../../services/BackendGraphWebSocketService');
  const { GraphRegistry } = await import('../../../services/GraphRegistry');
  const { agentJobLifecycle } = await import('../../../services/AgentJobLifecycleService');
  const state = { messages: [] as ChatMessage[], metadata: {
    wsChannel: 'workers', modelDecisionTask: { ...original }, delegatedRunActive: active,
  } };
  vi.spyOn(GraphRegistry, 'get').mockReturnValue({ state } as any);
  const wake = vi.spyOn(agentJobLifecycle, 'wake').mockReturnValue(true);
  const service = Object.assign(Object.create(BackendGraphWebSocketService.prototype), {
    activeAborts: new Map(), suspendedRuns: new Set(), recoveryAbort: new AbortController(),
    inboxRunGuard: new ReceiverRunGuard(), dispatchToAgent: vi.fn(async() => 'accepted'),
  });
  const job = { status: 'running', visibility: tab ? 'tab' : 'hidden', jobId: original.jobId,
    tasks: [{ ...original, status: parked ? 'parked' : 'running', agentId: 'worker' }] };
  stores.job.mockResolvedValue(job);
  let receipt = 'pending';
  const claim = { id: mailId, custody: original, claimId: 'claim', message: 'Private answer from the decision card.' };
  stores.decisionMessageState.mockImplementation(async() => receipt);
  stores.pendingDecisionMessageIds.mockImplementation(async() => receipt === 'pending' ? [mailId] : []);
  stores.claimDecisionMessage.mockImplementation(async() => {
    if (receipt !== 'pending') return null;
    receipt = 'claimed';
    return claim;
  });
  stores.consumeDecisionMessage.mockImplementation(async() => {
    receipt = 'consumed';
    return true;
  });
  stores.hasUnresolvedDecisionMail.mockImplementation(async() => receipt !== 'consumed');
  const adapter = new DelegatedDecisionWakeAdapter(stores as any, stores.job, request => service.dispatchDelegatedDecisionWake(request));
  return { service, adapter, state, wake, job, claim };
}

afterEach(() => { vi.restoreAllMocks(); vi.resetAllMocks() });

describe('exact delegated answer runtime intake', () => {
  it('admits a parked live owner without launching a second graph and confirms only the provider receipt', async() => {
    // risk: duplicate execution or claiming success for a wake that never reached the model
    const { service, adapter, state, wake, claim } = await fixture({ parked: true });
    await expect(adapter.replay(original)).resolves.toEqual(['accepted']);
    expect(service.dispatchToAgent).not.toHaveBeenCalled();
    expect(wake).toHaveBeenCalledWith(original.threadId);
    expect(stores.consumeDecisionMessage).not.toHaveBeenCalled();
    const [input] = state.messages;
    expect(JSON.stringify(state)).not.toContain('Private answer from the decision card.');
    await expect(admitDelegatedDecisionSteer(input)).resolves.toBe('Private answer from the decision card.');
    markSteerDelivered(input);
    await awaitSteerAcknowledgements(state);
    expect(stores.consumeDecisionMessage).toHaveBeenCalledExactlyOnceWith(claim);
    await expect(adapter.replay(original)).resolves.toEqual([]);
  });

  it('keeps the original claim held across an uncertain submission and fences timer wake', async() => {
    // risk: re-executing an answer whose side effects may already have happened
    const { service, adapter, state } = await fixture({ parked: true });
    await adapter.wake(mailId, original);
    const [input] = state.messages;
    await expect(admitDelegatedDecisionSteer(input)).resolves.toBe('Private answer from the decision card.');
    await expect(admitDelegatedDecisionSteer(input)).resolves.toBeUndefined();
    await expect(adapter.replay(original)).resolves.toEqual([]);
    await expect(service.canWakeDelegatedTimer(original)).resolves.toBe(false);
    expect(stores.claimDecisionMessage).toHaveBeenCalledTimes(1);
    expect(stores.releaseUnsubmittedDecisionMessage).not.toHaveBeenCalled();
    expect(stores.consumeDecisionMessage).not.toHaveBeenCalled();
  });

  it('does not steer a replacement graph or launch a terminal receiver', async() => {
    // risk: answer disclosure across delegated generations
    const { adapter, job, state, service, wake } = await fixture();
    state.metadata.modelDecisionTask.generation++;
    await expect(adapter.wake(mailId, original)).resolves.toBe('deferred');
    job.tasks[0].status = 'stopped';
    await expect(adapter.wake(mailId, original)).resolves.toBe('stale');
    expect(wake).not.toHaveBeenCalled();
    expect(service.dispatchToAgent).not.toHaveBeenCalled();
    expect(stores.claimDecisionMessage).not.toHaveBeenCalled();
  });

  it.each(['promote', 'park'] as const)('defers when the receiver changes during the final mailbox lookup (%s)', async(change) => {
    // risk: old hidden/running transport exposes an answer after a live role change
    const { adapter, job, state, wake } = await fixture();
    let enter!: () => void;
    let resume!: () => void;
    const entered = new Promise<void>(resolve => { enter = resolve });
    const lookup = new Promise<void>(resolve => { resume = resolve });
    stores.decisionMessageState.mockResolvedValueOnce('pending').mockResolvedValueOnce('pending').mockImplementationOnce(async() => {
      enter();
      await lookup;
      return 'pending';
    });
    const waking = adapter.wake(mailId, original);
    await Promise.race([entered, waking]);
    if (change === 'promote') job.visibility = 'tab'; else job.tasks[0].status = 'parked';
    resume();
    await expect(waking).resolves.toBe('deferred');
    expect(stores.claimDecisionMessage).not.toHaveBeenCalled();
    expect(state.messages).toEqual([]);
    expect(wake).not.toHaveBeenCalled();
  });

  it('routes a dormant tab to the chat lifecycle without exposing the body in transport', async() => {
    // risk: a background wake goes to the parent or exposes a private answer before intake
    const { service, adapter } = await fixture({ active: false, tab: true });
    await expect(adapter.wake(mailId, original)).resolves.toBe('accepted');
    expect(service.dispatchToAgent).toHaveBeenCalledExactlyOnceWith('sulla-desktop', 'sulla-desktop', '', original.threadId,
      undefined, 'worker', 'system', { source: 'delegated_decision_wake' }, undefined, undefined, undefined,
      expect.objectContaining({ mailId, custody: original, visibility: 'tab' }));
    expect(stores.claimDecisionMessage).not.toHaveBeenCalled();
  });
});
