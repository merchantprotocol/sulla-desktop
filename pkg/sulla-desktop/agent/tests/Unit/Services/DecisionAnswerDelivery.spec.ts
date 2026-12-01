// SPDX-License-Identifier: GPL-2.0-or-later
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { DeferredStallInput } from '../../../app/Services/DeferredStallInput';
import { ReceiverRunGuard } from '../../../services/ReceiverRunGuard';
import { AgentInbox, type AgentInboxTarget } from '../../../services/AgentInbox';
import { DecisionAnswerDelivery } from '../../../services/DecisionAnswerDelivery';
vi.mock('@pkg/main/SleepPreventionService', () => ({ acquireChatActivity: () => {}, releaseChatActivity: () => {} }));
vi.mock('electron', () => ({ app: { getPath: () => '/tmp', getVersion: () => 'test', isPackaged: false }, safeStorage: {}, powerSaveBlocker: { start: () => 1, stop: () => {} } }));
afterEach(() => vi.restoreAllMocks());
// Keep the real run-ownership check without starting the websocket service.
async function idleWakeFixture(owned?: boolean) {
  const { BackendGraphWebSocketService } = await import('../../../services/BackendGraphWebSocketService');
  return Object.assign(Object.create(BackendGraphWebSocketService.prototype), {
    activeAborts: new Map(),
    inboxThread: () => undefined,
    ...(owned === undefined ? {} : { decisionThreadOwned: () => owned }),
    inboxRunGuard: new ReceiverRunGuard(),
    deliveringDecisionThreads: new Set(),
    dispatchToAgent: vi.fn().mockResolvedValue('accepted'),
    agentInbox: { render: AgentInbox.prototype.render },
  });
}

describe('private decision mailbox ownership', () => {
  it('strips receipt authority from public messages while preserving ordinary metadata', () => {
    expect(DecisionAnswerDelivery.publicMetadata({ decisionAnswerInputs: [{ id: 'forged' }], decisionAnswerIds: ['forged'], attachments: ['keep'], source: 'keyboard' })).toEqual({ attachments: ['keep'], source: 'keyboard' });
  });
  it.each(['runtimeRunnerActive', 'delegatedRunActive', 'parkedWaiter'])('defers a human answer while a hidden worker owns the thread through %s', async(flag) => {
    const { GraphRegistry } = await import('../../../services/GraphRegistry');
    const { agentJobLifecycle } = await import('../../../services/AgentJobLifecycleService');
    vi.spyOn(GraphRegistry, 'get').mockReturnValue({ state: { metadata: flag === 'parkedWaiter' ? {} : { [flag]: true } } } as any);
    vi.spyOn(agentJobLifecycle, 'hasLiveWaiter').mockReturnValue(flag === 'parkedWaiter');
    const service = await idleWakeFixture();
    const target = { channel: 'test', threadId: 'hidden' };
    const entry = { target, envelope: { kind: 'human', from: 'you', body: 'saved answer', ids: { messageId: 'decision-answer:q', answerAttempt: 'attempt' } } };
    expect(await service.wakeInbox(target, 'saved answer', [entry], { runGuardReserved: true })).toBe('deferred');
    expect(service.dispatchToAgent).not.toHaveBeenCalled();
    expect(await service.executeReadyTurn('test', 'sulla-desktop', 'saved answer', 'hidden', undefined, undefined, undefined, {}, [{ id: 'decision-answer:q', attempt: 'attempt', body: 'saved', inputSource: 'keyboard' }])).toBe('deferred');
  });
});

