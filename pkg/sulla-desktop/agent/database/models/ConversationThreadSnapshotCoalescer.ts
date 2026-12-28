// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import type { ChatThreadState } from './ConversationThreadStore';
import type { ConversationThreadWriteQueue } from './ConversationThreadWriteQueue';

/** The stored-row facts needed to decide whether one snapshot fully covers another. */
export interface SnapshotRowFacts {
  id: string;
  meta: Record<string, unknown>;
  superseded: boolean;
}

interface QueuedSnapshot {
  snapshot: ChatThreadState;
  write: Promise<string>;
}

/**
 * Collapses a burst of full-thread snapshot saves into the newest one.
 *
 * Only a snapshot that is still waiting behind another write and is still the newest
 * queued write for its thread is replaced, so no other writer (delta, append,
 * adopt) is ever reordered around it. A later snapshot replaces it only when
 * writing the later one alone stores exactly what writing both in order would:
 * both are complete (not tail-only) views, the later carries no settings patch,
 * the earlier carries no one-shot cache removals, both agree on the remote
 * binding, and the later contains every row the store would write for the
 * earlier without regressing a reply attempt or disposition. `rowsOf` must
 * return the rows the store actually writes (same filters as the save path).
 */
export class ConversationThreadSnapshotCoalescer {
  private readonly queued = new Map<string, QueuedSnapshot>();

  constructor(
    private readonly queue: ConversationThreadWriteQueue,
    private readonly rowsOf: (threadId: string, state: ChatThreadState) => SnapshotRowFacts[],
  ) {}

  save(threadId: string, snapshot: ChatThreadState, write: (snapshot: ChatThreadState) => Promise<string>): Promise<string> {
    const waiting = this.queued.get(threadId);
    if (waiting && this.queue.isLatest(threadId, waiting.write) && this.covers(threadId, snapshot, waiting.snapshot)) {
      waiting.snapshot = snapshot;
      return waiting.write;
    }
    const entry = { snapshot } as QueuedSnapshot;
    // A snapshot with nothing queued ahead of it starts at once; only one
    // waiting behind another write is open to replacement.
    const behindAnotherWrite = this.queue.pending(threadId) !== undefined;
    entry.write = this.queue.run([threadId], () => {
      if (this.queued.get(threadId) === entry) this.queued.delete(threadId);
      return write(entry.snapshot);
    });
    if (behindAnotherWrite) this.queued.set(threadId, entry);
    const forget = () => {
      if (this.queued.get(threadId) === entry) this.queued.delete(threadId);
    };
    void entry.write.then(forget, forget);
    return entry.write;
  }

  private covers(threadId: string, later: ChatThreadState, earlier: ChatThreadState): boolean {
    if (later?.partialHistory === true || earlier?.partialHistory === true) return false;
    if (later?.settingsPatch !== undefined && later?.settingsPatch !== null) return false;
    // A remote binding changes which rows the store writes (streaming rows are dropped), so a flip never coalesces.
    if (Boolean(earlier?.thread?.remote) !== Boolean(later?.thread?.remote)) return false;
    const removed = earlier?.thread?.remote?.removedFromCache;
    if (Array.isArray(removed) && removed.length > 0) return false;
    const laterRows = new Map(this.rowsOf(threadId, later).map(row => [row.id, row]));
    for (const row of this.rowsOf(threadId, earlier)) {
      const replacement = laterRows.get(row.id);
      if (!replacement) return false;
      if (row.superseded && !replacement.superseded) return false;
      if (this.regresses(replacement.meta, row.meta)) return false;
    }
    return true;
  }

  private regresses(later: Record<string, unknown>, earlier: Record<string, unknown>): boolean {
    if (typeof earlier.attempt === 'number') {
      if (typeof later.attempt !== 'number' || later.attempt < earlier.attempt) return true;
      if (later.attempt > earlier.attempt) return false;
    }
    const rank = (disposition: unknown): number => disposition === 'final' ? 2 : disposition === 'interim' ? 1 : 0;
    return rank(later.disposition) < rank(earlier.disposition);
  }
}
