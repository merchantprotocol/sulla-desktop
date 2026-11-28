// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { describe, expect, it, vi } from 'vitest';

import { ChatController } from '@pkg/pages/chat/controller/ChatController';
import { MessageWindow } from '@pkg/pages/chat/messages/MessageWindow';
import { asMessageId, newMessageId } from '@pkg/pages/chat/types/chat';
import type { UseCaseIntentMetadata } from '@pkg/shared/useCaseSuggestions';
import type { HumanSendReceipt } from '@pkg/shared/HumanSend';

describe('ChatController use-case queue routing', () => {
  const flushDispatch = () => new Promise<void>(resolve => setTimeout(resolve, 0));

  it('restores a live run into renderer state when a chat tab is adopted', () => {
    // risk: an adopted live chat must stay marked running so the user cannot accidentally submit a duplicate turn
    const controller = new ChatController();
    controller.restoreActiveRun();
    expect(controller.isRunning.value).toBe(true);
    controller.dispose();
  });

  it('dispatches an Ask-agent route as a new turn and holds its row until acceptance', async() => {
    // risk: agent routing metadata must be preserved rather than stripped by the steer-only channel
    const controller = new ChatController();
    const send = vi.fn();
    const inject = vi.fn();
    controller.setSendHandler(send);
    controller.setInjectHandler(inject);
    controller.transitionRun({ type: 'send', messageId: newMessageId() });
    const intent: UseCaseIntentMetadata = { type: 'agent', slug: 'analyst', title: 'Analyst' };
    controller.send('Ask the analyst', [], { useCaseIntent: intent, agentId: 'analyst' });

    await Promise.resolve();
    await Promise.resolve();
    expect(inject).not.toHaveBeenCalled();
    expect(controller.queue.value).toHaveLength(1);
    expect(controller.queue.value[0]).toMatchObject({ useCaseIntent: intent, agentId: 'analyst', deliveryStatus: 'delivering', route: 'new_turn' });
    expect(send).toHaveBeenCalledTimes(1);
    expect(send.mock.calls[0][0]).toBe('Ask the analyst');
    expect(send.mock.calls[0][2]).toMatchObject({ useCaseIntent: intent, agentId: 'analyst', route: 'new_turn' });

    const sendId = controller.queue.value[0].sendId;
    controller.acknowledgeHumanSend({ sendId, threadId: controller.thread.value.id, route: 'new_turn', enqueuedAtMs: controller.queue.value[0].enqueuedAtMs, status: 'accepted' } satisfies HumanSendReceipt);
    expect(controller.queue.value).toHaveLength(0);
    controller.dispose();
  });

  it('delivers two fast in-run sends in FIFO with distinct ids and idempotent receipts', async() => {
    // risk: repeated Enter presses are lost, reordered, or acknowledged as the same send
    const controller = new ChatController();
    const inject = vi.fn();
    controller.setInjectHandler(inject);
    controller.transitionRun({ type: 'send', messageId: newMessageId() });

    controller.send('first');
    controller.send('second');
    await flushDispatch();

    expect(inject.mock.calls.map(call => call[0])).toEqual(['first', 'second']);
    const [first, second] = controller.queue.value;
    expect(first.sendId).not.toBe(second.sendId);
    expect(controller.queue.value.every(message => message.deliveryStatus === 'delivering')).toBe(true);

    const receipt = (sendId: string, enqueuedAtMs: number): HumanSendReceipt => ({
      sendId, threadId: controller.thread.value.id, route: 'steer', enqueuedAtMs, status: 'accepted',
    });
    controller.acknowledgeHumanSend(receipt(first.sendId, first.enqueuedAtMs));
    controller.acknowledgeHumanSend(receipt(first.sendId, first.enqueuedAtMs));
    expect(controller.queue.value.map(message => message.sendId)).toEqual([second.sendId]);
    controller.acknowledgeHumanSend(receipt(second.sendId, second.enqueuedAtMs));
    expect(controller.queue.value).toHaveLength(0);
    controller.dispose();
  });

  it('cancels an unaccepted send on Stop and does not drain it when the run becomes idle', async() => {
    // risk: Stop must not silently send a request that was still awaiting backend acceptance
    const controller = new ChatController();
    const inject = vi.fn();
    const send = vi.fn();
    const cancel = vi.fn();
    controller.setInjectHandler(inject);
    controller.setSendHandler(send);
    controller.setRunHandlers({ onStop: vi.fn(), onCancelSends: cancel });
    controller.transitionRun({ type: 'send', messageId: newMessageId() });
    controller.send('keep editable');
    const queued = controller.queue.value[0];
    controller.stop();
    await Promise.resolve();
    await Promise.resolve();

    expect(inject).not.toHaveBeenCalled();
    expect(cancel).not.toHaveBeenCalled(); // dispatch had not entered the transport yet
    expect(controller.queue.value).toMatchObject([{ text: 'keep editable', deliveryStatus: 'pending', cancelledByStop: true }]);
    controller.transitionRun({ type: 'idle' });
    controller.drainQueueIfIdle();
    await Promise.resolve();
    expect(inject).not.toHaveBeenCalled();

    controller.injectQueuedMessage(queued.id); // explicit retry gets a fresh id
    await flushDispatch();
    expect(inject).not.toHaveBeenCalled();
    expect(send).toHaveBeenCalledTimes(1);
    expect(send.mock.calls[0][2].sendId).not.toBe(queued.sendId);
    controller.dispose();
  });

  it('cancels a send already in the transport and leaves it editable after Stop', async() => {
    // risk: Stop during async attachment/transport work must cancel by id and prevent an idle auto-drain
    const controller = new ChatController();
    let finishDispatch!: () => void;
    const dispatch = new Promise<void>(resolve => { finishDispatch = resolve; });
    const inject = vi.fn(() => dispatch);
    const cancel = vi.fn();
    controller.setInjectHandler(inject);
    controller.setRunHandlers({ onStop: sendIds => cancel(sendIds), onCancelSends: cancel });
    controller.transitionRun({ type: 'send', messageId: newMessageId() });
    controller.send('in flight');
    await flushDispatch();
    const queued = controller.queue.value[0];
    expect(inject).toHaveBeenCalledTimes(1);
    expect(queued.deliveryStatus).toBe('delivering');

    controller.stop();
    expect(cancel).toHaveBeenCalledWith([queued.sendId]);
    expect(controller.queue.value).toMatchObject([{ deliveryStatus: 'pending', cancelledByStop: true }]);
    finishDispatch();
    await Promise.resolve();
    await Promise.resolve();
    controller.transitionRun({ type: 'idle' });
    controller.drainQueueIfIdle();
    await Promise.resolve();
    expect(inject).toHaveBeenCalledTimes(1);
    expect(controller.queue.value[0].text).toBe('in flight');
    controller.dispose();
  });

  it('cancels only unaccepted sends on Stop; accepted steers stay delivered without auto-resume', async() => {
    // risk: a Stop after acceptance can accidentally discard the accepted turn or auto-start it again
    const controller = new ChatController();
    const inject = vi.fn((text: string, _attachments: unknown[], options: { sendId?: string }) => {
      controller.appendMessage({ id: `user_${ options.sendId }` as any, kind: 'user', text, createdAt: Date.now() } as any);
    });
    const continueRun = vi.fn();
    controller.setInjectHandler(inject as any);
    controller.setRunHandlers({ onContinue: continueRun });
    controller.transitionRun({ type: 'send', messageId: newMessageId() });
    controller.send('accepted steer');
    await Promise.resolve();
    await Promise.resolve();
    const sendId = controller.queue.value[0].sendId;
    controller.acknowledgeHumanSend({ sendId, threadId: controller.thread.value.id, route: 'steer', enqueuedAtMs: controller.queue.value[0].enqueuedAtMs, status: 'accepted' });

    controller.stop();
    controller.transitionRun({ type: 'idle' });
    controller.drainQueueIfIdle();
    await Promise.resolve();
    expect(inject).toHaveBeenCalledTimes(1);
    expect(controller.queue.value).toHaveLength(0);
    expect(controller.thread.value.messages).toContainEqual(expect.objectContaining({ kind: 'user', text: 'accepted steer' }));
    expect(continueRun).not.toHaveBeenCalled();
    controller.dispose();
  });

  it('does not run MessageWindow over 700 prior messages when appending a send result', () => {
    // risk: sending to a long thread must not clone/scan its entire transcript on each send
    const controller = new ChatController();
    const firstId = newMessageId();
    for (let index = 0; index < 710; index++) {
      const id = index === 0 ? firstId : newMessageId();
      controller.appendMessage({ id, kind: 'tool', name: 'tool', input: {}, output: 'done', status: 'success', createdAt: index } as any);
    }
    const trim = vi.spyOn(MessageWindow.prototype, 'trim');
    const reindex = vi.spyOn(controller as any, 'rebuildMessageIndex');
    controller.appendMessage({ id: newMessageId(), kind: 'tool', name: 'tool', input: {}, output: 'done', status: 'success', createdAt: 711 } as any);
    expect(controller.messageIndexOf(asMessageId('missing-message'))).toBeUndefined();
    expect(controller.messageIndexOf(firstId)).toBe(0);
    expect(trim).not.toHaveBeenCalled();
    expect(reindex).not.toHaveBeenCalled();
    expect(controller.thread.value.messages).toHaveLength(711);
    trim.mockRestore();
    reindex.mockRestore();
    controller.dispose();
  });
});
