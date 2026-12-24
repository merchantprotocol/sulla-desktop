// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import { CompletionKey } from './CompletionKey';
import type { AgentCompletionInboxService, PendingCompletion } from './AgentCompletionInboxService';
import { HeartbeatThreadIdentity } from '../../services/HeartbeatThreadIdentity';
import type { AgentInboxEntry, AgentInboxTarget } from '../../services/AgentInbox';

export interface HeartbeatCompletionEntry extends PendingCompletion {
  /** Stable completion identity used by the durable parent-input acknowledgement path. */
  id: string;
}

export interface HeartbeatCompletionAcknowledger {
  acknowledge(entry: PendingCompletion): Promise<void>;
}

/** Durable AgentInbox view used for human and peer messages addressed to the singleton. */
export interface HeartbeatChannelMessageStore {
  enqueue(entry: AgentInboxEntry): Promise<boolean>;
  peekPending(target: AgentInboxTarget, limit: number): Promise<AgentInboxEntry[]>;
  acknowledgeIds(target: AgentInboxTarget, messageIds: string[]): Promise<void>;
}

/** A channel message shares the Heartbeat lease and ack boundary with child completions. */
export interface HeartbeatChannelMessageEntry {
  id: string;
  type: 'channel-message';
  message: AgentInboxEntry;
}

export type HeartbeatInboxEntry = HeartbeatCompletionEntry | HeartbeatChannelMessageEntry;

/** Non-destructive view of Heartbeat child completions; entries leave only after durable ack. */
export class HeartbeatCompletionInbox {
  private readonly channel = HeartbeatThreadIdentity.CHANNEL_ID;
  private readonly threadId = HeartbeatThreadIdentity.THREAD_ID;

  constructor(
    private readonly inbox: Pick<AgentCompletionInboxService, 'hasQueued' | 'peek' | 'acknowledgePending'>,
    private readonly acknowledger: HeartbeatCompletionAcknowledger,
    private readonly channelMessages?: HeartbeatChannelMessageStore,
  ) {}

  async hasPending(): Promise<boolean> {
    if (this.inbox.hasQueued(this.channel, this.threadId)) return true;
    return (await this.channelMessages?.peekPending({ channel: this.channel }, 1))?.length === 1;
  }

  async peekBatch(limit: number): Promise<HeartbeatInboxEntry[]> {
    const completions = this.inbox.peek(this.channel, this.threadId, limit)
      .map(entry => ({ ...entry, id: CompletionKey.of(entry) }));
    const messages = await this.channelMessages?.peekPending({ channel: this.channel }, limit) ?? [];
    const merged = [
      ...completions,
      ...messages.map(message => ({ id: message.envelope.ids.messageId, type: 'channel-message' as const, message })),
    ]
      .sort((left, right) => this.queuedAt(left) - this.queuedAt(right));
    return Number.isFinite(limit) ? merged.slice(0, Math.max(0, Math.floor(limit))) : merged;
  }

  /** Persist an inbound message before asking the leased Heartbeat owner to wake. */
  async enqueueChannelMessage(entry: AgentInboxEntry): Promise<boolean> {
    if (!this.channelMessages) throw new Error('Heartbeat channel-message storage is not configured.');
    if (entry.target.channel !== this.channel) throw new Error('Heartbeat channel-message target must be the heartbeat channel.');
    return this.channelMessages.enqueue({
      ...entry,
      target: { ...entry.target, channel: this.channel, threadId: this.threadId, agentId: HeartbeatThreadIdentity.AGENT_ID },
    });
  }

  async ack(ids: string[]): Promise<void> {
    if (!ids.length) return;
    const requested = new Set(ids);
    const completionEntries = this.inbox.peek(this.channel, this.threadId, Number.POSITIVE_INFINITY)
      .filter(entry => requested.has(CompletionKey.of(entry)));
    const messageIds = this.channelMessages
      ? (await this.channelMessages.peekPending({ channel: this.channel }, Number.POSITIVE_INFINITY))
        .map(entry => entry.envelope.ids.messageId)
        .filter(id => requested.has(id))
      : [];

    // Each source keeps unacknowledged entries available for retry. Completion
    // acknowledgements and AgentInbox IDs are both idempotent at their storage boundary.
    for (const entry of completionEntries) await this.acknowledger.acknowledge(entry);
    this.inbox.acknowledgePending(this.channel, this.threadId, completionEntries.map(entry => CompletionKey.of(entry)));
    if (messageIds.length) await this.channelMessages!.acknowledgeIds({ channel: this.channel }, messageIds);
  }

  private queuedAt(entry: HeartbeatInboxEntry): number {
    return 'type' in entry ? entry.message.queuedAtMs ?? 0 : entry.queuedAtMs ?? 0;
  }
}
