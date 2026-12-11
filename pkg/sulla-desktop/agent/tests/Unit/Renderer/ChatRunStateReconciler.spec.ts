// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { afterEach, describe, expect, it, onTestFinished, vi } from 'vitest';

import { ChatRunStateReconciler, type ChatRunStateIpc } from '@pkg/pages/chat/services/ChatRunStateReconciler';
import { ChatController } from '@pkg/pages/chat/controller/ChatController';
import { asMessageId, asThreadId } from '@pkg/pages/chat/types/chat';

const deferred = <T>() => {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(done => { resolve = done; });
  return { promise, resolve };
};

function fixture(reply?: Promise<unknown>) {
  const controller = new ChatController({ threadId: asThreadId('thread-a') });
  controller.thread.value = { ...controller.thread.value, backendThreadId: 'backend-a' };
  const invoke = vi.fn(() => reply ?? Promise.resolve(false));
  const ipc: ChatRunStateIpc = { invoke };
  const reconciler = new ChatRunStateReconciler(controller, ipc, 'tab-a');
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
    const { controller, reconciler } = fixture(Promise.resolve(true));

    await reconciler.checkNow();

    expect(controller.isRunning.value).toBe(true);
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
    reply.resolve(false);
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
    reply.resolve(false);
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
    reply.resolve(false);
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

    reconciler.setStalled(true);
    controller.thread.value = { ...controller.thread.value, id: asThreadId('thread-b'), backendThreadId: 'backend-b' };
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
    reply.resolve(true);
    await Promise.all([first, second]);
    expect(reconciler.checking.value).toBe(false);
  });
});
