// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import { CompletionKey } from '../app/Services/CompletionKey';
import type { PendingCompletion } from './AgentCompletionInbox';

/** The two inbox operations this class needs; injected so it can be tested without the global inbox. */
export interface ManagerCompletionInbox {
  take(channel: string, threadId: string): PendingCompletion[];
  requeueQuietly(channel: string, threadId: string, entry: PendingCompletion): void;
}

/**
 * Keeps child completions a manager did not consume on that manager's own
 * inbox while it re-parks after an empty wake turn, instead of rerouting them
 * to its grandparent. The inbox copy is the durable claim: if the runner is
 * lost while parked, the ordinary dormant-wake path redelivers it. When the
 * runner wakes it reclaims exactly those entries (they are already in its
 * transcript) and puts every other queued entry back untouched for normal
 * delivery.
 */
export class ManagerCompletionInboxReturn {
  constructor(
    private readonly inbox: ManagerCompletionInbox,
    private readonly channel: string,
    private readonly threadId: string,
  ) {}

  giveBack(entries: PendingCompletion[]): void {
    for (const entry of entries) this.inbox.requeueQuietly(this.channel, this.threadId, entry);
  }

  /** Takes back the given entries if they are still queued; entries a handoff already re-injected are left to it. */
  reclaim(entries: PendingCompletion[]): PendingCompletion[] {
    if (!entries.length) return [];
    const wanted = new Set(entries.map(entry => CompletionKey.of(entry)));
    const taken = this.inbox.take(this.channel, this.threadId);
    const reclaimed: PendingCompletion[] = [];
    for (const entry of taken) {
      if (wanted.has(CompletionKey.of(entry))) reclaimed.push(entry);
      else this.inbox.requeueQuietly(this.channel, this.threadId, entry);
    }
    return reclaimed;
  }
}
