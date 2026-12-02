// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import { afterEach, describe, expect, it, vi } from 'vitest';
import { DelegatedDecisionWakeAdapter } from '../../../services/DelegatedDecisionWakeAdapter';
import { AgentTabPromoter } from '../../../services/AgentTabPromoter';
import type { AgentJob } from '../../../tools/agents/jobRegistry';
import type { BaseThreadState } from '../../../nodes/Graph';
import { ReceiverRunGuard } from '../../../services/ReceiverRunGuard';
import type { ChatMessage } from '../../../languagemodels/BaseLanguageModel';
import { admitDelegatedDecisionSteer, awaitSteerAcknowledgements, markSteerDelivered } from '../../../utils/steerChannel';

vi.mock('electron', () => ({ app: { getPath: () => '/tmp', getVersion: () => '0.0.0-test', isPackaged: false }, safeStorage: {} }));
vi.mock('../../../../utils/logging', () => ({ default: { perf: { log: () => undefined } } }));
const stores = vi.hoisted(() => ({
  job: vi.fn(), decisionMessageState: vi.fn(), pendingDecisionMessageIds: vi.fn(),
  claimDecisionMessage: vi.fn(), canAdmitDecisionClaim: vi.fn(), consumeDecisionMessage: vi.fn(),
  releaseUnsubmittedDecisionMessage: vi.fn(), hasUnresolvedDecisionMail: vi.fn(),
  recordTaskReturn: vi.fn(), findTaskByThread: vi.fn(),
}));
vi.mock('../../../app/Providers/AgentJobServiceProvider', () => ({ agentJobProvider: {
  jobs: { job: stores.job }, messaging: stores,
  service: { findTaskByThread: stores.findTaskByThread, recordTaskReturn: stores.recordTaskReturn, openChildrenForThread: async() => 0 },
  reviewItems: { itemsForTask: async() => [] }, reviewGate: { refusal: async() => undefined },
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
    threadId: original.threadId, wsChannel: 'workers', modelDecisionTask: { ...original }, delegatedRunActive: active,
  } };
  const receiver = vi.spyOn(GraphRegistry, 'get').mockReturnValue({ state } as any);
  const wake = vi.spyOn(agentJobLifecycle, 'wake').mockReturnValue(true);
  const service = Object.assign(Object.create(BackendGraphWebSocketService.prototype), {
    activeAborts: new Map(), suspendedRuns: new Set(), recoveryAbort: new AbortController(),
    inboxRunGuard: new ReceiverRunGuard(), dispatchToAgent: vi.fn(async() => 'accepted'),
  });
  const job: AgentJob = { status: 'running', visibility: tab ? 'tab' : 'hidden', jobId: original.jobId,
    createdAt: 1, finishedAt: null, taskCount: 1, results: [],
    tasks: [{ ...original, status: parked ? 'parked' : 'running', agentId: 'worker', label: 'worker', prompt: 'work' }] };
  const { AgentJobService } = await import('../../../app/Services/AgentJobService');
  const jobs = Object.assign(Object.create(AgentJobService.prototype), {
    states: { mutateJob: async(_id: string, mutate: (current: AgentJob) => AgentJob | undefined) => {
      const next = mutate(job);
      return next && Object.assign(job, next);
    } },
    clock: { now: () => new Date(42) }, wrapUp: { taskSettled: vi.fn() },
  }) as AgentJobService;
  const promoter = new AgentTabPromoter({
    getJob: async() => job, authorize: async() => 'allowed',
    markTaskPromoted: jobs.markTaskPromoted.bind(jobs),
  }, () => true);
  const promote = () => promoter.promote(original.jobId, original.taskIndex, { kind: 'human' });
  stores.findTaskByThread.mockResolvedValue({ job, taskIndex: original.taskIndex });
  stores.recordTaskReturn.mockImplementation(jobs.recordTaskReturn.bind(jobs));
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
  stores.canAdmitDecisionClaim.mockImplementation(async(candidate, route) => receipt === 'claimed' &&
    candidate.claimId === claim.claimId && !job.tasks[0].returnedAt && job.tasks[0].status === route.taskStatus &&
    (job.tasks[0].promotedToTab || job.visibility === 'tab' ? 'tab' : 'hidden') === route.visibility);
  stores.releaseUnsubmittedDecisionMessage.mockImplementation(async() => {
    receipt = 'pending';
    return true;
  });
  stores.consumeDecisionMessage.mockImplementation(async() => {
    receipt = 'consumed';
    return true;
  });
  stores.hasUnresolvedDecisionMail.mockImplementation(async() => receipt !== 'consumed');
  const adapter = new DelegatedDecisionWakeAdapter(stores as any, stores.job, request => service.dispatchDelegatedDecisionWake(request));
  return { service, adapter, state, wake, job, claim, promote, receiver };
}

async function providerTurn(state: Awaited<ReturnType<typeof fixture>>['state'], chatStream: (prompt: ChatMessage[]) => Promise<unknown>) {
  const { BaseNode } = await import('../../../nodes/BaseNode');
  class ProviderProbe extends BaseNode {
    constructor() { super('decision-provider-probe', 'Decision provider probe') }
    async execute(): Promise<never> { throw new Error('Use the provider boundary directly') }
  }
  const node = new ProviderProbe();
  return (node as any).callLLMStreaming(state as unknown as BaseThreadState, [...state.messages], {}, {},
    { getModel: () => 'test', chatStream });
}

afterEach(() => { vi.restoreAllMocks(); vi.resetAllMocks(); vi.useRealTimers() });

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
    await expect(admitDelegatedDecisionSteer(input, state)).resolves.toBe('Private answer from the decision card.');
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
    await expect(admitDelegatedDecisionSteer(input, state)).resolves.toBe('Private answer from the decision card.');
    await expect(admitDelegatedDecisionSteer(input, state)).resolves.toBeUndefined();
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
    const { adapter, job, state, wake, promote } = await fixture();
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
    if (change === 'promote') {
      await expect(promote()).resolves.toMatchObject({ successBoolean: true });
      expect(job.visibility).toBe('hidden');
      expect(job.tasks[0].promotedToTab).toBe(true);
    } else job.tasks[0].status = 'parked';
    resume();
    await expect(waking).resolves.toBe('deferred');
    expect(stores.claimDecisionMessage).not.toHaveBeenCalled();
    expect(state.messages).toEqual([]);
    expect(wake).not.toHaveBeenCalled();
  });

  it('releases a refused claim after actual promotion and admits the retry on the promoted route', async() => {
    // risk: disclosing an answer on the superseded route or losing it during a tab promotion
    vi.useFakeTimers();
    const { adapter, state, promote, claim } = await fixture();
    await expect(adapter.wake(mailId, original)).resolves.toBe('accepted');
    await expect(promote()).resolves.toMatchObject({ successBoolean: true });

    const provider = vi.fn(async() => ({ content: '', metadata: {} }));
    await expect(providerTurn(state, provider)).resolves.toBeNull();
    expect(provider).not.toHaveBeenCalled();
    expect(stores.canAdmitDecisionClaim).toHaveBeenCalledExactlyOnceWith(claim, { taskStatus: 'running', visibility: 'hidden' });
    expect(stores.releaseUnsubmittedDecisionMessage).toHaveBeenCalledExactlyOnceWith(claim);

    await expect(adapter.replay(original)).resolves.toEqual(['accepted']);
    await providerTurn(state, provider);
    expect(stores.canAdmitDecisionClaim).toHaveBeenLastCalledWith(claim, { taskStatus: 'running', visibility: 'tab' });
    expect(provider).toHaveBeenCalledExactlyOnceWith(
      expect.arrayContaining([expect.objectContaining({ content: claim.message })]), expect.any(Object), expect.any(Object));
  });

  it('routes an already promoted dormant hidden task to the tab without renaming its thread', async() => {
    // risk: startup private mail restarts the old hidden transport after promotion
    const { adapter, promote, service } = await fixture({ active: false });
    await expect(promote()).resolves.toMatchObject({ successBoolean: true });
    await expect(adapter.replay(original)).resolves.toEqual(['accepted']);
    expect(service.dispatchToAgent).toHaveBeenCalledExactlyOnceWith('sulla-desktop', 'sulla-desktop', '', original.threadId,
      undefined, 'worker', 'system', { source: 'delegated_decision_wake' }, undefined, undefined, undefined,
      expect.objectContaining({ mailId, custody: original, visibility: 'tab' }));
  });

  it('refuses a different provider receiver even while the original graph is still live', async() => {
    // risk: a reused placeholder leaks the body to another graph
    vi.useFakeTimers();
    const { adapter, state, claim } = await fixture();
    await adapter.wake(mailId, original);
    const other = { messages: [...state.messages], metadata: { ...state.metadata } };
    const provider = vi.fn();
    await expect(providerTurn(other, provider)).resolves.toBeNull();
    expect(provider).not.toHaveBeenCalled();
    expect(stores.canAdmitDecisionClaim).not.toHaveBeenCalled();
    expect(stores.releaseUnsubmittedDecisionMessage).toHaveBeenCalledExactlyOnceWith(claim);
  });

  it('releases an exact claim when admission lookup fails before the provider is called', async() => {
    // risk: a transient admission failure permanently holds an unsubmitted answer
    vi.useFakeTimers();
    const { adapter, state, claim } = await fixture();
    await adapter.wake(mailId, original);
    stores.canAdmitDecisionClaim.mockRejectedValueOnce(new Error('lookup failed'));
    const provider = vi.fn();
    await expect(providerTurn(state, provider)).rejects.toThrow('lookup failed');
    expect(provider).not.toHaveBeenCalled();
    expect(stores.releaseUnsubmittedDecisionMessage).toHaveBeenCalledExactlyOnceWith(claim);
  });

  it('acknowledges the admitted receipt when return_result closes intake inside the provider tool loop', async() => {
    // risk: the answer ran, but terminal contract return strands its claim and receipt
    const { adapter, state, receiver, job, claim } = await fixture();
    const { ReturnResultWorker } = await import('../../../tools/agents/return_result');
    const returning = new ReturnResultWorker();
    returning.setState(state);
    await adapter.wake(mailId, original);
    await providerTurn(state, async prompt => {
      expect(prompt).toContainEqual(expect.objectContaining({ content: claim.message }));
      const result = await (returning as any)._validatedCall({ status: 'completed', summary: 'Finished', output: 'Result' });
      expect(result.successBoolean).toBe(true);
      expect(job.tasks[0].returnedAt).toBe(42);
      expect(stores.consumeDecisionMessage).not.toHaveBeenCalled();
      receiver.mockReturnValue(null);
      return { content: '', metadata: {} };
    });
    expect(stores.consumeDecisionMessage).toHaveBeenCalledExactlyOnceWith(claim);
    await expect(adapter.replay(original)).resolves.toEqual([]);
  });

  it('does not release or retry mail after a provider throws with an uncertain outcome', async() => {
    // risk: repeating side effects after the provider saw the private answer
    const { adapter, state, claim } = await fixture();
    await adapter.wake(mailId, original);
    const provider = vi.fn(async(prompt: ChatMessage[]) => {
      expect(prompt).toContainEqual(expect.objectContaining({ content: claim.message }));
      throw new Error('stream disconnected');
    });
    await expect(providerTurn(state, provider)).rejects.toMatchObject({ message: 'stream disconnected', unsafeToFallback: true });
    expect(provider).toHaveBeenCalledTimes(1);
    expect(stores.releaseUnsubmittedDecisionMessage).not.toHaveBeenCalled();
    await expect(adapter.replay(original)).resolves.toEqual([]);
    expect(stores.claimDecisionMessage).toHaveBeenCalledTimes(1);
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
