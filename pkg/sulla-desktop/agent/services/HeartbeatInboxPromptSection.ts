// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import type {
  HeartbeatChannelMessageEntry,
  HeartbeatCompletionEntry,
  HeartbeatInboxEntry,
} from '../app/Services/HeartbeatCompletionInbox';
import type { PendingCompletion } from '../app/Services/AgentCompletionInboxService';

/** Renders one peeked Heartbeat inbox batch (child completions + channel messages) into cycle prompt sections. */
export class HeartbeatInboxPromptSection {
  constructor(private readonly formatCompletions: (entries: PendingCompletion[]) => string) {}

  render(entries: readonly HeartbeatInboxEntry[]): string {
    const completions: HeartbeatCompletionEntry[] = [];
    const messages: HeartbeatChannelMessageEntry[] = [];
    for (const entry of entries) {
      if (this.isChannelMessage(entry)) messages.push(entry);
      else completions.push(entry);
    }
    return [
      completions.length ? `Child-agent completion inbox:\n${ this.formatCompletions(completions) }` : '',
      messages.length ? `Heartbeat channel inbox (${ messages.length } message${ messages.length === 1 ? '' : 's' }, oldest first):\n${ messages.map(entry => this.renderMessage(entry)).join('\n\n') }` : '',
    ].filter(Boolean).join('\n\n');
  }

  private isChannelMessage(entry: HeartbeatInboxEntry): entry is HeartbeatChannelMessageEntry {
    return 'type' in entry && entry.type === 'channel-message';
  }

  private renderMessage(entry: HeartbeatChannelMessageEntry): string {
    const { envelope, queuedAtMs } = entry.message;
    const sender = envelope.senderChannel ? `${ envelope.from } via ${ envelope.senderChannel }` : envelope.from;
    const at = typeof queuedAtMs === 'number' && Number.isFinite(queuedAtMs) ? ` at ${ new Date(queuedAtMs).toISOString() }` : '';
    return `[${ envelope.kind } message ${ entry.id } from ${ sender }${ at }]\n${ envelope.body }`;
  }
}
