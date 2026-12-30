// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2026 Praxeic Inc.
// SPDX-License-Identifier: GPL-2.0-or-later

import type { ConversationServersA2aDeliveryEventStore } from '../../main/cloud/ConversationServersA2aDeliveryObserver';
import type { SlackRoutingEvent, SlackRoutingEventStatus } from './types';

/** Projects shared A2A delivery outcomes into the unchanged Slack settings IPC shape. */
export class SlackRoutingDeliveryObserver {
  constructor(private readonly sharedDeliveries: Pick<ConversationServersA2aDeliveryEventStore, 'list'>, private readonly maxEvents = 50) {}

  list(): SlackRoutingEvent[] {
    const a2aEvents = this.sharedDeliveries.list().flatMap(entry => {
      if (entry.kind !== 'dispatched' || entry.event.origin?.channel !== 'slack') return [];
      const trustLevel = entry.event.origin.trustLevel;
      const status: SlackRoutingEventStatus = trustLevel === 'information_only'
        ? 'untrusted'
        : entry.event.result === 'duplicate' ? 'ignored' : 'routed';
      return [{
        at: entry.at,
        channelName: entry.event.origin.conversationId,
        status,
        summary: trustLevel === 'information_only'
          ? 'Untrusted Slack message queued as information only'
          : 'Slack message queued through A2A inbox',
      }];
    });
    return a2aEvents.slice(0, this.maxEvents).map(event => ({ ...event }));
  }
}
