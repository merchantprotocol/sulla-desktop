// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Praxeic Inc.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { describe, expect, it, vi } from 'vitest';

import { ChatController } from '@pkg/pages/chat/controller/ChatController';
import { newAttachmentId, newMessageId } from '@pkg/pages/chat/types/chat';

function runningController() {
  const controller = new ChatController();
  controller.transitionRun({ type: 'send', messageId: newMessageId() });
  return controller;
}

const flush = () => new Promise(resolve => setTimeout(resolve, 0));

describe('ChatController "Send now" feedback', () => {
  it('shows a send-now steer as Sending while the inject is in flight', async() => {
    // risk: clicking ▶ looks like nothing happened because an in-flight steer row is hidden or labelled Waiting
    const controller = runningController();
    let release!: () => void;
    controller.setInjectHandler(() => new Promise<void>(resolve => { release = resolve }));
    controller.send('look at the logs first');
    const id = controller.queue.value[0].id;
    expect(controller.queuedDelivery(id).kind).toBe('waiting');

    controller.injectQueuedMessage(id);
    await flush();

    expect(controller.visibleQueue.value.map(q => q.id)).toContain(id);
    expect(controller.queuedDelivery(id)).toMatchObject({ kind: 'sending', label: 'Sending…' });
    release();
    controller.dispose();
  });

  it('keeps an accepted steer visible as Delivered until the run ends when no live turn took it', async() => {
    // risk: a steer a CLI provider can only read after its current step silently vanishes, so the human thinks it was lost
    const controller = runningController();
    controller.setInjectHandler(async() => {});
    controller.send('also check staging');
    const queued = controller.queue.value[0];
    controller.injectQueuedMessage(queued.id);
    await flush();

    controller.acknowledgeHumanSend({
      sendId: queued.sendId, threadId: controller.thread.value.id,
      route: 'steer', path: 'injected', enqueuedAtMs: queued.enqueuedAtMs, status: 'accepted', deliveredLive: false,
    });

    expect(controller.visibleQueue.value.map(q => q.id)).toEqual([queued.id]);
    expect(controller.queuedDelivery(queued.id)).toMatchObject({ kind: 'delivered', label: 'Delivered — the agent reads it at its next step' });
    expect(controller.canInjectQueuedMessage(queued.id)).toBe(false);

    // Delivered steers are already in the backend run; remove/clear cannot unsend them.
    controller.send('still waiting');
    const waiting = controller.queue.value[1];
    controller.removeQueuedMessage(queued.id);
    expect(controller.queue.value.map(q => q.id)).toEqual([queued.id, waiting.id]);
    controller.clearQueue();
    expect(controller.queue.value.map(q => q.id)).toEqual([queued.id]);

    controller.transitionRun({ type: 'idle' });
    await flush();
    expect(controller.queue.value).toHaveLength(0);
    controller.dispose();
  });

  it('never restores a delivered steer as a message to send again', async() => {
    // risk: after a restart a steer the run already holds is re-sent and the agent sees it twice
    const controller = runningController();
    controller.setInjectHandler(async() => {});
    controller.send('only once');
    const queued = controller.queue.value[0];
    controller.injectQueuedMessage(queued.id);
    await flush();
    controller.acknowledgeHumanSend({
      sendId: queued.sendId, threadId: controller.thread.value.id,
      route: 'steer', path: 'injected', enqueuedAtMs: queued.enqueuedAtMs, status: 'accepted', deliveredLive: false,
    });
    const saved = controller.serialize();
    expect(saved.queue).toHaveLength(1);

    const restored = new ChatController();
    restored.hydrate(saved);
    expect(restored.queue.value).toHaveLength(0);
    controller.dispose();
    restored.dispose();
  });

  it('removes a steer the live turn already took', async() => {
    // risk: a steer the running CLI received immediately lingers as if it were still waiting
    const controller = runningController();
    controller.setInjectHandler(async() => {});
    controller.send('stop and summarize');
    const queued = controller.queue.value[0];
    controller.injectQueuedMessage(queued.id);
    await flush();
    controller.acknowledgeHumanSend({
      sendId: queued.sendId, threadId: controller.thread.value.id,
      route: 'steer', path: 'injected', enqueuedAtMs: queued.enqueuedAtMs, status: 'accepted', deliveredLive: true,
    });
    expect(controller.queue.value).toHaveLength(0);
    controller.dispose();
  });

  it('surfaces an inject failure with its reason and retries with the same send id', async() => {
    // risk: a failed send-now resets to Waiting with no error, or rotates sendId and orphans the optimistic user bubble
    const controller = runningController();
    const inject = vi.fn().mockRejectedValueOnce(new Error('Message could not be delivered.')).mockResolvedValueOnce(undefined);
    controller.setInjectHandler(inject);
    controller.send('retry me');
    const first = controller.queue.value[0];

    controller.injectQueuedMessage(first.id);
    await flush();

    expect(controller.visibleQueue.value.map(q => q.id)).toEqual([first.id]);
    expect(controller.queuedDelivery(first.id)).toMatchObject({ kind: 'failed', label: 'Couldn\'t send: Message could not be delivered.' });
    expect(controller.canInjectQueuedMessage(first.id)).toBe(true);

    controller.injectQueuedMessage(first.id);
    await flush();
    expect(inject).toHaveBeenCalledTimes(2);
    const retried = inject.mock.calls[1][2];
    expect(retried.sendId).toBe(first.sendId);
    expect(controller.queuedDelivery(first.id).kind).toBe('sending');
    controller.dispose();
  });

  it('surfaces a steer the backend rejected and retries it with a fresh send id', async() => {
    // risk: a rejected send-now drops back to an unexplained Paused row, or retries with the rejected sendId
    const controller = runningController();
    const inject = vi.fn().mockResolvedValue(undefined);
    const cancelSends = vi.fn(async() => true);
    controller.setInjectHandler(inject);
    // A rejected receipt is terminal for its sendId, so retry must retire it before dispatch.
    controller.setRunHandlers({ onCancelSends: cancelSends });
    controller.send('rejected one');
    const queued = controller.queue.value[0];
    await controller.injectQueuedMessage(queued.id);
    await flush();
    controller.acknowledgeHumanSend({
      sendId: queued.sendId, threadId: controller.thread.value.id,
      route: 'steer', path: 'injected', enqueuedAtMs: queued.enqueuedAtMs, status: 'rejected',
    });
    expect(controller.queuedDelivery(queued.id).kind).toBe('failed');
    controller.transitionRun({ type: 'idle' });
    await flush();
    // A failed send-now is never re-sent behind the human's back.
    expect(controller.queue.value[0]).toMatchObject({ deliveryStatus: 'pending' });

    controller.transitionRun({ type: 'send', messageId: newMessageId() });
    controller.injectQueuedMessage(queued.id);
    await flush();
    expect(inject).toHaveBeenCalledTimes(2);
    expect(inject.mock.calls[1][2].sendId).not.toBe(queued.sendId);
    expect(cancelSends).toHaveBeenCalledWith([queued.sendId]);
    controller.dispose();
  });

  it('explains why Send now is unavailable mid-run', () => {
    // risk: a disabled ▶ with no reason reads as a broken button
    const controller = runningController();
    controller.setInjectHandler(async() => {});
    controller.queueMessage('see file', [{ id: newAttachmentId(), name: 'a.txt', size: 1, kind: 'file' } as any]);
    controller.queueMessage('ask analyst', [], { agentId: 'analyst' });
    controller.queueMessage('plain');
    const [withFile, withAgent, plain] = controller.queue.value;

    expect(controller.injectBlockedReason(withFile.id)).toMatch(/attachments/i);
    expect(controller.injectBlockedReason(withAgent.id)).toMatch(/agent/i);
    expect(controller.injectBlockedReason(plain.id)).toBeNull();
    expect(controller.canInjectQueuedMessage(withFile.id)).toBe(false);
    controller.dispose();
  });

  it('clears a delivered row immediately when a follow-up deliveredLive: true receipt arrives mid-run', async() => {
    // risk: a deferred steer stays stuck in the Pending strip until the whole multi-cycle run goes idle
    const controller = runningController();
    controller.setInjectHandler(async() => {});
    controller.send('first steer');
    controller.send('second steer');
    const [q1, q2] = controller.queue.value;

    controller.injectQueuedMessage(q1.id);
    await flush();
    controller.acknowledgeHumanSend({
      sendId: q1.sendId, threadId: controller.thread.value.id,
      route: 'steer', path: 'injected', enqueuedAtMs: q1.enqueuedAtMs, status: 'accepted', deliveredLive: false,
    });
    expect(controller.queuedDelivery(q1.id).kind).toBe('delivered');
    expect(controller.visibleQueue.value.map(q => q.id)).toEqual([q1.id, q2.id]);

    // Click Send now on Q2 while Q1 is still delivered
    controller.injectQueuedMessage(q2.id);
    await flush();
    expect(controller.queuedDelivery(q2.id).kind).toBe('sending');

    // Follow-up deliveredLive: true for Q1 arrives while runState is STILL running
    controller.acknowledgeHumanSend({
      sendId: q1.sendId, threadId: controller.thread.value.id,
      route: 'steer', path: 'injected', enqueuedAtMs: q1.enqueuedAtMs, status: 'accepted', deliveredLive: true,
    });
    expect(controller.isRunning.value).toBe(true);
    expect(controller.queue.value.map(q => q.id)).toEqual([q2.id]);
    expect(controller.visibleQueue.value.map(q => q.id)).toEqual([q2.id]);
    controller.dispose();
  });

  it('resets a stuck delivering steer back to failed/pending when the run ends, preserving sendId and clearing on late accepted receipt', async() => {
    // risk: if a steer receipt is lost before run end, auto-draining would duplicate or race a late receipt while staying delivering leaves ▶ disabled
    const controller = runningController();
    const send = vi.fn(async() => {});
    controller.setInjectHandler(async() => {});
    controller.setSendHandler(send);
    controller.send('lost receipt steer');
    const queued = controller.queue.value[0];
    const originalSendId = queued.sendId;

    controller.injectQueuedMessage(queued.id);
    await flush();
    // Inject promise resolved, so dispatchingQueuedIds is empty, while deliveryStatus is still 'delivering'
    expect(controller.queue.value[0].deliveryStatus).toBe('delivering');

    // Run ends without a receipt arriving: resets to pending + failed kind preserving sendId, does NOT auto-drain
    controller.transitionRun({ type: 'idle' });
    expect(controller.queue.value[0]).toMatchObject({ sendId: originalSendId, deliveryStatus: 'pending' });
    expect(controller.queuedDelivery(queued.id).kind).toBe('failed');
    expect(controller.canInjectQueuedMessage(queued.id)).toBe(true);

    await flush();
    expect(send).not.toHaveBeenCalled();

    // Late accepted receipt clears the row cleanly
    controller.acknowledgeHumanSend({
      sendId: originalSendId, threadId: controller.thread.value.id,
      route: 'steer', path: 'injected', enqueuedAtMs: queued.enqueuedAtMs, status: 'accepted',
    });
    expect(controller.queue.value).toHaveLength(0);
    controller.dispose();
  });

  it('does not strand a row in delivering when Stop and immediate retry race an in-flight inject', async() => {
    // risk: Stop clears deliveryStatus to pending before the old inject settles; an immediate retry must not mark it delivering and skip dispatch
    const controller = runningController();
    let releaseInject!: () => void;
    const inject = vi.fn(() => new Promise<void>(resolve => { releaseInject = resolve }));
    controller.setInjectHandler(inject);
    controller.send('race stop and retry');
    const queued = controller.queue.value[0];

    controller.injectQueuedMessage(queued.id);
    await flush();
    expect(controller.queuedDelivery(queued.id).kind).toBe('sending');

    controller.stop();
    expect(controller.queuedDelivery(queued.id).kind).toBe('paused');

    // Retry while the previous inject promise is still unresolved in dispatchingQueuedIds
    controller.injectQueuedMessage(queued.id);
    expect(controller.queue.value[0].deliveryStatus).toBe('pending');
    expect(controller.queuedDelivery(queued.id).kind).toBe('paused');

    releaseInject();
    await flush();
    expect(inject).toHaveBeenCalledTimes(1);
    controller.dispose();
  });

  it('allows explicit Send now while idle during a pending tool_question gate and serializes clicks', async() => {
    // risk: drainQueueIfIdle pauses for a pending question card, but explicit ▶ must still send without racing
    const controller = new ChatController();
    const order: string[] = [];
    let releaseFirst!: () => void;
    controller.setSendHandler(async(text, _attachments, opts) => {
      order.push(`start:${ text }:${ Boolean(opts?.explicitSendNow) }`);
      if (text === 'first') await new Promise<void>(resolve => { releaseFirst = resolve });
      order.push(`end:${ text }`);
    });
    controller.appendMessage({
      id: newMessageId(), kind: 'tool_question', questionId: 'q-1',
      questions: [{ question: 'Proceed?', options: [{ label: 'Yes' }] }], status: 'pending', createdAt: Date.now(),
    });
    controller.queueMessage('first');
    controller.queueMessage('second');
    const [first, second] = controller.queue.value;

    // Auto-drain rightly pauses for the pending question gate
    controller.drainQueueIfIdle();
    expect(order).toEqual([]);

    // Explicit ▶ bypasses auto-drain pause and serializes rapid clicks across items
    controller.injectQueuedMessage(first.id);
    controller.injectQueuedMessage(first.id); // duplicate click ignored
    controller.injectQueuedMessage(second.id); // serialized behind first
    await flush();
    expect(order).toEqual(['start:first:true']);

    releaseFirst();
    await flush();
    expect(order).toEqual(['start:first:true', 'end:first', 'start:second:true', 'end:second']);
    controller.dispose();
  });

  it('resets a queued attachment row back to pending if the run starts before its serialized idle dispatch runs', async() => {
    // risk: an early guard return in dispatchQueuedMessage must not strand a non-steerable row in deliveryStatus=delivering
    const controller = new ChatController();
    let releaseFirst!: () => void;
    controller.setSendHandler(async(text) => {
      if (text === 'first') {
        controller.transitionRun({ type: 'send', messageId: newMessageId() });
        await new Promise<void>(resolve => { releaseFirst = resolve });
      }
    });
    controller.queueMessage('first');
    controller.queueMessage('second with file', [{ id: newAttachmentId(), name: 'a.txt', size: 1, kind: 'file' } as any]);
    const [first, second] = controller.queue.value;

    // Click ▶ on first (starts running) then second while idle? Actually click second first while idle, or simulate queued behind first
    controller.injectQueuedMessage(first.id);
    // Simulate second having been marked delivering before runState flipped to running
    controller.queue.value = controller.queue.value.map(m => m.id === second.id ? { ...m, deliveryStatus: 'delivering' as const } : m);
    await (controller as any).dispatchQueuedMessage(second.id, true);
    expect(controller.queue.value.find(m => m.id === second.id)?.deliveryStatus).toBe('pending');

    releaseFirst();
    await flush();
    controller.dispose();
  });
});
