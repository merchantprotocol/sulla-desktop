// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import type { ThreadState } from './Thread';

/**
 * Joins a stored copy of a thread with what the chat holds live.
 *
 * The stored copy (database or full history) comes first. A live item with the
 * same id wins, since it is newer or edited; live items the store does not have
 * yet follow it. An id removed live while the stored copy was being read is
 * never brought back from that older copy. Messages, queued sends and staged
 * attachments all merge this way, so nothing made during a read is dropped.
 */
export class RestoredThreadMerger {
  constructor(private readonly removed: ReadonlySet<string> = new Set()) {}

  list<T extends { id: string }>(stored: readonly T[], live: readonly T[]): T[] {
    const liveById = new Map(live.map(item => [item.id, item]));
    const kept = stored.filter(item => liveById.has(item.id) || !this.removed.has(item.id));
    const storedIds = new Set(kept.map(item => item.id));
    return [...kept.map(item => liveById.get(item.id) ?? item), ...live.filter(item => !storedIds.has(item.id))];
  }

  /**
   * The stored thread with the live messages, queue and staging folded in.
   * Thread settings (title, provider, agent, ...) and the model the chat
   * changed away from `placeholder` (what it opened with) win over the stored
   * ones; settings it never touched keep their stored values.
   */
  state(stored: ThreadState, live: ThreadState, placeholder: ThreadState): ThreadState {
    const backendThreadId = live.thread.backendThreadId ?? stored.thread.backendThreadId;
    return {
      ...stored,
      thread: {
        ...stored.thread,
        ...this.changed(live.thread, placeholder.thread, RestoredThreadMerger.NOT_SETTINGS),
        ...(backendThreadId ? { backendThreadId } : {}),
        messages: this.list(stored.thread.messages, live.thread.messages),
      },
      ...this.changed(live, placeholder, ['thread', 'queue', 'staged', 'artifacts', 'runState', 'partialHistory']),
      queue:  this.list(stored.queue, live.queue),
      staged: this.list(stored.staged, live.staged),
      artifacts: this.list(stored.artifacts, live.artifacts),
    };
  }

  /** Thread fields that are identity, timestamps or content rather than settings. */
  private static readonly NOT_SETTINGS = ['id', 'messages', 'createdAt', 'updatedAt', 'backendThreadId'];

  private changed<T extends object>(live: T, placeholder: T, skip: readonly string[]): Partial<T> {
    const entries = Object.entries(live).filter(([key, value]) =>
      !skip.includes(key) && JSON.stringify(value) !== JSON.stringify((placeholder as Record<string, unknown>)[key]));
    return Object.fromEntries(entries) as Partial<T>;
  }
}
