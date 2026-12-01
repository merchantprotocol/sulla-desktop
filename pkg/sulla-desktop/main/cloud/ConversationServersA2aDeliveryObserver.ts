// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

/** One inbound row handed to the local AgentInbox. Ids and sequence only; never the body. */
export interface ConversationServersA2aDispatchedEvent {
  serverId: string;
  channelId: string;
  messageId: string;
  seq: number;
  recipientRegistrationId: string;
  localAgentId: string;
  result: string;
}

/** One inbound row the listener read but did not hand to an agent, with the reason. */
export interface ConversationServersA2aSkippedEvent {
  serverId: string;
  channelId: string;
  messageId: string | null;
  seq: number;
  reason: string;
}

/** Lets a listener report every inbound row it dispatched or skipped (the on-device delivery proof). */
export interface ConversationServersA2aDeliveryObserver {
  dispatched(event: ConversationServersA2aDispatchedEvent): void;
  skipped(event: ConversationServersA2aSkippedEvent): void;
}

/** Default for the a2a-channel listener, which keeps its historical silence. */
export class SilentConversationServersA2aDeliveryObserver implements ConversationServersA2aDeliveryObserver {
  dispatched(): void {}
  skipped(): void {}
}

/** Info-level log lines for the agent-DM listener (`serverId` is the `agent-dm` scope, `channelId` the DM id). */
export class ConversationAgentDmDeliveryLog implements ConversationServersA2aDeliveryObserver {
  constructor(private readonly logger: Pick<Console, 'log'>) {}

  dispatched(event: ConversationServersA2aDispatchedEvent): void {
    this.logger.log(`[AgentDM] Dispatched inbound DM dm=${ event.channelId } msg=${ event.messageId } seq=${ event.seq } `
      + `to registration=${ event.recipientRegistrationId } (local agent ${ event.localAgentId }, inbox ${ event.result })`);
  }

  skipped(event: ConversationServersA2aSkippedEvent): void {
    this.logger.log(`[AgentDM] Skipped inbound DM dm=${ event.channelId } msg=${ event.messageId ?? '-' } seq=${ event.seq }: ${ event.reason }`);
  }
}
