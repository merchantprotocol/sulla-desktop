// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { WalletProvenanceFilter } from './WalletProvenanceFilter';

export interface SealedTranscriptEvent {
  /** The event with wallet entries removed, or null when the whole event is wallet data. */
  event: Record<string, unknown> | null;
  /** How many wallet entries were removed. */
  excluded: number;
}

/**
 * The crypto-wallet seal for the Postgres transcript. Every event passes
 * through here synchronously, before it is serialized, spooled or inserted,
 * so neither the spool file nor Postgres ever holds wallet data.
 *
 * The filter remembers wallet tool-call ids per thread so a result logged
 * later is still recognized. Those ids are persisted per thread (in
 * agent_transcript_cursors.wallet_call_ids) by the writer, and merged back
 * here when a thread's lane opens after a restart.
 */
export class AgentTranscriptWalletSeal {
  constructor(private readonly filter: WalletProvenanceFilter = new WalletProvenanceFilter()) {}

  seal(threadId: string, event: Record<string, unknown>): SealedTranscriptEvent {
    const filtered = this.filter.filter(threadId, event);
    if (filtered.skip) return { event: null, excluded: Math.max(1, filtered.excluded) };
    const sealed = filtered.event && typeof filtered.event === 'object' && !Array.isArray(filtered.event)
      ? filtered.event as Record<string, unknown>
      : null;
    return { event: sealed, excluded: filtered.excluded };
  }

  /** Wallet call ids currently known for a thread (what the writer persists). */
  callIds(threadId: string): string[] {
    return this.filter.getThreadCallIds(threadId);
  }

  /** Adds persisted ids from an earlier run without forgetting ids seen in this run. */
  merge(threadId: string, persistedIds: readonly string[]): void {
    if (persistedIds.length === 0) return;
    const current = this.filter.getThreadCallIds(threadId);
    const merged = [...new Set([...persistedIds, ...current])];
    this.filter.restoreThreadCallIds(threadId, merged);
  }
}