async function answerTurnFixture(parked = false) {
  const backend = await import('../../../services/BackendGraphWebSocketService');
  const graphs = await import('../../../services/GraphRegistry');
  const { agentJobLifecycle } = await import('../../../services/AgentJobLifecycleService');
  const { parkedAgentRehydrator } = await import('../../../services/ParkedAgentRehydrator');
  const { agentDefinitionService } = await import('../../../services/AgentDefinitionService');
  const providers = await import('../../../services/ModelProviderService');
  const { decisionService } = await import('../../../services/DecisionService');
  const store = await import('../../../nodes/ThreadStateStore');
  const { workerModelRouting } = await import('../../../services/WorkerModelRouting');
  vi.spyOn(workerModelRouting, 'newRoute').mockResolvedValue(undefined);
  const { AgentJobMessagingModel } = await import('../../../database/models/AgentJobMessagingModel');
  vi.spyOn(AgentJobMessagingModel, 'pendingMessagesForThread').mockResolvedValue([]);
  vi.spyOn(providers, 'getModelProviderService').mockReturnValue({ isInitialized: () => true, getPrimaryProvider: () => 'codex' } as any);
  vi.spyOn(graphs, 'getAgentIdForTrigger').mockResolvedValue('default-test-agent');
  const state:any = { metadata: { options: {}, agent: {}, waitingForUser: false }, messages: [] };
  const graph = { execute: vi.fn(async() => {}) };
  vi.spyOn(graphs.GraphRegistry, 'get').mockReturnValue({ state, graph } as any);
  vi.spyOn(graphs.GraphRegistry, 'getOrCreateAgentGraph').mockResolvedValue({ state, graph } as any);
  vi.spyOn(agentJobLifecycle, 'hasLiveWaiter').mockReturnValue(false);
  vi.spyOn(parkedAgentRehydrator, 'isTerminalDelegatedThread').mockResolvedValue(false);
  vi.spyOn(parkedAgentRehydrator, 'resolve').mockResolvedValue(parked ? { job: { jobId: 'parked-job' }, task: { status: 'parked' }, taskIndex: 0, agentId: 'codex-luna-worker' } as any : null);
  vi.spyOn(parkedAgentRehydrator, 'apply').mockImplementation(() => {});
  vi.spyOn(agentJobLifecycle, 'beginWakeTurn').mockResolvedValue(undefined);
  vi.spyOn(agentDefinitionService, 'findBySlug').mockResolvedValue({ run_location: 'vm' } as any);
  vi.spyOn(store, 'saveThreadState').mockResolvedValue(undefined);
  vi.spyOn(decisionService, 'startAnswers').mockResolvedValue(['decision-answer:q']);
  const start = vi.mocked(decisionService.startAnswers);
  const finish = vi.spyOn(decisionService, 'finishAnswers').mockResolvedValue(undefined);
  const service:any = Object.create(backend.BackendGraphWebSocketService.prototype);
  Object.assign(service, { runLocationResolver: { resolve: () => 'vm' }, activeAborts: new Map(), activeCompletionConsumptions: new Map(), resumeContexts: new Map(), claimedCompletionEntries: () => [], prepareFreshTurn: () => {}, emitMessage: () => {}, agentInbox: { flush: () => Promise.resolve(0) } });
  const target = { channel: 'test', threadId: 'thread', agentId: 'codex-luna-worker' };
  const answer = { target, envelope: { from: 'you', kind: 'human', body: 'saved', ids: { messageId: 'decision-answer:q', answerAttempt: 'a' } } };
  const run = () => service.executeReadyTurn('test', 'sulla-desktop', '', 'thread', undefined, 'codex-luna-worker', 'keyboard', { source: 'agent_inbox', workerMappingNewHumanTurn: true }, [{ id: 'decision-answer:q', attempt: 'a', body: 'saved', inputSource: 'keyboard' }]);
  Object.assign(service, { inboxRunGuard: new ReceiverRunGuard(), inboxThread: () => undefined, deliveringDecisionThreads: new Set() });
  service.agentInbox.render = (entries: any) => AgentInbox.prototype.render(entries);
  const wake = (entries: any[] = [answer], runGuardReserved = true) => {
    service.dispatchToAgent = vi.fn((...args: any[]) => service.executeReadyTurn(...args));
    return service.wakeInbox({ channel: target.channel, threadId: target.threadId }, '', entries, { runGuardReserved });
  };
  return { state, graph, service, start, finish, run, wake, answer, registry: graphs.GraphRegistry };
}
describe('ordinary inbox answer at graph intake', () => {
  it.each([true, false])('makes exactly one actionable input from the same answer identity (notice already present: %s)', async(preAppended) => {
    // risk: a restart gives the provider duplicate actionable instructions or drops a legacy answer
    const f = await answerTurnFixture();
    const prior = { id: 'keep', role: 'assistant', content: 'Prior context', metadata: { decisionAnswerId: 'decision-answer:q' } };
    f.state.messages.push(prior);
    if (preAppended) f.state.messages.push({ id: 'decision-answer:q', role: 'system', content: 'Display notice' });
    f.graph.execute.mockImplementation(async() => {
      expect(f.finish).not.toHaveBeenCalled();
      expect(f.state.messages).toEqual([prior, expect.objectContaining({ id: 'decision-answer:q', role: 'user', content: '[human message from you]\nsaved' })]);
      expect(DeferredStallInput.actionableMessages(f.state)).toEqual([f.state.messages[1]]);
    });
    expect(await f.wake()).toBe('accepted');
    expect(f.graph.execute).toHaveBeenCalledOnce();
    expect(f.finish).toHaveBeenCalledWith([expect.objectContaining({ id: 'decision-answer:q', attempt: 'a' })], 'thread', true);
  });

  it('keeps mixed sender content actionable without putting the answer in the generic batch', async() => {
    // risk: mixed mailbox delivery loses unrelated peer mail or repeats the human answer
    const f = await answerTurnFixture();
    const peer = { target: f.answer.target, envelope: { kind: 'peer', from: 'reviewer', body: 'Peer context', ids: { messageId: 'peer-1' } } };
    f.graph.execute.mockImplementation(async() => {
      expect(DeferredStallInput.actionableMessages(f.state)).toEqual([
        expect.objectContaining({ content: '[Peer message from reviewer]\nPeer context' }),
        expect.objectContaining({ id: 'decision-answer:q', content: '[human message from you]\nsaved', metadata: expect.objectContaining({ inputSource: 'keyboard' }) }),
      ]);
    });
    expect(await f.wake([f.answer, peer])).toBe('accepted');
    expect(f.graph.execute).toHaveBeenCalledOnce();
  });

  it('routes a channel/thread-only retry with agent answer and peer mail to the claimed receiver', async() => {
    // risk: private agent answers and co-batched peer mail go to the default persona on retry
    const f = await answerTurnFixture();
    const { channel, threadId } = f.answer.target;
    const answer = { target: f.answer.target, envelope: {
      from: 'system:decision', kind: 'decision' as const, body: '[Decision answered by agent Coding Manager]\nSaved answer',
      ids: { messageId: 'decision-answer:q', threadId, answerAttempt: 'a' },
    } };
    const peer = { target: { channel, threadId }, envelope: {
      kind: 'peer' as const, from: 'reviewer', body: 'Peer context', ids: { messageId: 'peer-1' },
    } };
    const entries = [peer, answer];
    const inbox = new AgentInbox({
      enqueue: vi.fn(), renew: vi.fn(), acknowledge: vi.fn(), acknowledgeIds: vi.fn(), release: vi.fn(), pendingTargets: vi.fn().mockResolvedValue([]),
      claim: vi.fn(async(target: AgentInboxTarget, owner: string) => ({ target, owner, entries })),
    }, {
      isRunning: () => false,
      wake: (target, batch, claimed, context) => f.service.wakeInbox(target, batch, claimed, context),
    }, f.service.inboxRunGuard, 1);
    f.service.dispatchToAgent = vi.fn((...args: any[]) => f.service.executeReadyTurn(...args));
    f.graph.execute.mockImplementation(async() => {
      expect(DeferredStallInput.actionableMessages(f.state)).toEqual([
        expect.objectContaining({ content: inbox.render([peer]) }),
        expect.objectContaining({ id: 'decision-answer:q', content: inbox.render([answer]), metadata: expect.objectContaining({ inputSource: 'system' }) }),
      ]);
    });

    expect(await inbox.flush({ channel, threadId })).toBe(2);
    expect(f.service.dispatchToAgent.mock.calls[0][5]).toBe(f.answer.target.agentId);
    expect(f.service.dispatchToAgent.mock.calls[0][7].inboxMessageIds).toEqual(['peer-1']);
    expect(f.registry.getOrCreateAgentGraph).toHaveBeenCalledWith(f.answer.target.agentId, threadId);
    expect(f.graph.execute).toHaveBeenCalledOnce();
    expect(f.finish).toHaveBeenCalledWith([expect.objectContaining({ id: 'decision-answer:q', attempt: 'a' })], threadId, true);
  });

  it.each(['decision', 'peer'])('defers conflicting receivers for %s mail without exposing either input to a graph', async(kind) => {
    // risk: one private answer can be disclosed to another receiver sharing a mailbox
    const f = await answerTurnFixture();
    const other = {
      target: { ...f.answer.target, agentId: 'different-agent' },
      envelope: { ...f.answer.envelope, kind, ids: { ...f.answer.envelope.ids, messageId: kind === 'decision' ? 'decision-answer:other' : 'peer-1' } },
    };
    const answer = { ...f.answer, envelope: { ...f.answer.envelope, kind: 'decision', from: 'system:decision' } };
    expect(await f.wake([answer, other])).toBe('deferred');
    expect(f.service.dispatchToAgent).not.toHaveBeenCalled();
    expect(f.start).not.toHaveBeenCalled();
  });

  it.each([false, true])('does not steer mismatched peer mail to a live private receiver (remote control: %s)', async(remote) => {
    // risk: disclosing peer content or dispatching a control to the wrong live agent
    const f = await answerTurnFixture();
    f.state.metadata.agentId = f.answer.target.agentId;
    f.service.activeAborts.set('test|thread', { signal: { aborted: false } });
    f.service.injectActiveParentInput = vi.fn();
    f.service.wakeRemoteA2aEntry = vi.fn();
    const answer = { ...f.answer, envelope: { ...f.answer.envelope, kind: 'decision' } };
    const peer = {
      target: { ...answer.target, agentId: 'different-agent' },
      envelope: { kind: 'peer', from: 'reviewer', body: 'Private peer mail',
        ids: { messageId: 'peer-1', ...(remote ? { remoteA2aStop: {} } : {}) } },
    };
    expect(await f.wake([peer, answer])).toBe('deferred');
    expect(f.service.injectActiveParentInput).not.toHaveBeenCalled();
    expect(f.service.wakeRemoteA2aEntry).not.toHaveBeenCalled();
    expect(f.service.dispatchToAgent).not.toHaveBeenCalled();
    expect(f.start).not.toHaveBeenCalled();
  });

  it('steers only compatible ordinary mail to the proven live owner and leaves the claim deferred', async() => {
    // risk: acknowledging unconsumed mail or leaking a private answer to the live graph
    const f = await answerTurnFixture();
    const { target } = f.answer;
    f.state.metadata.agentId = target.agentId;
    f.service.activeAborts.set('test|thread', { signal: { aborted: false } });
    f.service.injectActiveParentInput = vi.fn().mockResolvedValue(true);
    const peer = { target, envelope: { kind: 'peer', from: 'reviewer', body: 'Compatible', ids: { messageId: 'peer-1' } }, queuedAtMs: 123 };
    const wrongPeer = { target: { ...target, agentId: 'different-agent' },
      envelope: { ...peer.envelope, body: 'Private peer mail', ids: { messageId: 'peer-2' } } };

    expect(await f.wake([f.answer, peer, wrongPeer])).toBe('deferred');
    expect(f.service.injectActiveParentInput).toHaveBeenCalledExactlyOnceWith(
      target.channel, target.threadId, 'agent_inbox', '[Peer message from reviewer]\nCompatible',
      expect.objectContaining({ inboxMessageIds: ['peer-1'] }), ['peer-1'], [], new Map([['peer-1', 123]]),
    );
    expect(f.service.dispatchToAgent).not.toHaveBeenCalled();
    expect(f.start).not.toHaveBeenCalled();
    expect(f.finish).not.toHaveBeenCalled();
  });

  it.each([undefined, 'different-agent'])('defers compatible mail when the active owner cannot be proven (%s)', async(owner) => {
    // risk: private mixed claims may steer a live run whose identity is missing or different
    const f = await answerTurnFixture();
    f.state.metadata.agentId = owner;
    f.service.activeAborts.set('test|thread', { signal: { aborted: false } });
    f.service.injectActiveParentInput = vi.fn();
    const peer = { target: f.answer.target, envelope: { kind: 'peer', from: 'reviewer', body: 'Private context', ids: { messageId: 'peer-1' } } };

    expect(await f.wake([f.answer, peer])).toBe('deferred');
    expect(f.service.injectActiveParentInput).not.toHaveBeenCalled();
    expect(f.service.dispatchToAgent).not.toHaveBeenCalled();
    expect(f.start).not.toHaveBeenCalled();
    expect(f.finish).not.toHaveBeenCalled();
  });

  it('defers an idle mixed claim when only a shared transport default is known', async() => {
    // risk: a named peer or route default is mistaken for the private answer owner
    const f = await answerTurnFixture();
    const { ConversationThreadStore } = await import('@pkg/agent/database/models/ConversationThreadStore');
    const channel = 'sulla-desktop';
    const target = { channel, threadId: 'thread' };
    f.state.metadata.agentId = channel;
    vi.spyOn(ConversationThreadStore, 'findSelectedAgent').mockResolvedValue(channel);
    const answer = { target, envelope: { ...f.answer.envelope, kind: 'decision' } };
    const peer = { target: { ...target, agentId: 'different-agent' },
      envelope: { kind: 'peer', from: 'reviewer', body: 'Private peer mail', ids: { messageId: 'peer-1' } } };
    f.service.dispatchToAgent = vi.fn().mockResolvedValue('accepted');
    expect(await f.service.wakeInbox(target, '', [peer, answer], { runGuardReserved: true })).toBe('deferred');
    expect(f.service.dispatchToAgent).not.toHaveBeenCalled();
    expect(f.start).not.toHaveBeenCalled();
  });

  it('settles a proven idle answer and releases only the mismatched peer on its original lease', async() => {
    // risk: a conflicting peer blocks a valid answer or is accidentally acknowledged
    const f = await answerTurnFixture();
    const { channel, threadId } = f.answer.target;
    const answer = { ...f.answer, envelope: { ...f.answer.envelope, kind: 'decision' as const } };
    const peer = { target: { ...answer.target, agentId: 'different-agent' },
      envelope: { kind: 'peer' as const, from: 'reviewer', body: 'Private peer mail', ids: { messageId: 'peer-1' } } };
    const entries = [peer, answer];
    const acknowledge = vi.fn();
    const release = vi.fn();
    const claim = vi.fn(async(target: AgentInboxTarget, owner: string) => ({ target, owner, entries }));
    const inbox = new AgentInbox({
      enqueue: vi.fn(), renew: vi.fn(), acknowledge, acknowledgeIds: vi.fn(), release, pendingTargets: vi.fn(),
      claim,
    }, {
      isRunning: () => false,
      wake: (target, batch, claimed, context) => f.service.wakeInbox(target, batch, claimed, context),
    }, f.service.inboxRunGuard);
    f.service.dispatchToAgent = vi.fn((...args: any[]) => f.service.executeReadyTurn(...args));
    expect(await inbox.flush({ channel, threadId })).toBe(1);
    expect(claim).toHaveBeenCalledOnce();
    expect(acknowledge).toHaveBeenCalledExactlyOnceWith({ target: { channel, threadId }, owner: claim.mock.calls[0][1], entries: [answer] });
    expect(release).toHaveBeenCalledExactlyOnceWith({ target: { channel, threadId }, owner: claim.mock.calls[0][1], entries: [peer] });
    expect(f.graph.execute).toHaveBeenCalledOnce();
    expect(DeferredStallInput.actionableMessages(f.state)).toEqual([
      expect.objectContaining({ id: 'decision-answer:q', content: inbox.render([answer]) }),
    ]);
  });

  it('does not use ordinary peer entries to override generic inbox routing', async() => {
    const f = await answerTurnFixture();
    const { channel, threadId } = f.answer.target;
    f.service.dispatchToAgent = vi.fn().mockResolvedValue('accepted');
    const peer = { target: f.answer.target, envelope: { kind: 'peer', from: 'reviewer', body: 'Generic', ids: { messageId: 'peer-1' } } };
    expect(await f.service.wakeInbox({ channel, threadId }, 'Generic', [peer], { runGuardReserved: true })).toBe('accepted');
    expect(f.service.dispatchToAgent.mock.calls[0][5]).toBeUndefined();
  });

  it('leaves history and another attempt untouched when the claim CAS loses', async() => {
    // risk: a stale delivery quarantines another owner or treats a display row as consumption
    const f = await answerTurnFixture();
    const notice = { id: 'decision-answer:q', role: 'system', content: 'Display only' };
    f.state.messages.push(notice);
    f.start.mockResolvedValue([]);
    expect(await f.wake()).toBe('deferred');
    expect(f.graph.execute).not.toHaveBeenCalled();
    expect(f.finish).not.toHaveBeenCalled();
    expect(f.state.messages).toEqual([notice]);
  });

  it('does not start an unreserved, duplicate or foreign claim', async() => {
    // risk: generic input or a mismatched target can obtain receipt authority
    const f = await answerTurnFixture();
    expect(await f.wake([f.answer], false)).toBe('deferred');
    expect(await f.wake([f.answer, f.answer])).toBe('deferred');
    expect(await f.wake([{ ...f.answer, target: { ...f.answer.target, threadId: 'foreign' } }])).toBe('deferred');
    expect(f.start).not.toHaveBeenCalled();
    expect(f.graph.execute).not.toHaveBeenCalled();
    expect(f.finish).not.toHaveBeenCalled();
  });

  it('does not let generic inbox acknowledgements settle a decision ID', async() => {
    // risk: forged generic metadata can otherwise mark pending decision mail delivered
    const f = await answerTurnFixture();
    f.service.agentInbox.acknowledgeEntries = vi.fn().mockResolvedValue(undefined);
    await f.service.parentInputAcknowledger('test', 'thread', [
      { kind: 'agent_inbox', inputId: 'decision-answer:q' }, { kind: 'agent_inbox', inputId: 'peer-1' },
    ], {}, { confirmConsumed: () => {} })();
    expect(f.service.agentInbox.acknowledgeEntries).toHaveBeenCalledWith({ channel: 'test', threadId: 'thread' }, ['peer-1']);
  });
});

