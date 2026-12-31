// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2026 Praxeic Inc.
// SPDX-License-Identifier: GPL-2.0-or-later

import type { A2aInboundOrigin } from '../../shared/conversationServerA2a';

/** One inbound row handed to the local AgentInbox. Ids and sequence only; never the body. */
export interface ConversationServersA2aDispatchedEvent {
  serverId: string;
  channelId: string;
  messageId: string;
  seq: number;
  recipientRegistrationId: string;
  localAgentId: string;
  result: string;
  /** Present only for locally-originated messages (such as Slack) entering the shared inbox. */
  origin?: A2aInboundOrigin;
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

export type ConversationServersA2aDeliveryJournalEntry =
  | { kind: 'dispatched'; at: string; event: ConversationServersA2aDispatchedEvent }
  | { kind: 'skipped'; at: string; event: ConversationServersA2aSkippedEvent };

/** Bounded, body-free record of the shared A2A listener and inbox outcomes. */
export class ConversationServersA2aDeliveryEventStore implements ConversationServersA2aDeliveryObserver {
  private readonly entries: ConversationServersA2aDeliveryJournalEntry[] = [];

  constructor(private readonly maxEntries = 100, private readonly now: () => Date = () => new Date()) {}

  dispatched(event: ConversationServersA2aDispatchedEvent): void {
    this.append({ kind: 'dispatched', at: this.now().toISOString(), event: { ...event, ...(event.origin ? { origin: { ...event.origin } } : {}) } });
  }

  skipped(event: ConversationServersA2aSkippedEvent): void {
    this.append({ kind: 'skipped', at: this.now().toISOString(), event: { ...event } });
  }

  list(): ConversationServersA2aDeliveryJournalEntry[] {
    return this.entries.map(entry => ({
      ...entry,
      event: { ...entry.event, ...(entry.kind === 'dispatched' && entry.event.origin ? { origin: { ...entry.event.origin } } : {}) },
    } as ConversationServersA2aDeliveryJournalEntry));
  }

  private append(entry: ConversationServersA2aDeliveryJournalEntry): void {
    this.entries.unshift(entry);
    if (this.entries.length > this.maxEntries) this.entries.length = this.maxEntries;
  }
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
