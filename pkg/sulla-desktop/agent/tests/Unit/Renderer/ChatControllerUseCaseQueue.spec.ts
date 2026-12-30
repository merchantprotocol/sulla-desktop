// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Praxeic Inc.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { describe, expect, it, vi } from 'vitest';

import { ChatController } from '@pkg/pages/chat/controller/ChatController';
import { newAttachmentId, newMessageId } from '@pkg/pages/chat/types/chat';
import type { UseCaseIntentMetadata } from '@pkg/shared/useCaseSuggestions';

describe('ChatController human queue routing', () => {
  it('restores a live run into renderer state when a chat tab is adopted', () => {
    // risk: an adopted live chat must stay marked running so the user cannot accidentally submit a duplicate turn
    const controller = new ChatController();
    controller.restoreActiveRun();
    expect(controller.isRunning.value).toBe(true);
    expect(controller.runState.value.phase).toBe('thinking');
    controller.dispose();
  });

  it('restores into streaming only when the latest message is actually streaming', () => {
    const controller = new ChatController();
    controller.thread.value = { ...controller.thread.value, messages: [
      { id: newMessageId(), kind: 'streaming', text: 'already arriving', createdAt: Date.now() } as any,
    ] };

    controller.restoreActiveRun();

    expect(controller.runState.value.phase).toBe('streaming');
    controller.dispose();
  });

  it('keeps a queued Ask-agent intent intact until the active run is idle', () => {
    // risk: agent routing metadata must not be lost when a queued turn is sent during another run
    const controller = new ChatController();
    const send = vi.fn();
    const inject = vi.fn();
    controller.setSendHandler(send);
    controller.setInjectHandler(inject);
    controller.transitionRun({ type: 'send', messageId: newMessageId() });
    const intent: UseCaseIntentMetadata = { type: 'agent', slug: 'analyst', title: 'Analyst' };
    controller.send('Ask the analyst', [], { useCaseIntent: intent, agentId: 'analyst' });

    controller.injectQueuedMessage(controller.queue.value[0].id);
    expect(inject).not.toHaveBeenCalled();
    expect(controller.queue.value).toHaveLength(1);
    expect(controller.queue.value[0]).toMatchObject({ useCaseIntent: intent, agentId: 'analyst' });
    expect(controller.visibleQueue.value).toHaveLength(1);
    expect(send).not.toHaveBeenCalled();

    controller.transitionRun({ type: 'idle' });
    controller.drainQueueIfIdle();
    expect(send).toHaveBeenCalledWith('Ask the analyst', [], expect.objectContaining({
      useCaseIntent: intent, agentId: 'analyst', route: 'idle', path: 'sent_fresh',
    }));
    const queued = controller.queue.value[0];
    expect(queued.deliveryStatus).toBe('delivering');
    controller.acknowledgeHumanSend({
      sendId: queued.sendId, threadId: controller.thread.value.id,
      route: 'idle', path: 'sent_fresh', enqueuedAtMs: queued.enqueuedAtMs, status: 'accepted',
    });
    expect(controller.queue.value).toHaveLength(0);
    controller.dispose();
  });

  it('queues plain text visibly during a run without invoking the human steer handler', () => {
    // risk: human input must not alter the active turn or disappear from the visible next-turn queue
    const controller = new ChatController();
    const send = vi.fn();
    const inject = vi.fn();
    controller.setSendHandler(send);
    controller.setInjectHandler(inject);
    controller.transitionRun({ type: 'send', messageId: newMessageId() });

    controller.send('steer this run');

    expect(inject).not.toHaveBeenCalled();
    expect(send).not.toHaveBeenCalled();
    expect(controller.visibleQueue.value).toMatchObject([
      { text: 'steer this run', route: 'new_turn', deliveryStatus: 'pending' },
    ]);
    controller.dispose();
  });

  it('shows a new-turn queue row when the adapter detects a backend run after the screen reported idle', () => {
    // risk: Ask-agent/use-case sends must remain visible if renderer/backend run state temporarily diverges
    const controller = new ChatController();
    controller.setSendHandler((_text, _attachments, options) => controller.markHumanSendQueued(options!.sendId!));

    controller.send('ask analyst', [], { agentId: 'analyst', useCaseIntent: { type: 'agent', slug: 'analyst', title: 'Ask analyst' } });

    expect(controller.visibleQueue.value).toMatchObject([
      { text: 'ask analyst', route: 'new_turn', deliveryStatus: 'pending', agentId: 'analyst' },
    ]);
    controller.dispose();
  });

  it('keeps images in the visible fresh-turn queue instead of a text-only live steer', () => {
    // risk: a CLI text-only steer must not acknowledge and lose an image attachment
    const controller = new ChatController();
    const inject = vi.fn();
    controller.setInjectHandler(inject);
    controller.transitionRun({ type: 'send', messageId: newMessageId() });
    const image = { id: 'image-1', name: 'diagram.png', kind: 'image', size: '8 B' } as any;

    controller.send('inspect this', [image]);

    expect(inject).not.toHaveBeenCalled();
    expect(controller.visibleQueue.value).toMatchObject([
      { text: 'inspect this', route: 'new_turn', deliveryStatus: 'pending', attachments: [image] },
    ]);
    controller.dispose();
  });

  it('blocks live injection for attachment-only rows until Stop, then permits an explicit fresh turn', async() => {
    // risk: Send now must not discard binary attachment data, but Stop must leave the row explicitly sendable
    const controller = new ChatController();
    const send = vi.fn();
    const cancelSends = vi.fn(() => true);
    const inject = vi.fn();
    const image = { id: newAttachmentId(), name: 'diagram.png', kind: 'image' as const, size: '8 B' };
    controller.setSendHandler(send);
    controller.setInjectHandler(inject);
    // A stopped sendId must be retired before an explicit retry can use a fresh one.
    controller.setRunHandlers({ onCancelSends: cancelSends });
    controller.transitionRun({ type: 'send', messageId: newMessageId() });
    controller.send('', [image]);
    const queued = controller.queue.value[0];

    expect(controller.canInjectQueuedMessage(queued.id)).toBe(false);
    await controller.injectQueuedMessage(queued.id);
    expect(inject).not.toHaveBeenCalled();
    expect(send).not.toHaveBeenCalled();
    expect(controller.queue.value).toMatchObject([{ attachments: [image], deliveryStatus: 'pending' }]);

    controller.stop();
    expect(controller.isRunning.value).toBe(false);
    expect(controller.canInjectQueuedMessage(queued.id)).toBe(true);
    // Retiring the cancelled durable id is async; the explicit retry waits for that receipt before sending.
    await controller.injectQueuedMessage(queued.id);
    expect(inject).not.toHaveBeenCalled();
    expect(send).toHaveBeenCalledWith('(attached)', [image], expect.objectContaining({ route: 'idle', path: 'sent_fresh' }));
    expect(cancelSends).toHaveBeenCalledWith([queued.sendId]);
    controller.dispose();
  });

  it('keeps five rapid sends visible in FIFO order without steering the active graph', () => {
    // risk: concurrent human sends must remain visible and ordered until a later turn accepts them
    const controller = new ChatController();
    const inject = vi.fn();
    controller.setInjectHandler(inject);
    controller.transitionRun({ type: 'send', messageId: newMessageId() });

    for (let index = 1; index <= 5; index++) controller.send(`typed ${ index }`);

    expect(inject).not.toHaveBeenCalled();
    expect(controller.visibleQueue.value.map(message => message.text)).toEqual(['typed 1', 'typed 2', 'typed 3', 'typed 4', 'typed 5']);
    controller.dispose();
  });

  it('drains one row per turn in FIFO order and never sends a row removed before drain', async() => {
    // risk: queued turns must not be reordered, duplicated, or resurrected after removal
    const controller = new ChatController();
    const received: string[] = [];
    controller.setSendHandler((text, _attachments, options) => {
      received.push(text);
      controller.acknowledgeHumanSend({
        sendId: options!.sendId!, threadId: controller.thread.value.id,
        route: 'idle', path: 'sent_fresh', enqueuedAtMs: options!.enqueuedAtMs!, status: 'accepted',
      });
      controller.transitionRun({ type: 'send', messageId: newMessageId() });
    });
    controller.transitionRun({ type: 'send', messageId: newMessageId() });
    controller.send('first');
    controller.send('remove me');
    controller.send('third');
    controller.removeQueuedMessage(controller.queue.value[1].id);

    controller.transitionRun({ type: 'idle' });
    await Promise.resolve();
    await Promise.resolve();
    expect(received).toEqual(['first']);
    expect(controller.visibleQueue.value.map(message => message.text)).toEqual(['third']);

    controller.transitionRun({ type: 'idle' });
    await Promise.resolve();
    await Promise.resolve();
    expect(received).toEqual(['first', 'third']);
    expect(controller.queue.value).toHaveLength(0);
    controller.dispose();
  });

  it('keeps rows paused after Stop and only sends one after an explicit retry', async() => {
    // risk: Stop must not turn a visible waiting send into an automatic new turn
    const controller = new ChatController();
    const cancelSends = vi.fn(() => true);
    const send = vi.fn((text: string, _attachments: any[], options: any) => {
      controller.acknowledgeHumanSend({
        sendId: options.sendId, threadId: controller.thread.value.id,
        route: 'idle', path: 'sent_fresh', enqueuedAtMs: options.enqueuedAtMs, status: 'accepted',
      });
    });
    controller.setSendHandler(send);
    // A stopped sendId must be retired before an explicit retry can use a fresh one.
    controller.setRunHandlers({ onCancelSends: cancelSends });
    controller.transitionRun({ type: 'send', messageId: newMessageId() });
    controller.send('keep until I retry');
    const queued = controller.queue.value[0];

    controller.stop();
    await Promise.resolve();
    expect(send).not.toHaveBeenCalled();
    expect(controller.visibleQueue.value).toMatchObject([
      { id: queued.id, text: 'keep until I retry', cancelledByStop: true, deliveryStatus: 'pending' },
    ]);

    controller.injectQueuedMessage(queued.id);
    await Promise.resolve();
    await Promise.resolve();
    expect(send).toHaveBeenCalledTimes(1);
    expect(cancelSends).toHaveBeenCalledWith([queued.sendId]);
    expect(controller.queue.value).toHaveLength(0);
    controller.dispose();
  });

  it('does not add a second row when the composer submits its now-cleared draft twice', () => {
    // risk: double-clicking Send must not enqueue the same draft twice
    const controller = new ChatController();
    controller.transitionRun({ type: 'send', messageId: newMessageId() });

    controller.send('one row');
    controller.send(''); // Composer clears draft synchronously after the first submission.

    expect(controller.visibleQueue.value).toMatchObject([{ text: 'one row', route: 'new_turn' }]);
    expect(controller.queue.value).toHaveLength(1);
    controller.dispose();
  });

  it('coalesces queued voice fragments before dispatching one voice turn', async() => {
    // risk: voice backstop fragments must not produce separate or parallel agent turns
    const controller = new ChatController();
    const send = vi.fn();
    controller.setSendHandler(send);
    controller.transitionRun({ type: 'send', messageId: newMessageId() });
    controller.send('good', [], { inputSource: 'voice', voiceTurnId: 'voice-turn' });
    controller.send('morning', [], { inputSource: 'voice', voiceTurnId: 'voice-turn' });
    const fragmentSendId = controller.queue.value[1].sendId;

    controller.transitionRun({ type: 'idle' });
    controller.drainQueueIfIdle();

    expect(send).toHaveBeenCalledTimes(1);
    expect(send.mock.calls[0][0]).toBe('good morning');
    expect(send.mock.calls[0][2]).toMatchObject({ inputSource: 'voice', voiceTurnId: 'voice-turn' });
    expect(send.mock.calls[0][2].coalescedSendIds).toEqual([fragmentSendId]);
    expect(controller.queue.value).toHaveLength(1);
    controller.dispose();
  });

  it('restores an unacknowledged send and drains it as a fresh turn after reload', () => {
    // risk: refresh/close during delivery must not strand or steer a human send from the restored queue
    const controller = new ChatController();
    controller.queueMessage('resume after refresh');
    const sendId = controller.queue.value[0].sendId;
    controller.queue.value[0].deliveryStatus = 'delivering';
    const snapshot = controller.serialize();

    const restored = new ChatController({ hydrateFrom: snapshot });
    expect(restored.queue.value[0]).toMatchObject({ sendId, deliveryStatus: 'pending', text: 'resume after refresh' });
    expect(restored.visibleQueue.value).toHaveLength(1);
    const send = vi.fn();
    restored.setSendHandler(send);
    restored.drainQueueIfIdle();
    expect(send).toHaveBeenCalledWith('resume after refresh', [], expect.objectContaining({
      sendId, route: 'idle', path: 'sent_fresh',
    }));
    controller.dispose();
    restored.dispose();
  });
});