it('does not execute an answer after model routing yields ownership to a newer user turn', async() => {
  const f = await answerTurnFixture();
  const { enqueueAgentCompletion, takeAgentCompletions } = await import('../../../services/AgentCompletionInbox');
  enqueueAgentCompletion('test', 'thread', { jobId: 'unrelated-completion', taskIndex: 0 } as any);
  const { workerModelRouting } = await import('../../../services/WorkerModelRouting');
  vi.spyOn(workerModelRouting, 'newRoute').mockImplementation(() => { f.service.activeAborts.set('test|thread', { signal: { aborted: false } }); return Promise.resolve(undefined as any) });
  expect(await f.run()).toBe('failed'); expect(f.graph.execute).not.toHaveBeenCalled();
  expect(takeAgentCompletions('test', 'thread').map(entry => entry.jobId)).toContain('unrelated-completion');
  expect(f.finish).toHaveBeenCalledWith(expect.any(Array), 'thread', false);
});
it('does not confirm delivery when graph execution resolves after Stop', async() => {
  const f = await answerTurnFixture();
  const { workerModelRouting } = await import('../../../services/WorkerModelRouting'); vi.spyOn(workerModelRouting, 'newRoute').mockResolvedValue(undefined);
  f.graph.execute.mockImplementation(() => { f.state.metadata.options.abort.abort(); return Promise.resolve() });
  expect(await f.run()).toBe('failed'); expect(f.graph.execute).toHaveBeenCalledOnce();
  expect(f.finish).not.toHaveBeenCalledWith(expect.any(Array), 'thread', true);
  expect(f.finish).toHaveBeenCalledWith(expect.any(Array), 'thread', false);
});

