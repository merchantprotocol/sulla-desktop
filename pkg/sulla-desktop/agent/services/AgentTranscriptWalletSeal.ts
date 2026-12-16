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
 * later is still recognized. In production its WalletCallIdRegistry is the
 * shared, locally persisted one (loaded synchronously at startup), so ids
 * learned in an earlier run apply from a thread's first event in this run,
 * even with Postgres down. The writer also saves each thread's ids in
 * agent_transcript_cursors.wallet_call_ids and merges them back in here as a
 * second source.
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
    this.filter.mergeThreadCallIds(threadId, persistedIds);
  }
}
