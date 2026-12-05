// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import { A2A_DM_LEDGER_SERVER_ID, type A2aInboundEnvelope } from '../../shared/conversationServerA2a';
import type { AgentDmDeliveryReceiptReporter } from './AgentDmDeliveryReceiptReporter';
import type { ConversationServersA2aInboundSink } from './ConversationServersA2aListener';

export class ConversationAgentDmDeliveryReceiptSink implements ConversationServersA2aInboundSink {
  constructor(
    private readonly sink: ConversationServersA2aInboundSink,
    private readonly reporter: Pick<AgentDmDeliveryReceiptReporter, 'report'>,
    private readonly deviceId: string,
  ) {}

  async receiveRemoteA2a(
    envelope: Parameters<ConversationServersA2aInboundSink['receiveRemoteA2a']>[0],
  ): Promise<boolean | 'queued' | 'delivered' | 'duplicate'> {
    const result = await this.sink.receiveRemoteA2a(envelope);
    if ((result === true || result === 'queued' || result === 'delivered') && this.isReceiptEligible(envelope)) {
      void this.reporter.report(envelope.channelId, envelope.cloudMessageId);
    }
    return result;
  }

  private isReceiptEligible(
    envelope: Parameters<ConversationServersA2aInboundSink['receiveRemoteA2a']>[0],
  ): envelope is A2aInboundEnvelope {
    return 'sender' in envelope
      && envelope.serverId === A2A_DM_LEDGER_SERVER_ID
      && envelope.sender.deviceId !== this.deviceId;
  }
}