it('retains a newer turn Stop handle when ownership changes during parked cleanup', async() => {
  const f = await answerTurnFixture(true);
  const { agentJobLifecycle } = await import('../../../services/AgentJobLifecycleService');
  const newer = { signal: { aborted: false } };
  const endWake = vi.spyOn(agentJobLifecycle, 'endDormantWakeTurn').mockImplementation(() => { f.service.activeAborts.set('test|thread', newer); return Promise.resolve(undefined) });
  expect(await f.run()).toBe('accepted');
  expect(f.graph.execute).toHaveBeenCalledOnce();
  expect(endWake).toHaveBeenCalledExactlyOnceWith('parked-job', 0);
  expect(f.service.activeAborts.get('test|thread')).toBe(newer);
});

it('dispatches the queued answer using the persisted named receiver rather than the default agent', async() => {
  const { GraphRegistry } = await import('../../../services/GraphRegistry');
  const { ConversationThreadStore } = await import('@pkg/agent/database/models/ConversationThreadStore');
  const store = await import('../../../nodes/ThreadStateStore');
  const load = vi.spyOn(store, 'loadThreadState').mockResolvedValue(null);
  const selected = vi.spyOn(ConversationThreadStore, 'findSelectedAgent').mockResolvedValue('saved-agent');
  // The registry can be read for ownership, but its cached identity must not route this answer.
  vi.spyOn(GraphRegistry, 'get').mockReturnValue({ state: { metadata: { agentId: 'cached-agent' } } } as any);
  const service = await idleWakeFixture(false);
  const target = { channel: 'sulla-desktop', threadId: 'child', agentId: 'wrong-flush-agent' };
  const entry = { target: { ...target, agentId: 'codex-luna-worker' },
    envelope: { kind: 'human', from: 'you', body: 'saved', ids: { messageId: 'decision-answer:q', answerAttempt: 'a' } } };
  expect(await service.wakeInbox(target, 'saved', [entry], { runGuardReserved: true })).toBe('accepted');
  expect(service.dispatchToAgent.mock.calls[0][5]).toBe('codex-luna-worker');
  expect(load).not.toHaveBeenCalled();
  expect(selected).not.toHaveBeenCalled();
});

