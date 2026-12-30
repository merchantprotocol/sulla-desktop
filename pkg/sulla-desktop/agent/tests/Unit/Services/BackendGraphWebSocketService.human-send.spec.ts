// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Praxeic Inc.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { afterEach, describe, expect, it, vi } from 'vitest';

import '../../Support/TestHomeEnv';

vi.mock('electron', () => ({ app: { getPath: () => '/tmp', getVersion: () => '0.0.0-test', isPackaged: false }, safeStorage: {} }));

const channelId = 'sulla-desktop';
const threadId = 'thread-human-send';

async function createIntakeHarness() {
  const { BackendGraphWebSocketService } = await import('../../../services/BackendGraphWebSocketService');
  const { GraphRegistry } = await import('../../../services/GraphRegistry');
  const state = { messages: [] as any[], metadata: { threadId, currentTool: 'bash' } };
  const sent: { channelId: string; msg: any }[] = [];
  const service = Object.create(BackendGraphWebSocketService.prototype) as any;
  service.wsService = { send: (target: string, msg: any) => { sent.push({ channelId: target, msg }); return true } };
  service.activeAborts = new Map([[`${ channelId }|${ threadId }`, new AbortController()]]);
  service.humanSendReceipts = new Map();
  service.humanSendDurability = new Map();
  const acceptedSendIds = new Set<string>();
  service.pendingChatTurns = {
    accept: vi.fn(async(turn: { sendId: string }) => {
      const dispatch = !acceptedSendIds.has(turn.sendId);
      acceptedSendIds.add(turn.sendId);
      return { accepted: true, dispatch, durable: true, status: 'pending' };
    }),
    markCompleted: vi.fn(async() => undefined),
    markFailed: vi.fn(async() => undefined),
    cancel: vi.fn(async() => undefined),
    cancelOwned: vi.fn(async() => undefined),
  };
  service.runtimeLeaseService = { runtimeId: 'test-runtime', start() {}, stop: async() => {} };
  service.cancelledHumanSends = new Set();
  service.humanSendInFlight = new Set();
  service.humanSendWaitRecorder = { accepted: vi.fn() };
  service.applySupportSessionCapability = vi.fn(async() => undefined);
  service.dispatchToAgent = vi.fn(async() => 'accepted');
  const graphLookup = vi.spyOn(GraphRegistry, 'get').mockImplementation((id: string) => id === threadId ? { state } as any : null);
  const handle = (type: string, data: Record<string, unknown>) => service.handleChannelMessage(channelId, channelId, { type, data } as any);
  return { service, state, sent, handle, graphLookup };
}

afterEach(() => vi.restoreAllMocks());

