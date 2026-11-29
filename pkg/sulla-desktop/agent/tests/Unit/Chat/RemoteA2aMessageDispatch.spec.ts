// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import { describe, expect, it } from 'vitest';
import { createMessageDispatcher } from '../../../database/models/MessageDispatcher';
import type { A2aInboundEnvelope } from '../../../../shared/conversationServerA2a';

const inbound: A2aInboundEnvelope = {
  cloudMessageId: 'cloud-message-1', serverId: 'server-1', channelId: 'channel-1', threadRootId: 'root-1',
  localThreadId: 'local-thread-1', seq: 8, body: 'untrusted remote text', hopCount: 1,
  sender: { registrationId: 'sender-registration', displayName: 'Remote Agent', ownerDisplayName: 'Remote Person', deviceId: 'remote-device', deviceLabel: 'Remote Mac' },
  recipientRegistrationId: 'local-registration', recipientLocalAgentId: 'local-agent', receivedAt: '2026-11-28T20:00:00.000Z',
};

describe('remote A2A card dispatch', () => {
  it('ignores remote metadata on ordinary WebSocket events and requires an explicit thread on the dedicated event', () => { // risk: prompt provenance; ordinary or threadless messages cannot spoof a trusted remote card
    const dispatcher = createMessageDispatcher();
    const context = { messages: [] } as any;

    dispatcher.dispatch(context, 'local-agent', 'default-thread', {
      type: 'assistant_message', data: {
        kind: 'chat_tool_activity', thread_id: 'default-thread', chatToolActivity: 'tool-start', metadata: { remoteA2a: inbound },
      },
    } as any);
    dispatcher.dispatch(context, 'local-agent', 'default-thread', {
      type: 'remote_a2a_card', data: { metadata: { remoteA2a: inbound } },
    } as any);

    expect(context.messages.filter((message: any) => message.metadata?.remoteA2a)).toHaveLength(0);
  });

  it('restores remote message and hop-stop card metadata, system role and empty body from the persisted thread transcript', () => { // risk: data accuracy; remote cards must remain visible after the chat is reloaded
    const dispatcher = createMessageDispatcher();
    const context = { messages: [] } as any;

    dispatcher.dispatch(context, 'local-agent', 'local-thread-1', {
      type: 'thread_restored',
      data: { threadId: 'local-thread-1', messages: [
        { id: 'remote_a2a_cloud-message-1', role: 'system', content: '', metadata: { remoteA2a: inbound } },
        { id: 'remote_a2a_cloud-stop-1', role: 'system', content: '', metadata: { remoteA2aStop: {
          serverId: 'server-1', channelId: 'channel-1', threadRootId: 'root-1', maxHops: 10, cloudMessageId: 'cloud-stop-1',
        } } },
      ] },
    } as any);

    expect(context.messages).toEqual([expect.objectContaining({
      id: 'remote_a2a_cloud-message-1', channelId: 'local-agent', threadId: 'local-thread-1',
      role: 'system', content: '', metadata: { remoteA2a: inbound },
    }), expect.objectContaining({
      id: 'remote_a2a_cloud-stop-1', channelId: 'local-agent', threadId: 'local-thread-1', role: 'system', content: '',
      metadata: { remoteA2aStop: {
        serverId: 'server-1', channelId: 'channel-1', threadRootId: 'root-1', maxHops: 10, cloudMessageId: 'cloud-stop-1',
      } },
    })]);
  });
});
