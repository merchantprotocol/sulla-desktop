// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { afterEach, describe, expect, it, vi } from 'vitest';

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
  service.activeAborts = new Map([[`${ channelId }|${ threadId }`, {}]]);
  service.humanSendReceipts = new Map();
  service.cancelledHumanSends = new Set();
  service.humanSendWaitRecorder = { accepted: vi.fn() };
  service.applySupportSessionCapability = vi.fn(async() => undefined);
  service.dispatchToAgent = vi.fn(async() => 'accepted');
  const graphLookup = vi.spyOn(GraphRegistry, 'get').mockImplementation((id: string) => id === threadId ? { state } as any : null);
  const handle = (type: string, data: Record<string, unknown>) => service.handleChannelMessage(channelId, channelId, { type, data } as any);
  return { service, state, sent, handle, graphLookup };
}

afterEach(() => vi.restoreAllMocks());

describe('human message acceptance during an active run', () => {
  it('accepts a steer alongside a simultaneous helper completion and dedupes a retried send id', async() => {
    // risk: a live steer must not create a second graph or overwrite a helper completion racing into the same state
    const { service, state, sent, handle } = await createIntakeHarness();
    const helperCompletion = { id: 'helper-result', role: 'assistant', content: 'helper result' };
    const humanSend = { sendId: 'hs-one', route: 'steer', enqueuedAtMs: 100 };
    const message = { content: 'continue with this', threadId, metadata: {}, humanSend };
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

  it('acknowledges a route-changing user message as a new turn before that run finishes', async() => {
    // risk: Ask-agent/use-case routing must retain metadata and interrupt the live run instead of waiting idle
    const { service, sent, handle } = await createIntakeHarness();
    let finishRun!: (value: string) => void;
    const run = new Promise<string>(resolve => { finishRun = resolve; });
    service.dispatchToAgent = vi.fn(() => run);

    const handling = handle('user_message', {
      content: 'route this', threadId, metadata: { agentId: 'analyst', useCaseIntent: { type: 'agent', slug: 'analyst' } },
      humanSend: { sendId: 'hs-route', route: 'new_turn', enqueuedAtMs: 150 },
    });
    await Promise.resolve();
    await Promise.resolve();

    const receipt = sent.find(item => item.msg.type === 'human_send_receipt')?.msg.data;
    expect(receipt).toMatchObject({ sendId: 'hs-route', threadId, route: 'new_turn', status: 'accepted' });
    expect(service.dispatchToAgent).toHaveBeenCalledTimes(1);
    expect(service.dispatchToAgent.mock.calls[0][5]).toBe('analyst');

    finishRun('accepted');
    await handling;
  });
});