it('uses the saved chat identity for legacy human rows with no recorded receiver', async() => {
  const { GraphRegistry } = await import('../../../services/GraphRegistry');
  vi.spyOn(GraphRegistry, 'get').mockReturnValue({ state: { metadata: { agentId: 'saved-original-agent' } } } as any);
  const service = await idleWakeFixture(false);
  await service.wakeInbox({ channel: 'sulla-desktop', threadId: 'child', agentId: 'wrong-flush-agent' }, 'saved', [{ target: {}, envelope: { kind: 'human', body: 'saved', ids: { messageId: 'legacy-human-mail' } } }]);
  expect(service.dispatchToAgent.mock.calls[0][5]).toBe('saved-original-agent');
});

it('dispatches an agent decision envelope as a system turn, never keyboard or a human mapping', async() => {
  const service = await idleWakeFixture(false);
  const entry: any = {
    target: { channel: 'sulla-desktop', threadId: 'asker', agentId: 'codex-luna-worker' },
    envelope: { kind: 'decision', from: 'system:decision', body: '[Decision answered by agent Coding Manager]\nColor?: Blue', ids: { messageId: 'decision-answer:q', answerAttempt: 'attempt' } },
  };

  await service.wakeInbox({ channel: 'sulla-desktop', threadId: 'asker' }, entry.envelope.body, [entry], { runGuardReserved: true });
  const dispatch = service.dispatchToAgent.mock.calls[0];
  expect(dispatch[5]).toBe(entry.target.agentId);
  expect(dispatch[6]).toBe('system');
  expect(dispatch[7].workerMappingNewHumanTurn).toBe(false);
  expect(dispatch[8]).toEqual([{ id: 'decision-answer:q', attempt: 'attempt', body: AgentInbox.prototype.render([entry]), inputSource: 'system' }]);
  expect(entry.envelope.from).not.toBe('you');
});

