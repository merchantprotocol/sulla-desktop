// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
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
    controller.setInjectHandler(inject);
    controller.send('rejected one');
    const queued = controller.queue.value[0];
    controller.injectQueuedMessage(queued.id);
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
});
