// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import { CompletionKey } from './CompletionKey';
import type { AgentCompletionInboxService, PendingCompletion } from './AgentCompletionInboxService';
import { HeartbeatThreadIdentity } from '../../services/HeartbeatThreadIdentity';

export interface HeartbeatCompletionEntry extends PendingCompletion {
  /** Stable completion identity used by the durable parent-input acknowledgement path. */
  id: string;
}

export interface HeartbeatCompletionAcknowledger {
  acknowledge(entry: PendingCompletion): Promise<void>;
}

/** Non-destructive view of Heartbeat child completions; entries leave only after durable ack. */
export class HeartbeatCompletionInbox {
  private readonly channel = HeartbeatThreadIdentity.CHANNEL_ID;
  private readonly threadId = HeartbeatThreadIdentity.THREAD_ID;

  constructor(
    private readonly inbox: Pick<AgentCompletionInboxService, 'hasQueued' | 'peek' | 'acknowledgePending'>,
    private readonly acknowledger: HeartbeatCompletionAcknowledger,
  ) {}

  async hasPending(): Promise<boolean> {
    return this.inbox.hasQueued(this.channel, this.threadId);
  }

  async peekBatch(limit: number): Promise<HeartbeatCompletionEntry[]> {
    return this.inbox.peek(this.channel, this.threadId, limit)
      .map(entry => ({ ...entry, id: CompletionKey.of(entry) }));
  }

  async ack(ids: string[]): Promise<void> {
    if (!ids.length) return;
    const requested = new Set(ids);
    const entries = this.inbox.peek(this.channel, this.threadId, Number.POSITIVE_INFINITY)
      .filter(entry => requested.has(CompletionKey.of(entry)));

    // Leave the whole selected batch queued if any durable acknowledgement fails.
    // The durable acknowledgement is idempotent, so retries safely finish it later.
    for (const entry of entries) await this.acknowledger.acknowledge(entry);
    this.inbox.acknowledgePending(this.channel, this.threadId, entries.map(entry => CompletionKey.of(entry)));
  }
}