describe('late answer receiver on the shared desktop channel', () => {
  const answer = (agentId?: string) => [{ target: agentId ? { agentId } : {}, envelope: { kind: 'human', body: 'saved', ids: { messageId: 'answer', answerAttempt: 'a' } } }];
  async function inbox(options: { live?: Record<string, unknown>; saved?: Record<string, unknown> | null; owned?: boolean } = {}) {
    const { ConversationThreadStore } = await import('@pkg/agent/database/models/ConversationThreadStore');
    vi.spyOn(ConversationThreadStore, 'findSelectedAgent').mockResolvedValue(null);
    const { GraphRegistry } = await import('../../../services/GraphRegistry');
    const store = await import('../../../nodes/ThreadStateStore');
    vi.spyOn(GraphRegistry, 'get').mockReturnValue(options.live ? { state: { metadata: options.live } } as any : undefined);
    const load = vi.spyOn(store, 'loadThreadState').mockResolvedValue(options.saved === undefined ? null : options.saved === null ? null : { metadata: options.saved } as any);
    const service = await idleWakeFixture(options.owned ?? false);
    return { service, load, receiver: () => service.dispatchToAgent.mock.calls[0]?.[5] };
  }

  it('dispatches to the exact configured agent saved on the live thread when the recorded receiver is only the shared transport default', async() => {
    const t = await inbox({ live: { agentId: 'qa-recovery-menu-20261117', wsChannel: 'sulla-desktop' } });
    expect(await t.service.wakeInbox({ channel: 'sulla-desktop', threadId: 'menu-thread' }, 'saved', answer('sulla-desktop'))).toBe('accepted');
    expect(t.receiver()).toBe('qa-recovery-menu-20261117');
  });

  it('reads the saved thread state after a registry miss and still dispatches to the configured agent', async() => {
    const t = await inbox({ saved: { agentId: 'qa-recovery-menu-20261117', wsChannel: 'sulla-desktop' } });
    await t.service.wakeInbox({ channel: 'sulla-desktop', threadId: 'menu-thread' }, 'saved', answer('sulla-desktop'));
    expect(t.load).toHaveBeenCalledWith('menu-thread');
    expect(t.receiver()).toBe('qa-recovery-menu-20261117');
  });

  it('keeps a recorded non-default agent authoritative over conflicting saved state', async() => {
    const t = await inbox({ live: { agentId: 'stale-saved-agent' }, saved: { agentId: 'stale-saved-agent' } });
    await t.service.wakeInbox({ channel: 'sulla-desktop', threadId: 'child' }, 'saved', answer('codex-luna-worker'));
    expect(t.receiver()).toBe('codex-luna-worker');
    expect(t.load).not.toHaveBeenCalled();
  });

  it('stays on the recorded shared default when no saved thread state exists', async() => {
    const t = await inbox({ saved: null });
    await t.service.wakeInbox({ channel: 'sulla-desktop', threadId: 'plain-chat' }, 'saved', answer('sulla-desktop'));
    expect(t.receiver()).toBe('sulla-desktop');
  });

  it('leaves a recorded receiver on a non-shared channel unchanged', async() => {
    const t = await inbox({ live: { agentId: 'other-agent' } });
    await t.service.wakeInbox({ channel: 'voice-agent', threadId: 'voice-thread' }, 'saved', answer('voice-agent'));
    expect(t.receiver()).toBe('voice-agent');
    expect(t.load).not.toHaveBeenCalled();
  });

  it('still defers an owned thread first, without reading state or dispatching', async() => {
    const t = await inbox({ live: { agentId: 'qa-recovery-menu-20261117' }, owned: true });
    expect(await t.service.wakeInbox({ channel: 'sulla-desktop', threadId: 'menu-thread' }, 'saved', answer('sulla-desktop'))).toBe('deferred');
    expect(t.service.dispatchToAgent).not.toHaveBeenCalled();
    expect(t.load).not.toHaveBeenCalled();
  });
});

