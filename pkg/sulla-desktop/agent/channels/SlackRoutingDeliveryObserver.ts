// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2026 Praxeic Inc.
// SPDX-License-Identifier: GPL-2.0-or-later

import type { ConversationServersA2aDeliveryObserver, ConversationServersA2aDispatchedEvent, ConversationServersA2aSkippedEvent } from '../../main/cloud/ConversationServersA2aDeliveryObserver';
import type { SlackRoutingEvent, SlackRoutingEventStatus } from './types';

interface PendingSlackDecision { channelName: string; trustLevel: 'directive' | 'information_only' }

/** Shared A2A delivery observer that also backs the Slack recent-events settings API. */
export class SlackRoutingDeliveryObserver implements ConversationServersA2aDeliveryObserver {
  private readonly events: SlackRoutingEvent[] = [];
  private readonly pending = new Map<string, PendingSlackDecision>();

  constructor(private readonly maxEvents = 50, private readonly now: () => Date = () => new Date()) {}

  expectSlack(messageId: string, channelName: string, trustLevel: 'directive' | 'information_only'): void {
    this.pending.set(messageId, { channelName, trustLevel });
    while (this.pending.size > this.maxEvents * 2) {
      const oldest = this.pending.keys().next().value;
      if (oldest === undefined) break;
      this.pending.delete(oldest);
    }
  }

  dispatchedSlack(event: ConversationServersA2aDispatchedEvent, channelName: string, trustLevel: 'directive' | 'information_only'): void {
    this.record(channelName, trustLevel === 'information_only' ? 'untrusted' : event.result === 'duplicate' ? 'ignored' : 'routed',
      trustLevel === 'information_only' ? 'Untrusted Slack message queued as information only' : 'Slack message queued through A2A inbox');
    this.pending.delete(event.messageId);
  }

  dispatched(event: ConversationServersA2aDispatchedEvent): void {
    const decision = this.pending.get(event.messageId);
    if (!decision) return;
    this.dispatchedSlack(event, decision.channelName, decision.trustLevel);
  }

  skipped(event: ConversationServersA2aSkippedEvent): void {
    const decision = event.messageId ? this.pending.get(event.messageId) : undefined;
    if (!decision) return;
    this.record(decision.channelName, 'ignored', 'Slack message skipped by A2A delivery policy');
    this.pending.delete(event.messageId!);
  }

  recordInbox(channelName: string, status: SlackRoutingEventStatus): void {
    this.record(channelName, status, status === 'untrusted' ? 'Untrusted Slack message delivered to inbox' : 'Slack message delivered to inbox');
  }

  list(): SlackRoutingEvent[] { return this.events.map(event => ({ ...event })); }

  private record(channelName: string, status: SlackRoutingEventStatus, summary: string): void {
    this.events.unshift({ at: this.now().toISOString(), channelName, summary, status });
    if (this.events.length > this.maxEvents) this.events.length = this.maxEvents;
  }
}