describe('human message acceptance during an active run', () => {
  // Story: Jonathon's waiting chat is answered once after restart even when its former owner's lease is still live.
  // Asked: 2026-12-23 · Source: A9 review finding MF1 / acceptance A9
  // Catches: a lease-blocked resend being cached as accepted and therefore never retried after the owner dies.
  it('MF1 defers a live-owner resend without caching acceptance, then dispatches it once after recovery', async() => {
    const { service, state, sent, handle } = await createIntakeHarness();
    service.pendingChatTurns.accept
      .mockResolvedValueOnce({ accepted: false, dispatch: false, durable: true, status: 'pending', deferred: true })
      .mockResolvedValueOnce({ accepted: true, dispatch: true, durable: true, status: 'pending' });
    const packet = { content: 'recover once', threadId, metadata: {}, humanSend: { sendId: 'mf1', route: 'steer', enqueuedAtMs: 1 } };

    await handle('inject_message', packet);
    await handle('inject_message', packet);

    expect(sent.filter(item => item.msg.type === 'human_send_receipt').map(item => item.msg.data.status)).toEqual(['deferred', 'accepted']);
    expect(state.messages.filter(message => message.id === 'user_mf1')).toHaveLength(1);
    expect(service.humanSendReceipts.get(`${ channelId }|${ threadId }|mf1`)).toBeTruthy();
  });

  // Story: Jonathon can keep chatting when durable acceptance storage is unavailable.
  // Asked: 2026-12-23 · Source: A9 review finding MF2 / acceptance A9
  // Catches: a database acceptance failure dropping or indefinitely blocking the live message.
  it('MF2 fails open exactly once when durable acceptance times out', async() => {
    const { service, state, sent, handle } = await createIntakeHarness();
    service.pendingChatTurns.accept.mockRejectedValueOnce(new Error('statement timeout'));

    await handle('inject_message', {
      content: 'send during outage', threadId, metadata: {},
      humanSend: { sendId: 'mf2', route: 'steer', enqueuedAtMs: 2 },
    });

    expect(state.messages.filter(message => message.id === 'user_mf2')).toHaveLength(1);
    expect(sent.filter(item => item.msg.type === 'human_send_receipt').map(item => item.msg.data))
      .toEqual([expect.objectContaining({ sendId: 'mf2', status: 'accepted', durable: false })]);
  });

  it('steers a deterministic decision answer through the ordinary user-message route exactly once', async() => {
    // risk: decision liveness — answering a card must reach an in-flight asker without starting a competing run or duplicating the steer.
    const { service, state, handle } = await createIntakeHarness();
    const followUp = {
      content: '[Decision answered by your human]\n\nChoose a color\n\nColor?\nOptions:\n1. Blue\nAnswer: Blue',
      threadId,
      metadata: { source: 'decision_follow_up', inputSource: 'system' },
      humanSend: { sendId: 'decision-answer:decision-1' },
    };

    await handle('user_message', followUp);
    await handle('user_message', followUp);

    expect(state.messages).toHaveLength(1);
    expect(state.messages[0]).toMatchObject({ id: 'user_decision-answer:decision-1', role: 'user', metadata: {
      source: 'decision_follow_up', humanSendId: 'decision-answer:decision-1',
    } });
    expect(service.dispatchToAgent).not.toHaveBeenCalled();
  });

  it('steers an ordinary decision answer into a hidden delegated thread', async() => {
    // risk: delegated task liveness — a hidden child thread must receive the answer in its own state, not the parent or a new chat.
    const { service, state, handle } = await createIntakeHarness();
    (state.metadata as any).delegatedRunActive = true;
    service.activeAborts.clear();
    const { agentJobLifecycle } = await import('../../../services/AgentJobLifecycleService');
    const wake = vi.spyOn(agentJobLifecycle, 'wake').mockReturnValue(true);
    vi.spyOn(agentJobLifecycle, 'hasLiveWaiter').mockReturnValue(true);

    await handle('user_message', {
      content: 'Answer: Blue', threadId, metadata: { source: 'decision_follow_up', inputSource: 'system' },
      humanSend: { sendId: 'decision-answer:hidden-decision' },
    });

    expect(state.messages).toHaveLength(1);
    expect(state.messages[0]).toMatchObject({ id: 'user_decision-answer:hidden-decision', content: 'Answer: Blue' });
    expect(service.dispatchToAgent).not.toHaveBeenCalled();
    expect(wake).toHaveBeenCalledWith(threadId);
  });

  it('starts the normal user turn when the original asker is idle', async() => {
    // risk: decision liveness — a root-chat asker with no open tab must consume its saved answer as an ordinary new turn in that exact thread.
    const { service, handle } = await createIntakeHarness();
    service.activeAborts.clear();

    await handle('user_message', {
      content: '[Decision answered by your human]\n\nChoose a color\n\nColor?\nAnswer: Blue',
      threadId,
      metadata: { source: 'decision_follow_up', inputSource: 'system' },
      humanSend: { sendId: 'decision-answer:idle-decision' },
    });

    expect(service.dispatchToAgent).toHaveBeenCalledTimes(1);
    expect(service.dispatchToAgent.mock.calls[0][2]).toContain('Answer: Blue');
    expect(service.dispatchToAgent.mock.calls[0][3]).toBe(threadId);
    expect(service.dispatchToAgent.mock.calls[0][7].humanSend).toMatchObject({
      sendId: 'decision-answer:idle-decision', route: 'idle', path: 'sent_fresh',
    });
    expect(service.dispatchToAgent.mock.calls[0][2]).toContain('[Decision answered by your human]');
    expect(service.dispatchToAgent.mock.calls[0][2]).toContain('Answer: Blue');
  });

  it('retries a durable root-chat answer when its wake event arrives with no chat tab open', async() => {
    // risk: liveness — the durable answer outbox event must start the worker-side retry path even without a visible chat.
    const { service, handle } = await createIntakeHarness();
    service.activeAborts.clear();
    service.retryDecisionAnswers = vi.fn(async() => undefined);
    const { decisionService } = await import('../../../services/DecisionService');
    vi.spyOn(decisionService, 'find').mockResolvedValue({ id: 'idle-decision', channel: channelId, kind: 'question', answerDelivery: 'queued' } as any);

    await handle('decision_answer_queued', { decisionId: 'idle-decision' });

    expect(decisionService.find).toHaveBeenCalledExactlyOnceWith('idle-decision');
    expect(service.retryDecisionAnswers).toHaveBeenCalledOnce();
  });

  it('accepts a steer alongside a simultaneous helper completion and dedupes a retried send id', async() => {
    // risk: a live steer must not create a second graph or overwrite a helper completion racing into the same state
    const { service, state, sent, handle } = await createIntakeHarness();
    const helperCompletion = { id: 'helper-result', role: 'assistant', content: 'helper result' };
    const humanSend = { sendId: 'hs-one', route: 'steer', enqueuedAtMs: 100 };
    const message = { content: 'continue with this', threadId, metadata: { supportSessionId: 'support-session' }, humanSend };
    service.applySupportSessionCapability = vi.fn(async() => { state.messages.push(helperCompletion); });

    await handle('inject_message', message);
    await handle('inject_message', message); // same packet retried after its transport acknowledgement raced

    expect(state.messages).toHaveLength(2);
    expect(state.messages.filter(item => item.content === 'continue with this')).toHaveLength(1);
    expect(state.messages.filter(item => item.id === 'helper-result')).toHaveLength(1);
    expect(service.dispatchToAgent).not.toHaveBeenCalled();
    expect(service.humanSendWaitRecorder.accepted).toHaveBeenCalledTimes(1);
    const receipts = sent.filter(item => item.msg.type === 'human_send_receipt');
    expect(receipts.map(item => item.msg.data.status)).toEqual(['accepted', 'accepted']);
    expect(receipts.every(item => item.msg.data.sendId === 'hs-one' && item.msg.data.route === 'steer')).toBe(true);
  });

  it('cancels a not-yet-accepted send id before a queued packet can append it', async() => {
    // risk: Stop racing an unaccepted packet must leave it in the composer queue, not inject or restart a run
    const { service, state, sent, handle } = await createIntakeHarness();

    await handle('cancel_human_send', { threadId, sendIds: ['hs-cancel'] });
    await handle('inject_message', {
      content: 'must stay queued', threadId, metadata: {},
      humanSend: { sendId: 'hs-cancel', route: 'steer', enqueuedAtMs: 100 },
    });

    expect(state.messages).toHaveLength(0);
    expect(service.dispatchToAgent).not.toHaveBeenCalled();
    expect(sent.filter(item => item.msg.type === 'human_send_receipt').map(item => item.msg.data.status)).toEqual(['cancelled', 'cancelled']);
  });

  it('rejects a route-changing send into a visible new-turn queue while the backend run is active', async() => {
    // risk: Ask-agent/use-case routing must not replace the live run when the renderer's run flag is stale
    const { service, sent, handle } = await createIntakeHarness();
    await handle('user_message', {
      content: 'route this', threadId, metadata: { agentId: 'analyst', useCaseIntent: { type: 'agent', slug: 'analyst' } },
      humanSend: { sendId: 'hs-route', route: 'new_turn', enqueuedAtMs: 150 },
    });

    const receipt = sent.find(item => item.msg.type === 'human_send_receipt')?.msg.data;
    expect(receipt).toMatchObject({ sendId: 'hs-route', threadId, route: 'new_turn', path: 'queued', status: 'rejected' });
    expect(service.dispatchToAgent).not.toHaveBeenCalled();
  });

  it('hands an inject to a fresh turn if the active run finishes during capability setup', async() => {
    // risk: a last-second send must be consumed by the old run or redelivered once, never orphaned
    const { service, state, sent, handle } = await createIntakeHarness();
    const runKey = `${ channelId }|${ threadId }`;
    service.applySupportSessionCapability = vi.fn(async() => {
      service.activeAborts.set(runKey, new AbortController());
    });
    service.dispatchToAgent = vi.fn(async(...args: any[]) => {
      const acceptedSend = args[7]?.humanSend;
      if (acceptedSend) service.acceptHumanSend(channelId, threadId, acceptedSend);
      return 'accepted';
    });

    await handle('inject_message', {
      content: 'arrived at finish', threadId,
      metadata: { supportSessionId: 'support-session' },
      humanSend: { sendId: 'hs-finish-race', route: 'steer', enqueuedAtMs: 175 },
    });

    expect(state.messages.filter(item => item.content === 'arrived at finish')).toHaveLength(0);
    expect(service.dispatchToAgent).toHaveBeenCalledTimes(1);
    expect(service.dispatchToAgent.mock.calls[0][7].humanSend).toMatchObject({ sendId: 'hs-finish-race', route: 'new_turn', path: 'sent_fresh' });
    expect(sent.filter(item => item.msg.type === 'human_send_receipt').map(item => item.msg.data.status)).toEqual(['accepted']);
  });

  it('tells the renderer whether a steer reached the live turn or waits for the next step, then promotes on delivery', async() => {
    // risk: Send now into a provider without live input (CLI agents, API models mid-tool) looks like nothing happened,
    // and later delivery must clear the pending row without duplicating synchronous live receipts
    const { state, sent, handle } = await createIntakeHarness();
    const { onSteer } = await import('../../../utils/steerChannel');
    const send = (sendId: string) => handle('inject_message', { content: sendId, threadId, metadata: {}, humanSend: { sendId, route: 'steer', enqueuedAtMs: 400 } });

    await send('hs-next-step');
    await send('hs-next-step'); // retried packet keeps the same answer while still deferred
    const stop = onSteer(state, () => true); // consumes the deferred steer -> emits deliveredLive: true
    await send('hs-next-step'); // duplicate after delivery now reflects deliveredLive: true
    await send('hs-live'); // synchronous live steer emits ONLY one receipt (deliveredLive: true)
    stop();

    const receipts = sent.filter(item => item.msg.type === 'human_send_receipt').map(item => [item.msg.data.sendId, item.msg.data.deliveredLive]);
    expect(receipts).toEqual([
      ['hs-next-step', false],
      ['hs-next-step', false],
      ['hs-next-step', true],
      ['hs-next-step', true],
      ['hs-live', true],
    ]);
  });

  it('promotes a deferred steer to deliveredLive: true when markSteerDelivered or reofferPendingSteers fires, including delegated runs', async() => {
    // risk: pending row stays stuck as "Delivered — next step" for the entire multi-cycle run after the model starts reading it
    const { service, state, sent, handle } = await createIntakeHarness();
    const { markSteerDelivered, markSteerPending, onSteer, reofferPendingSteers } = await import('../../../utils/steerChannel');

    // 1. Deferred steer promoted via direct markSteerDelivered (e.g. BaseNode.onModelRequestStart)
    await handle('inject_message', {
      content: 'read on next step', threadId, metadata: {},
      humanSend: { sendId: 'hs-direct', route: 'steer', enqueuedAtMs: 500 },
    });
    expect(sent.filter(item => item.msg.type === 'human_send_receipt').map(item => [item.msg.data.sendId, item.msg.data.deliveredLive]))
      .toEqual([['hs-direct', false]]);

    markSteerDelivered(state.messages[0], 'api_prompt');
    // Repeated markSteerPending + markSteerDelivered must be idempotent (no duplicate receipts)
    markSteerPending(state.messages[0]);
    markSteerDelivered(state.messages[0], 'api_prompt');

    // Duplicate cancel_human_send after promotion also reflects deliveredLive: true
    await handle('cancel_human_send', { threadId, sendIds: ['hs-direct'] });

    expect(service.pendingChatTurns.cancel).not.toHaveBeenCalled();
    expect(sent.filter(item => item.msg.type === 'human_send_receipt').map(item => [item.msg.data.sendId, item.msg.data.deliveredLive]))
      .toEqual([['hs-direct', false], ['hs-direct', true], ['hs-direct', true]]);
    expect(service.humanSendReceipts.get(`${ channelId }|${ threadId }|hs-direct`)?.deliveredLive).toBe(true);

    // 2. Deferred steer promoted via reofferPendingSteers (e.g. post-tool boundary)
    let acceptNow = false;
    const stop = onSteer(state, () => acceptNow);
    await handle('inject_message', {
      content: 'wait for tool end', threadId, metadata: {},
      humanSend: { sendId: 'hs-reoffer', route: 'steer', enqueuedAtMs: 510 },
    });
    expect(sent.filter(item => item.msg.type === 'human_send_receipt' && item.msg.data.sendId === 'hs-reoffer')
      .map(item => item.msg.data.deliveredLive)).toEqual([false]);

    acceptNow = true;
    reofferPendingSteers(state);
    stop();
    expect(sent.filter(item => item.msg.type === 'human_send_receipt' && item.msg.data.sendId === 'hs-reoffer')
      .map(item => item.msg.data.deliveredLive)).toEqual([false, true]);

    // 3. Delegated running thread also promotes when markSteerDelivered fires
    (state.metadata as any).delegatedRunActive = true;
    service.activeAborts.clear();
    await handle('inject_message', {
      content: 'delegated steer', threadId, metadata: {},
      humanSend: { sendId: 'hs-delegated', route: 'steer', enqueuedAtMs: 520 },
    });
    const delegatedMsg = state.messages.find(m => m.id === 'user_hs-delegated');
    expect(delegatedMsg).toBeTruthy();
    markSteerDelivered(delegatedMsg, 'api_prompt');
    expect(sent.filter(item => item.msg.type === 'human_send_receipt' && item.msg.data.sendId === 'hs-delegated')
      .map(item => item.msg.data.deliveredLive)).toEqual([false, true]);
  });

  it('promotes deferred steer ledger entries to deliveredLive: true when replayed as a run-end follow-up turn', async() => {
    // risk: a leftover steer replayed as a follow-up turn previously hit prior in acceptHumanSend and re-emitted deliveredLive: false
    const { service, state, sent, handle } = await createIntakeHarness();
    const { takePendingSteers } = await import('../../../utils/steerChannel');

    await handle('inject_message', {
      content: 'leftover 1', threadId, metadata: {},
      humanSend: { sendId: 'hs-leftover-1', route: 'steer', enqueuedAtMs: 700 },
    });
    await handle('inject_message', {
      content: 'leftover 2', threadId, metadata: {},
      humanSend: { sendId: 'hs-leftover-2', route: 'steer', enqueuedAtMs: 705 },
    });
    expect(service.humanSendReceipts.get(`${ channelId }|${ threadId }|hs-leftover-1`)?.deliveredLive).toBe(false);
    expect(service.humanSendReceipts.get(`${ channelId }|${ threadId }|hs-leftover-2`)?.deliveredLive).toBe(false);

    const leftovers = takePendingSteers(state as any);
    expect(leftovers).toHaveLength(2);

    // Follow-up turn accepts the coalesced continuationSend (route: 'new_turn', deliveredLive: undefined)
    const continuationSend = {
      sendId: 'hs-leftover-1',
      coalescedSendIds: ['hs-leftover-2'],
      route: 'new_turn' as const,
      path: 'sent_fresh' as const,
      enqueuedAtMs: 700,
    };
    expect(service.acceptHumanSend(channelId, threadId, continuationSend)).toBe(true);
    expect(service.humanSendReceipts.get(`${ channelId }|${ threadId }|hs-leftover-1`)?.deliveredLive).toBe(true);
    expect(service.humanSendReceipts.get(`${ channelId }|${ threadId }|hs-leftover-2`)?.deliveredLive).toBe(true);

    // Duplicate cancel_human_send after promotion also reports deliveredLive: true
    await handle('cancel_human_send', { threadId, sendIds: ['hs-leftover-1', 'hs-leftover-2'] });
    expect(service.pendingChatTurns.cancel).not.toHaveBeenCalled();
    expect(sent.filter(item => item.msg.type === 'human_send_receipt' && item.msg.data.sendId === 'hs-leftover-1')
      .map(item => item.msg.data.deliveredLive)).toEqual([false, true, true]);
    expect(sent.filter(item => item.msg.type === 'human_send_receipt' && item.msg.data.sendId === 'hs-leftover-2')
      .map(item => item.msg.data.deliveredLive)).toEqual([false, true, true]);
  });

  it('does not leak humanSendInFlight on early exits so retries with the same sendId are not blackholed', async() => {
    // risk: an early return after adding sendKey to humanSendInFlight permanently swallows every subsequent retry with that sendId
    const { service, state, sent, handle } = await createIntakeHarness();

    // Early exit: unknown msg.type with a valid humanSend + content
    await handle('unknown_message_type', {
      content: 'ignored type', threadId, metadata: {},
      humanSend: { sendId: 'hs-early-unknown', route: 'steer', enqueuedAtMs: 600 },
    });
    expect(service.humanSendInFlight.size).toBe(0);
    expect(sent.filter(item => item.msg.type === 'human_send_receipt' && item.msg.data.sendId === 'hs-early-unknown')
      .map(item => item.msg.data.status)).toEqual(['rejected']);

    // Subsequent valid retry with the same sendId succeeds cleanly instead of being dropped as in-flight
    await handle('inject_message', {
      content: 'now valid', threadId, metadata: {},
      humanSend: { sendId: 'hs-early-unknown', route: 'steer', enqueuedAtMs: 600 },
    });
    expect(state.messages.some(m => m.id === 'user_hs-early-unknown')).toBe(true);
    expect(service.humanSendInFlight.size).toBe(0);

    // Early exit: mobile relay channel with no active relay run
    service.relayRuns = new Map();
    await service.handleChannelMessage('mobile-relay', 'mobile-relay', {
      type: 'inject_message',
      data: { content: 'relay steer', threadId, metadata: {}, humanSend: { sendId: 'hs-relay-early', route: 'steer', enqueuedAtMs: 610 } },
    });
    expect(service.humanSendInFlight.size).toBe(0);
    expect(sent.filter(item => item.msg.type === 'human_send_receipt' && item.msg.data.sendId === 'hs-relay-early')
      .map(item => item.msg.data.status)).toEqual(['rejected']);
  });

  it('appends five rapid steers once each and preserves send order', async() => {
    // risk: bursts of typed messages must be delivered once and in FIFO order
    const { service, state, handle } = await createIntakeHarness();
    for (let index = 1; index <= 5; index++) {
      await handle('inject_message', {
        content: `message ${ index }`, threadId, metadata: {},
        humanSend: { sendId: `hs-fast-${ index }`, route: 'steer', enqueuedAtMs: 200 + index },
      });
    }

    expect(state.messages.map(item => item.content)).toEqual(['message 1', 'message 2', 'message 3', 'message 4', 'message 5']);
    expect(service.humanSendReceipts.size).toBe(5);
  });

  it('acknowledges every coalesced voice fragment for one combined backend message', async() => {
    // risk: voice backstop coalescing must keep all fragment ids retry-safe without duplicating the utterance
    const { service, state, sent, handle } = await createIntakeHarness();
    await handle('inject_message', {
      content: 'hello there', threadId, metadata: {},
      humanSend: { sendId: 'hs-voice-one', coalescedSendIds: ['hs-voice-two'], route: 'steer', enqueuedAtMs: 250 },
    });

    expect(state.messages).toHaveLength(1);
    expect(state.messages[0].content).toBe('hello there');
    expect(service.humanSendReceipts.size).toBe(2);
    expect(sent.filter(item => item.msg.type === 'human_send_receipt').map(item => item.msg.data.sendId)).toEqual(['hs-voice-one', 'hs-voice-two']);
  });
});

