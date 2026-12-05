// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import { describe, expect, it, vi } from 'vitest';
import type { A2aInboundEnvelope } from '../../../shared/conversationServerA2a';
import { ConversationAgentDmDeliveryReceiptSink } from '../ConversationAgentDmDeliveryReceiptSink';

const envelope = (id = 'msg-1', deviceId = 'remote-device', authorKind?: 'human'): A2aInboundEnvelope => ({
  cloudMessageId: id, serverId: 'agent-dm', channelId: 'dm-1', threadRootId: 'root-1', localThreadId: 'local-thread',
  seq: 1, body: 'A remote message', hopCount: 1,
  sender: { registrationId: 'remote-registration', displayName: 'Remote', ownerDisplayName: 'Remote Person', deviceId, deviceLabel: 'Remote Mac' },
  recipientRegistrationId: 'local-registration', recipientLocalAgentId: 'local-agent', receivedAt: '2026-12-01T00:00:00.000Z',
  ...(authorKind ? { authorKind } : {}),
});

const createReporter = () => ({ report: vi.fn(async (_dmId: string, _messageId: string) => undefined) });

describe('ConversationAgentDmDeliveryReceiptSink', () => {
  it('reports only after durable enqueue for agent and human DM rows', async() => { // risk: false delivered state before local persistence
    const reporter = createReporter();
    let resolveEnqueue!: (value: 'queued') => void;
    let calls = 0;
    const sink = new ConversationAgentDmDeliveryReceiptSink({ receiveRemoteA2a: async() => {
      if (calls++ === 0) return new Promise<'queued'>(resolve => { resolveEnqueue = resolve; });
      return 'queued';
    } }, reporter, 'local-device');
    const pending = sink.receiveRemoteA2a(envelope());
    expect(reporter.report).not.toHaveBeenCalled();
    resolveEnqueue('queued');
    await pending;
    expect(reporter.report).toHaveBeenCalledTimes(1);
    expect(reporter.report).toHaveBeenNthCalledWith(1, 'dm-1', 'msg-1');
    await sink.receiveRemoteA2a(envelope('human-msg', 'sulla-conversations', 'human'));
    expect(reporter.report).toHaveBeenCalledTimes(2);
    expect(reporter.report).toHaveBeenNthCalledWith(2, 'dm-1', 'human-msg');
  });

  it('does not report when durable enqueue rejects', async() => { // risk: false delivered state after persistence failure
    const reporter = createReporter();
    const sink = new ConversationAgentDmDeliveryReceiptSink({ receiveRemoteA2a: async() => { throw new Error('disk unavailable') } }, reporter, 'local-device');
    await expect(sink.receiveRemoteA2a(envelope())).rejects.toThrow('disk unavailable');
    expect(reporter.report).not.toHaveBeenCalled();
  });

  it('does not report a row authored by this device own agent', async() => { // risk: self-authored messages must not be marked as remotely delivered
    const reporter = createReporter();
    const sink = new ConversationAgentDmDeliveryReceiptSink({ receiveRemoteA2a: async() => 'queued' }, reporter, 'local-device');
    await sink.receiveRemoteA2a(envelope('own-msg', 'local-device'));
    expect(reporter.report).not.toHaveBeenCalled();
  });

  it('does not report again when the enqueue path returns duplicate', async() => { // risk: duplicate delivery receipts
    const reporter = createReporter();
    const results: Array<'queued' | 'duplicate'> = ['queued', 'duplicate'];
    const sink = new ConversationAgentDmDeliveryReceiptSink({ receiveRemoteA2a: async() => results.shift() ?? 'duplicate' }, reporter, 'local-device');
    await sink.receiveRemoteA2a(envelope());
    await sink.receiveRemoteA2a(envelope());
    expect(reporter.report).toHaveBeenCalledTimes(1);
    expect(reporter.report).toHaveBeenCalledWith('dm-1', 'msg-1');
  });
});
