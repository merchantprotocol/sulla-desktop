// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import { mount } from '@vue/test-utils';
import { describe, expect, it, vi } from 'vitest';

import type { A2aInboundEnvelope } from '@pkg/shared/conversationServerA2a';
import { asMessageId } from '../../types/chat';
import type { ChannelMessage, NoticeMessage, SullaMessage } from '../../models/Message';
import A2aMessage from '../channel/A2aMessage.vue';
import MessageRouter from './MessageRouter.vue';

vi.mock('../../controller/useChatController', () => ({ useChatController: () => ({}) }));
vi.mock('../../composables/useChatDecisions', () => ({ ChatDecisions: { useChatDecisions: () => ({}) } }));

const stubs = {
  InlineFileMessage: true,
  TurnUser: true,
  TurnSulla: { template: '<div data-test="local-sulla" />' },
  InlineReplyBody: true,
  TurnStreaming: true,
  TurnInterim: true,
  ToolApproval: true,
  ToolTask: true,
  ToolQuestion: true,
  DecisionReference: true,
  PatchBlock: true,
  ChannelMessage: true,
  CitationRow: true,
  MemoryNote: true,
  ProactiveCard: true,
  HeartbeatMessage: true,
  TtsIndicator: true,
  ErrorCard: true,
  NoticeCard: true,
};

const envelope: A2aInboundEnvelope = {
  cloudMessageId: 'cloud-message-1', serverId: 'server-1', channelId: 'channel-1',
  threadRootId: 'root-1', localThreadId: 'local-thread-1', seq: 1, body: 'Remote body', hopCount: 1,
  sender: {
    registrationId: 'sender-registration', displayName: 'Worker', ownerDisplayName: 'Jonathon',
    deviceId: 'device-123456', deviceLabel: null,
  },
  recipientRegistrationId: 'recipient-registration', recipientLocalAgentId: 'recipient-agent',
  receivedAt: '2026-11-28T20:00:00.000Z',
};

describe('MessageRouter remote A2A selection', () => {
  it('routes inbound A2A and hop-stop metadata to the dedicated card before generic channel/notice renderers', () => { // risk: prompt injection — remote A2A must never reach ChannelMessage's raw HTML renderer
    const inbound: ChannelMessage = {
      id: asMessageId('remote-inbound'), kind: 'channel', createdAt: 1, agent: 'Worker', channel: 'channel-1',
      text: '', metadata: { remoteA2a: envelope },
    };
    const stop: NoticeMessage = {
      id: asMessageId('remote-stop'), kind: 'notice', createdAt: 2, text: '',
      metadata: { remoteA2aStop: {
        serverId: 'server-1', channelId: 'channel-1', threadRootId: 'root-1', maxHops: 10,
        cloudMessageId: 'cloud-stop-1',
      } },
    };

    for (const msg of [inbound, stop]) {
      const wrapper = mount(MessageRouter, { props: { msg }, global: { stubs } });
      expect(wrapper.findComponent(A2aMessage).exists()).toBe(true);
      if (msg.kind === 'notice') {
        expect(wrapper.text()).toContain('Agent conversation stopped: hop limit of 10 reached.');
      }
      wrapper.unmount();
    }
  });

  it('keeps local A2A markers on the existing Sulla message route', () => { // risk: regression — local A2A card behavior must remain unchanged
    const local: SullaMessage = {
      id: asMessageId('local-a2a'), kind: 'sulla', createdAt: 3,
      text: 'before ⟦SULLA_A2A:local-marker⟧ after',
    };
    const wrapper = mount(MessageRouter, { props: { msg: local }, global: { stubs } });

    expect(wrapper.findComponent(A2aMessage).exists()).toBe(false);
    expect(wrapper.find('[data-test="local-sulla"]').exists()).toBe(true);
    wrapper.unmount();
  });
});