// Restart / Redis-expiry regression on real SQL (PGlite): the backend graph is rebuilt from the
// conversation log with only the shared default identity, conversation_history.agent_id holds the
// transport default, and the exact agent the user selected lives on the renderer's saved chat row.
describe('late answer receiver after the backend graph was rebuilt on the shared default', () => {
  const BACKEND = 'thread_1794913203068_rr2cms';
  const CHAT = 't_mwkkz797_n77crf';
  const SELECTED = 'qa-recovery-menu-20261117';
  const SCHEMA = `
    CREATE TABLE conversation_history (
      id TEXT PRIMARY KEY, thread_id TEXT, type TEXT NOT NULL, title TEXT, status TEXT DEFAULT 'active',
      message_count INTEGER DEFAULT 0, created_at TIMESTAMPTZ DEFAULT now(), last_active_at TIMESTAMPTZ DEFAULT now(),
      pinned BOOLEAN DEFAULT FALSE, hidden BOOLEAN NOT NULL DEFAULT FALSE, source TEXT, last_message_preview TEXT,
      channel_id TEXT, agent_id TEXT, log_file TEXT, summary TEXT, last_summary TEXT, deleted_at TIMESTAMPTZ, thread_state JSONB
    );
    CREATE TABLE conversation_messages (
      id TEXT PRIMARY KEY, conversation_id TEXT NOT NULL REFERENCES conversation_history(id) ON DELETE CASCADE,
      seq BIGINT GENERATED ALWAYS AS IDENTITY, role TEXT NOT NULL, content TEXT, tool_calls JSONB, tool_call_id TEXT,
      tool_name TEXT, tool_result JSONB, model TEXT, status TEXT, created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
      updated_at TIMESTAMPTZ NOT NULL DEFAULT now(), deleted_at TIMESTAMPTZ, kind TEXT, turn_id TEXT, position INTEGER, payload JSONB
    );`;
  const answer = (agentId?: string) => [{ target: agentId ? { agentId } : {}, envelope: { kind: 'human', body: 'saved', ids: { messageId: 'legacy-human-mail' } } }];
  let pg: any;
  let dir: string;

  /** Route the shared Postgres client to the in-process database, as the store and history model use it. */
  async function database() {
    const { PGlite } = await import('@electric-sql/pglite');
    const { postgresClient } = await import('@pkg/agent/database/PostgresClient');
    pg = new PGlite();
    await pg.exec(SCHEMA);
    const db = { query: async(text: string, params?: any[]) => { const r = await pg.query(text, params ?? []); return { rows: r.rows, rowCount: r.affectedRows ?? null } } };
    vi.spyOn(postgresClient, 'transaction').mockImplementation(async(work: any) => {
      await pg.query('BEGIN');
      try { const result = await work(db); await pg.query('COMMIT'); return result } catch (error) { await pg.query('ROLLBACK'); throw error }
    });
    vi.spyOn(postgresClient, 'query').mockImplementation(async(text: string, params?: any[]) => (await db.query(text, params)).rows as any);
    vi.spyOn(postgresClient, 'queryAll').mockImplementation(async(text: string, params?: any[]) => (await db.query(text, params)).rows as any);
    vi.spyOn(postgresClient, 'queryOne').mockImplementation(async(text: string, params?: any[]) => ((await db.query(text, params)).rows[0] ?? null) as any);
    return db;
  }

  /** The backend conversation SullaLogger recorded at thread creation, on the shared transport default. */
  async function backendConversation() {
    const fs = await import('node:fs');
    const os = await import('node:os');
    const path = await import('node:path');
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'late-answer-role-'));
    const logFile = path.join(dir, `conv_${ BACKEND }.jsonl`);
    fs.writeFileSync(logFile, [
      { type: 'message', role: 'user', content: 'Ask me the QA menu question', ts: '2026-11-17T10:00:00Z' },
      { type: 'message', role: 'assistant', content: 'Saved the question in this chat and in Decide.', ts: '2026-11-17T10:00:05Z' },
    ].map(line => JSON.stringify(line)).join('\n') + '\n');
    await pg.query(`INSERT INTO conversation_history (id, thread_id, type, channel_id, agent_id, log_file, last_active_at)
      VALUES ($1, $1, 'chat', 'sulla-desktop', 'sulla-desktop', $2, '2026-11-17T10:00:05Z')`, [BACKEND, logFile]);
  }

  /** The renderer chat saved with its exact selection, then linked to the backend thread. */
  async function rendererChat(id: string, agentId: string | null, backendThreadId = BACKEND) {
    const { ConversationThreadStore } = await import('@pkg/agent/database/models/ConversationThreadStore');
    const { ConversationHistoryModel } = await import('@pkg/agent/database/models/ConversationHistoryModel');
    await ConversationThreadStore.saveThreadState(id, {
      thread: { id, title: 'QA menu', agentId, backendThreadId, messages: [{ id: 'u1', kind: 'user', text: 'Ask me the QA menu question', createdAt: 1 }] },
      queue: [], model: { id: 'grok-4.7', name: 'Grok 4.7' },
    });
    await ConversationHistoryModel.linkThreads([{ id, threadId: backendThreadId }]);
  }

  /** Redis key expired (or the app restarted); memory is empty; the real log recovery runs. */
  async function service(live?: Record<string, unknown>, owned = false) {
    const { GraphRegistry } = await import('../../../services/GraphRegistry');
    const { ConversationHistoryModel } = await import('@pkg/agent/database/models/ConversationHistoryModel');
    const repositories = await import('@pkg/agent/app/Repositories/ThreadStateRepository');
    const store = await import('../../../nodes/ThreadStateStore');
    const expiredRedis = { available: async() => true, load: async() => null } as any;
    const states = new repositories.FallbackThreadStateRepository(expiredRedis, new repositories.MemoryThreadStateRepository(), new repositories.LogRecoveryThreadStateRepository(ConversationHistoryModel), { log: () => undefined, error: () => undefined });
    const load = vi.spyOn(store, 'loadThreadState').mockImplementation(id => states.load(id) as any);
    vi.spyOn(GraphRegistry, 'get').mockReturnValue(live ? { state: { metadata: live } } as any : undefined);
    const inbox = await idleWakeFixture(owned);
    return { inbox, load, states, receiver: () => inbox.dispatchToAgent.mock.calls[0]?.[5] };
  }

  beforeEach(async() => { await database(); await backendConversation() });
  afterEach(async() => {
    await pg?.close();
    if (dir) (await import('node:fs')).rmSync(dir, { recursive: true, force: true });
  });

  it.each([
    ['the recorded shared default', 'rebuilt from the conversation log', 'sulla-desktop'],
    ['no recorded receiver', 'rebuilt from the conversation log', undefined],
    ['the recorded shared default', 'not recoverable', 'sulla-desktop'],
    ['no recorded receiver', 'not recoverable', undefined],
  ])('after a restart, routes the answer to the exact agent selected on the linked chat (%s, graph state %s)', async(_label, recovery, recorded) => {
    await rendererChat(CHAT, SELECTED);
    // Log recovery reads the newest row for the thread: the logged backend row, or the linked chat row (no log).
    if (recovery === 'rebuilt from the conversation log') await pg.query(`UPDATE conversation_history SET last_active_at = now() + interval '1 hour' WHERE id = $1`, [BACKEND]);
    const t = await service();
    // Precondition: what the restart really leaves behind carries no exact identity.
    const rebuilt = await t.states.load(BACKEND);
    if (recovery === 'rebuilt from the conversation log') {
      expect(rebuilt?.metadata).toMatchObject({ wsChannel: 'sulla-desktop' });
      expect((rebuilt?.metadata as any).agentId).toBeUndefined();
    } else expect(rebuilt).toBeNull();
    expect(await t.inbox.wakeInbox({ channel: 'sulla-desktop', threadId: BACKEND }, 'saved', answer(recorded))).toBe('accepted');
    expect(t.receiver()).toBe(SELECTED);
    expect(t.inbox.dispatchToAgent).toHaveBeenCalledTimes(1);
  });

  it('routes to the selected agent when a live graph was already reconstructed on the shared default', async() => {
    await rendererChat(CHAT, SELECTED);
    const t = await service({ agentId: 'sulla-desktop', wsChannel: 'sulla-desktop' });
    await t.inbox.wakeInbox({ channel: 'sulla-desktop', threadId: BACKEND }, 'saved', answer('sulla-desktop'));
    expect(t.receiver()).toBe(SELECTED);
  });

  it('keeps a recorded exact receiver (a worker launch) over a different chat selection', async() => {
    await rendererChat(CHAT, SELECTED);
    const t = await service();
    await t.inbox.wakeInbox({ channel: 'sulla-desktop', threadId: BACKEND }, 'saved', answer('codex-luna-worker'));
    expect(t.receiver()).toBe('codex-luna-worker');
  });

  it('keeps the exact agent that owns the live graph over a later, different chat selection', async() => {
    await rendererChat(CHAT, 'some-other-agent');
    const t = await service({ agentId: SELECTED, wsChannel: 'sulla-desktop' });
    await t.inbox.wakeInbox({ channel: 'sulla-desktop', threadId: BACKEND }, 'saved', answer('sulla-desktop'));
    expect(t.receiver()).toBe(SELECTED);
  });

  it('stays on the shared default when the user chose the default agent for that chat', async() => {
    await rendererChat(CHAT, null);
    const t = await service();
    await t.inbox.wakeInbox({ channel: 'sulla-desktop', threadId: BACKEND }, 'saved', answer('sulla-desktop'));
    expect(t.receiver()).toBe('sulla-desktop');
  });

  it.each([
    ['another exact agent', 'some-other-agent'],
    ['the default agent', null],
  ])('leaves the answer undelivered when linked chats disagree (%s), instead of running either agent', async(_label, otherSelection) => {
    await rendererChat(CHAT, SELECTED);
    await rendererChat('t_other_tab', otherSelection);
    const t = await service();
    await expect(t.inbox.wakeInbox({ channel: 'sulla-desktop', threadId: BACKEND }, 'saved', answer('sulla-desktop'))).rejects.toThrow(/ambiguous/i);
    expect(t.inbox.dispatchToAgent).not.toHaveBeenCalled();
    expect(t.inbox.deliveringDecisionThreads.size).toBe(0);
  });

  it('routes once to the exact agent when two linked chats saved the same selection', async() => {
    await rendererChat(CHAT, SELECTED);
    await rendererChat('t_other_tab', SELECTED);
    const t = await service();
    expect(await t.inbox.wakeInbox({ channel: 'sulla-desktop', threadId: BACKEND }, 'saved', answer('sulla-desktop'))).toBe('accepted');
    expect(t.receiver()).toBe(SELECTED);
    expect(t.inbox.dispatchToAgent).toHaveBeenCalledTimes(1);
  });

  it('ignores a selection saved on a chat for another backend thread', async() => {
    await rendererChat('t_unrelated', SELECTED, 'thread_unrelated');
    const t = await service();
    await t.inbox.wakeInbox({ channel: 'sulla-desktop', threadId: BACKEND }, 'saved', answer('sulla-desktop'));
    expect(t.receiver()).toBe('sulla-desktop');
  });

  it('leaves the answer undelivered for retry when the saved selection cannot be read, instead of running the default agent', async() => {
    await rendererChat(CHAT, SELECTED);
    const t = await service();
    const { postgresClient } = await import('@pkg/agent/database/PostgresClient');
    vi.mocked(postgresClient.transaction).mockRejectedValue(Object.assign(new Error('Connection terminated unexpectedly'), { code: 'ECONNRESET' }));
    await expect(t.inbox.wakeInbox({ channel: 'sulla-desktop', threadId: BACKEND }, 'saved', answer('sulla-desktop'))).rejects.toThrow('Connection terminated');
    expect(t.inbox.dispatchToAgent).not.toHaveBeenCalled();
    expect(t.inbox.deliveringDecisionThreads.size).toBe(0);
  });

  it('still defers an owned thread first, without dispatching', async() => {
    await rendererChat(CHAT, SELECTED);
    const t = await service(undefined, true);
    expect(await t.inbox.wakeInbox({ channel: 'sulla-desktop', threadId: BACKEND }, 'saved', answer('sulla-desktop'))).toBe('deferred');
    expect(t.inbox.dispatchToAgent).not.toHaveBeenCalled();
    expect(t.load).not.toHaveBeenCalled();
  });
});
