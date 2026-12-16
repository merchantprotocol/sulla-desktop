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
 * The crypto-wallet seal for every conversation sink. SullaLogger seals each
 * event once, synchronously, before anything is serialized, and hands the
 * same sealed event to the Postgres transcript (spool and Postgres) and to the
 * training-log export. Every event type passes through here whether Training
 * logs are on or off, so wallet tool-call ids seen in tool_call, llm_call and
 * cli_event events (e.g. a Claude Code tool_use) are remembered before their
 * results arrive, and no sink can see an event the seal has not.
 *
 * The filter remembers wallet tool-call ids per thread so a result logged
 * later is still recognized. In production its WalletCallIdRegistry is the
 * shared, locally persisted one (loaded synchronously at startup), so ids
 * learned in an earlier run apply from a thread's first event in this run,
 * even with Postgres down. The transcript writer also saves each thread's ids
 * in agent_transcript_cursors.wallet_call_ids and merges them back in here as
 * a second source (again after the registry evicts a thread).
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

  /** True when the thread's Postgres-saved ids are not (or no longer) merged in. */
  needsRestore(threadId: string): boolean {
    return this.filter.needsThreadRestore(threadId);
  }

  /** Merges the thread's Postgres-saved ids without forgetting ids seen in this run, and marks it restored. */
  restore(threadId: string, persistedIds: readonly string[]): void {
    this.filter.restoreFromStore(threadId, persistedIds);
  }
}
