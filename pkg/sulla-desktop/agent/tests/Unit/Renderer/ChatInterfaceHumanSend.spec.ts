// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { describe, expect, it, vi } from 'vitest';
import { ref } from 'vue';

const ipcRenderer = vi.hoisted(() => ({ on: vi.fn(), once: vi.fn(), removeListener: vi.fn(), removeAllListeners: vi.fn(), send: vi.fn(), sendSync: vi.fn(), invoke: vi.fn(async() => undefined) }));
vi.mock('electron', () => ({ app: { getPath: () => '/tmp', getVersion: () => '0.0.0-test', isPackaged: false }, ipcRenderer, safeStorage: {} }));

import { ChatInterface } from '@pkg/pages/agent/ChatInterface';
import { createMessageQueue } from '@pkg/pages/agent/ChatMessageQueue';
import type { HumanSendReceipt } from '@pkg/shared/HumanSend';

const threadId = 'legacy-human-send-thread';

function createLegacyHarness() {
  const graphRunning = ref(true);
  const persona = {
    graphRunning,
    getThreadId: () => threadId,
    cancelHumanSends: vi.fn(async() => true),
    emitStopSignal: vi.fn(async() => true),
  };
  const chat = Object.create(ChatInterface.prototype) as any;
  chat.persona = persona;
  chat.channelId = 'sulla-desktop';
  chat.tabId = undefined;
  chat.messageQueue = createMessageQueue();
  chat.query = ref('legacy message');
  chat.queueDrainSuspended = false;
  chat.recordHumanSendEnqueued = vi.fn();
  chat.injectMessage = vi.fn(async() => undefined);
  chat.sendMessageInternal = vi.fn(async() => undefined);
  return { chat, persona, graphRunning };
}

function receipt(sendId: string, status: HumanSendReceipt['status']): HumanSendReceipt {
  return { sendId, threadId, route: 'steer', enqueuedAtMs: 100, status };
}

describe('legacy ChatInterface human send receipts', () => {
  it('steers immediately and keeps the legacy queue row until backend acceptance', async() => {
    // risk: BrowserTabChat/Secretary sends must not wait for idle or disappear before backend acceptance
    const { chat } = createLegacyHarness();
    await chat.send();

    expect(chat.injectMessage).toHaveBeenCalledTimes(1);
    expect(chat.sendMessageInternal).not.toHaveBeenCalled();
    expect(chat.messageQueue.pendingMessages.value).toHaveLength(1);
    const queued = chat.messageQueue.pendingMessages.value[0];
    expect(queued.metadata).toMatchObject({ route: 'steer', deliveryStatus: 'delivering' });
    expect(queued.metadata.sendId).toBeTruthy();

    chat.handleHumanSendReceipt(receipt(queued.metadata.sendId, 'accepted'));
    expect(chat.messageQueue.pendingMessages.value).toHaveLength(0);
  });

  it('retains a cancelled in-flight send after Stop and requires explicit retry with a fresh id', async() => {
    // risk: Stop cannot auto-send an unaccepted legacy message after the graph becomes idle
    const { chat, persona } = createLegacyHarness();
    await chat.send();
    const initial = chat.messageQueue.pendingMessages.value[0];
    const initialSendId = initial.metadata.sendId;

    chat.stop();
    await Promise.resolve();
    expect(persona.cancelHumanSends).toHaveBeenCalledWith([initialSendId]);
    expect(chat.messageQueue.pendingMessages.value).toMatchObject([{ metadata: { deliveryStatus: 'pending', cancelledByStop: true } }]);
    chat.handleHumanSendReceipt(receipt(initialSendId, 'cancelled'));
    expect(chat.messageQueue.pendingMessages.value).toMatchObject([{ content: 'legacy message', metadata: { deliveryStatus: 'pending', cancelledByStop: true } }]);

    await chat.processNextQueuedMessage();
    expect(chat.sendMessageInternal).not.toHaveBeenCalled();

    await chat.injectQueuedMessage(initial.id);
    expect(chat.sendMessageInternal).toHaveBeenCalledTimes(1);
    const retry = chat.messageQueue.pendingMessages.value[0];
    expect(retry.metadata.sendId).not.toBe(initialSendId);
    expect(retry.metadata).toMatchObject({ route: 'idle', deliveryStatus: 'delivering', cancelledByStop: false });
    chat.handleHumanSendReceipt(receipt(retry.metadata.sendId, 'accepted'));
    expect(chat.messageQueue.pendingMessages.value).toHaveLength(0);
  });

  it('routes a legacy agent-selection send as a metadata-preserving new turn', async() => {
    // risk: selected-agent routing must interrupt/replace the run instead of losing metadata in steer
    const { chat } = createLegacyHarness();
    await chat.send({ agentId: 'analyst', useCaseIntent: { type: 'agent', slug: 'analyst' } });

    expect(chat.injectMessage).not.toHaveBeenCalled();
    expect(chat.sendMessageInternal).toHaveBeenCalledTimes(1);
    expect(chat.messageQueue.pendingMessages.value[0].metadata).toMatchObject({ agentId: 'analyst', route: 'new_turn', deliveryStatus: 'delivering' });
  });
});