describe('a steer into a running Sulla chat moves where inbound Agent DMs land', () => {
  it('makes an older, still-running Sulla chat the default once the human steers into it', async() => { // risk: lost inbound DMs — a DM landed in a chat the human had left
    const { A2aVisibleDmThreadAllocator, A2aVisibleThreadRepository, DefaultSullaChatThreadRecorder, HumanTurnSequence } = await import('../../../services/A2aVisibleDmThread');
    const values = new Map<string, unknown>();
    const settings = {
      get: async(key: string, fallback: unknown = null) => values.has(key) ? values.get(key) : fallback,
      set: async(key: string, value: unknown) => { values.set(key, value) },
    };
    const repository = new A2aVisibleThreadRepository(settings);
    const { service, state, handle } = await createIntakeHarness();
    (state.metadata as any).agentId = 'sulla-desktop';
    service.humanTurnSequence = new HumanTurnSequence();
    service.defaultSullaChatRecorder = new DefaultSullaChatThreadRecorder(repository);

    // The human last started a fresh turn in a newer Sulla chat...
    await service.defaultSullaChatRecorder.observe({ channelId, threadId: 'newer-chat', agentId: 'sulla-desktop', humanSend: true, acceptedSeq: service.humanTurnSequence.next() });
    // ...then switched back and steered the older chat, whose run is still going.
    await handle('inject_message', { content: 'back here', threadId, metadata: {}, humanSend: { sendId: 'hs-back', route: 'steer', enqueuedAtMs: 300 } });
    await new Promise(resolve => setTimeout(resolve, 10));

    expect(state.messages.map(item => item.content)).toEqual(['back here']);
    expect(await repository.defaultSullaChatThread()).toBe(threadId);
    const allocator = new A2aVisibleDmThreadAllocator(repository, { announce: async() => undefined }, () => 'minted');
    expect(await allocator.allocate('agent-dm', 'dm-1', 'root-1', 'sulla')).toBe(threadId);
  });
});
