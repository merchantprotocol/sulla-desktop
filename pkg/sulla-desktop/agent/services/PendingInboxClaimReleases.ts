// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import type { AgentInboxClaim, AgentInboxEntry, AgentInboxRepository } from './AgentInbox';

/**
 * Inbox claims never expire, so a release that fails would otherwise hold its
 * rows until the app restarts. This instance-owned set keeps every
 * claimed-but-not-released entry after a failed release, and AgentInbox
 * flushes it before its next claim or replay. Recovery is driven by the next
 * inbox event, never by a timer or a delayed retry.
 */
export class PendingInboxClaimReleases {
  private readonly pending = new Map<string, { claim: AgentInboxClaim; entries: Map<string, AgentInboxEntry> }>();

  constructor(private readonly repository: Pick<AgentInboxRepository, 'release'>) {}

  /** Number of entries still waiting for a successful release. */
  get size(): number {
    let size = 0;
    for (const held of this.pending.values()) size += held.entries.size;
    return size;
  }

  /**
   * Release a claim (or claim subset). Never throws: on failure the entries stay
   * in the pending set and are released again by the next flush().
   */
  async release(claim: AgentInboxClaim): Promise<boolean> {
    if (!claim.entries.length) return true;
    try {
      await this.repository.release(claim);
      return true;
    } catch {
      this.remember(claim);
      return false;
    }
  }

  /** Release every entry a previous release left behind. Failures stay pending. */
  async flush(): Promise<void> {
    if (!this.pending.size) return;
    const held = [...this.pending.values()];
    this.pending.clear();
    for (const { claim, entries } of held) await this.release({ ...claim, entries: [...entries.values()] });
  }

  private remember(claim: AgentInboxClaim): void {
    const held = this.pending.get(claim.owner) ?? { claim, entries: new Map<string, AgentInboxEntry>() };
    for (const entry of claim.entries) held.entries.set(entry.envelope.ids.messageId, entry);
    this.pending.set(claim.owner, held);
  }
}
