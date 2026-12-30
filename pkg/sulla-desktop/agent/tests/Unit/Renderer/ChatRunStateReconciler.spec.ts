// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Praxeic Inc.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.
// @vitest-environment jsdom

import { afterEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import { computed, nextTick, ref } from 'vue';

import { ChatRunStateReconciler, type ChatRunStateIpc } from '@pkg/pages/chat/services/ChatRunStateReconciler';
import { ChatController } from '@pkg/pages/chat/controller/ChatController';
import { PersonaAdapter } from '@pkg/pages/chat/services/PersonaAdapter';
import { asMessageId, asThreadId } from '@pkg/pages/chat/types/chat';

vi.mock('@pkg/utils/ipcRenderer', () => ({ ipcRenderer: {
  invoke: vi.fn(async(channel: string) => channel === 'decisions:list' || channel === 'chat-artifacts:list' ? [] : null),
  on: vi.fn(), removeListener: vi.fn(), send: vi.fn(), sendSync: vi.fn(),
} }));
vi.mock('@pkg/pages/agent/ChatInterface', () => ({ ChatInterface: class {} }));

const deferred = <T>() => {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(done => { resolve = done; });
  return { promise, resolve };
};

function fixture(reply?: Promise<unknown> | (() => Promise<unknown>), timeoutMs = 10_000) {
  const controller = new ChatController({ threadId: asThreadId('thread-a') });
  controller.thread.value = { ...controller.thread.value, backendThreadId: 'backend-a' };
  const invoke = vi.fn(() => typeof reply === 'function' ? reply() : reply ?? Promise.resolve('idle'));
  const ipc: ChatRunStateIpc = { invoke };
  const reconciler = new ChatRunStateReconciler(controller, ipc, 'tab-a', ChatRunStateReconciler.RECHECK_INTERVAL_MS, timeoutMs);
  onTestFinished(() => { reconciler.dispose(); controller.dispose(); });
  return { controller, invoke, reconciler };
}

function startRun(controller: ChatController, id = 'message-a') {
  controller.transitionRun({ type: 'send', messageId: asMessageId(id) });
}

afterEach(() => { vi.useRealTimers(); });

describe('ChatRunStateReconciler', () => {
  it('reconciles an authoritative idle response before settling interrupted tool steps', async() => {
    const { controller, invoke, reconciler } = fixture();
    startRun(controller);
    controller.appendMessage({
      id: asMessageId('tool-a'), kind: 'tool', createdAt: Date.now(), tool: 'read_file', desc: '', input: '', output: '', status: 'running',
    } as any);

    await reconciler.checkNow();

    expect(invoke).toHaveBeenCalledWith('chat:run-state', 'sulla-desktop', 'backend-a');
    expect(controller.runState.value.phase).toBe('idle');
    expect(controller.messages.value.find(message => message.id === 'tool-a')).toMatchObject({ status: 'error' });
  });

  it('restores the running indicator when the backend still owns an active run', async() => {
    const { controller, reconciler } = fixture(Promise.resolve('running'));

    await reconciler.checkNow();

    expect(controller.isRunning.value).toBe(true);
    expect(controller.runState.value.phase).toBe('thinking');
  });

  it('restores a streaming phase only when the latest transcript message is streaming', () => {
    const { controller } = fixture();
    controller.thread.value = { ...controller.thread.value, messages: [
      { id: asMessageId('stream-a'), kind: 'streaming', text: 'hello', createdAt: Date.now() } as any,
    ] };

    controller.restoreActiveRun();

    expect(controller.runState.value.phase).toBe('streaming');
  });

  it('does not query a missing backend thread or a remote-running thread', async() => {
    const first = fixture();
    first.controller.thread.value = { ...first.controller.thread.value, backendThreadId: '' };
    await first.reconciler.checkNow();
    expect(first.invoke).not.toHaveBeenCalled();

    const second = fixture();
    second.controller.remoteRunning.value = true;
    await second.reconciler.checkNow();
    expect(second.invoke).not.toHaveBeenCalled();
  });

  // Break-it 1: an old `false` response must never clear a fresh send started after the request.
  it('does not clobber a newly started send when the prior run check returns false', async() => {
    const reply = deferred<unknown>();
    const { controller, reconciler } = fixture(reply.promise);
    startRun(controller);
    const check = reconciler.checkNow();
    const generation = controller.runGeneration;

    controller.transitionRun({ type: 'idle' });
    controller.send('new run');
    expect(controller.runGeneration).toBeGreaterThan(generation);
    expect(controller.runState.value.phase).toBe('thinking');
    reply.resolve('idle');
    await check;

    expect(controller.runState.value.phase).toBe('thinking');
  });

  // Break-it 2: an answer for thread A is stale after the controller switches to thread B.
  it('ignores an in-flight false response after the controller switches threads', async() => {
    const reply = deferred<unknown>();
    const { controller, reconciler } = fixture(reply.promise);
    startRun(controller, 'thread-a-run');
    const check = reconciler.checkNow();

    controller.thread.value = { ...controller.thread.value, id: asThreadId('thread-b'), backendThreadId: 'backend-b' };
    startRun(controller, 'thread-b-run');
    reply.resolve('idle');
    await check;

    expect(controller.runState.value.phase).toBe('thinking');
    expect(controller.thread.value.backendThreadId).toBe('backend-b');
  });

  // Break-it 3: mobile/remote runs are not reconciled through the local graph IPC.
  it('does not clear or query a run that becomes remote while the request is pending', async() => {
    const reply = deferred<unknown>();
    const { controller, invoke, reconciler } = fixture(reply.promise);
    startRun(controller);
    const check = reconciler.checkNow();
    controller.remoteRunning.value = true;
    reply.resolve('idle');
    await check;

    expect(invoke).toHaveBeenCalledTimes(1);
    expect(controller.runState.value.phase).toBe('thinking');
  });

  // Break-it 4: periodic status checks stop when the run clears, thread changes, or the owner unmounts.
  it('clears periodic stalled checks when the stall clears, thread switches, or the reconciler is disposed', () => {
    vi.useFakeTimers();
    const { controller, reconciler } = fixture();

    reconciler.setStalled(true);
    expect(vi.getTimerCount()).toBe(1);
    reconciler.setStalled(false);
    expect(vi.getTimerCount()).toBe(0);

    // Thread switch while still stalled: the old timer is dropped and one fresh timer restarts for the new thread.
    reconciler.setStalled(true);
    controller.thread.value = { ...controller.thread.value, id: asThreadId('thread-b'), backendThreadId: 'backend-b' };
    expect(vi.getTimerCount()).toBe(1);
    reconciler.setStalled(false);
    expect(vi.getTimerCount()).toBe(0);

    reconciler.setStalled(true);
    reconciler.dispose();
    expect(vi.getTimerCount()).toBe(0);
  });

  // Break-it 6: overlapping Check status clicks share one in-flight IPC request.
  it('deduplicates rapid status checks for the same thread until the request resolves', async() => {
    const reply = deferred<unknown>();
    const { invoke, reconciler } = fixture(reply.promise);
    const first = reconciler.checkNow();
    const second = reconciler.checkNow();

    expect(second).toBe(first);
    expect(invoke).toHaveBeenCalledTimes(1);
    expect(reconciler.checking.value).toBe(true);
    reply.resolve('running');
    await Promise.all([first, second]);
    expect(reconciler.checking.value).toBe(false);
  });

  it('does not clear a just-sent local run when an automatic false check lands in the admission grace window', async() => {
    vi.useFakeTimers();
    vi.setSystemTime(1_800_000_000_000);
    const { controller, reconciler } = fixture();

    controller.send('local run');
    await reconciler.checkNow();

    expect(controller.runState.value.phase).toBe('thinking');
  });

  it('protects delegated sends during admission grace, while a manual check can still settle idle', async() => {
    vi.useFakeTimers();
    vi.setSystemTime(1_800_000_000_000);
    const { controller, reconciler } = fixture();
    controller.setSendHandler(() => controller.transitionRun({ type: 'send', messageId: asMessageId('delegated-run') }));

    controller.send('delegated run');
    await reconciler.checkNow();
    expect(controller.runState.value.phase).toBe('thinking');

    await reconciler.checkNow({ manual: true });
    expect(controller.runState.value.phase).toBe('idle');
  });

  it('keeps manual false checks guarded when a newer send starts while IPC is pending', async() => {
    const reply = deferred<unknown>();
    const { controller, reconciler } = fixture(reply.promise);
    controller.send('first run');
    const check = reconciler.checkNow({ manual: true });
    controller.transitionRun({ type: 'idle' });
    controller.send('newer run');
    reply.resolve('idle');
    await check;

    expect(controller.runState.value.phase).toBe('thinking');
  });

  it('starts a fresh IPC check instead of sharing one from an older run generation', async() => {
    const firstReply = deferred<unknown>();
    const secondReply = deferred<unknown>();
    const replies = [firstReply.promise, secondReply.promise];
    const { controller, invoke, reconciler } = fixture(() => replies.shift()!);
    const staleCheck = reconciler.checkNow();

    controller.send('new run');
    const currentCheck = reconciler.checkNow();
    expect(invoke).toHaveBeenCalledTimes(2);

    firstReply.resolve('idle');
    secondReply.resolve('running');
    await Promise.all([staleCheck, currentCheck]);
    expect(controller.runState.value.phase).toBe('thinking');
  });

  it('wires backend idle reconciliation through PersonaAdapter and re-arms on a later graph-running update', async() => {
    const controller = new ChatController({ threadId: asThreadId('thread-a') });
    controller.thread.value = { ...controller.thread.value, backendThreadId: 'backend-a' };
    const persona = { graphRunning: ref(true), currentActivity: ref('Running a tool'), messagesRevision: ref(0), messages: [] as any[] };
    const ci: any = {
      persona,
      threadId: ref('backend-a'),
      requestResumeSnapshot: async() => [],
      hasMessages: computed(() => false),
      graphRunning: computed(() => persona.graphRunning.value),
      currentActivity: computed(() => persona.currentActivity.value),
      messages: ref([]),
      messagesRevision: ref(0),
      showContinueButton: computed(() => false),
      totalTokensUsed: ref(0), totalPromptTokens: ref(0), totalCompletionTokens: ref(0),
      totalInputCost: ref(0), totalOutputCost: ref(0), totalCost: ref(0), responseCount: ref(0),
      averageResponseTime: ref(0), tokensPerSecond: ref(0),
      onHumanSendReceipt: () => () => undefined,
      onSpeakDispatch: () => () => undefined,
      dispose: vi.fn(),
      reconcileIdle() {
        persona.graphRunning.value = false;
        persona.currentActivity.value = '';
      },
    };
    const adapter = new PersonaAdapter(controller, {}, ci);
    const reconciler = new ChatRunStateReconciler(controller, { invoke: vi.fn(async() => 'idle') });

    await reconciler.checkNow();
    await nextTick();
    expect(ci.graphRunning.value).toBe(false);
    expect(ci.currentActivity.value).toBe('');
    expect(controller.runState.value.phase).toBe('idle');

    persona.graphRunning.value = true;
    await nextTick();
    expect(controller.isRunning.value).toBe(true);

    reconciler.dispose();
    adapter.dispose();
    controller.dispose();
  });

  it('times out a hung IPC check, clears checking, releases its timer, and allows a retry', async() => {
    vi.useFakeTimers();
    const never = new Promise<unknown>(() => undefined);
    const { invoke, reconciler } = fixture(never, 100);
    const check = reconciler.checkNow();
    expect(reconciler.checking.value).toBe(true);

    await vi.advanceTimersByTimeAsync(100);
    await check;

    expect(reconciler.checking.value).toBe(false);
    expect(vi.getTimerCount()).toBe(0);
    const retry = reconciler.checkNow();
    expect(invoke).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(100);
    await retry;
    expect(vi.getTimerCount()).toBe(0);
  });

  it('rechecks a stalled run on the configured periodic interval', async() => {
    vi.useFakeTimers();
    const { invoke, reconciler } = fixture(undefined, 1000);
    reconciler.setStalled(true);

    await vi.advanceTimersByTimeAsync(ChatRunStateReconciler.RECHECK_INTERVAL_MS);

    expect(invoke).toHaveBeenCalledTimes(1);
    expect(reconciler.checking.value).toBe(false);
  });

  it.each([
    ['user stop', { type: 'stop' as const }],
    ['step limit', { type: 'hitLimit' as const }],
    ['error', { type: 'error' as const, message: 'failed' }],
  ])('does not let stale backend idle reconciliation replace a terminal %s state', (_label, event) => {
    const { controller } = fixture();
    startRun(controller);
    const beforeTerminal = controller.runGeneration;
    controller.transitionRun(event as any);
    expect(controller.runGeneration).toBeGreaterThan(beforeTerminal);
    const terminal = controller.runState.value;

    controller.reconcileIdleFromBackend();

    expect(controller.runState.value).toEqual(terminal);
  });
});
