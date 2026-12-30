// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Praxeic Inc.
// SPDX-License-Identifier: GPL-2.0-or-later
import type { SlackRoutingEvent, SlackRoutingEventStatus } from './types';

/** Keeps bounded, message-text-free routing decisions for the local settings panel. */
export class SlackRoutingEventBuffer {
  private readonly events: SlackRoutingEvent[] = [];
  constructor(private readonly capacity = 50, private readonly now: () => Date = () => new Date()) {}

  record(channelName: string, summary: string, status: SlackRoutingEventStatus): void {
    this.events.unshift({
      at: this.now().toISOString(),
      channelName: this.safeChannelName(channelName),
      summary: this.safeSummary(summary),
      status,
    });
    if (this.events.length > this.capacity) this.events.length = this.capacity;
  }

  list(): SlackRoutingEvent[] { return this.events.map(event => ({ ...event })); }

  private safeChannelName(value: string): string {
    return value.replace(/[\r\n]/g, ' ').slice(0, 128) || 'Slack';
  }

  private safeSummary(value: string): string {
    // Callers provide only fixed summaries and ids, never raw Slack text.
    return value.replace(/[\r\n]/g, ' ').slice(0, 160);
  }
}
