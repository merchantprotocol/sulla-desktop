// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { HumanThreadEdits } from './HumanThreadEdits';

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
   * The stored thread with the live messages, queue, staging and artifacts
   * folded in. Settings come from the stored copy, except the ones a person
   * changed during the read, which `live.settingsPatch` names explicitly.
   */
  state(stored: ThreadState, live: ThreadState): ThreadState {
    const base = HumanThreadEdits.apply(stored, live.settingsPatch);
    const { partialHistory: _partial, ...complete } = base;
    const backendThreadId = live.thread.backendThreadId ?? stored.thread.backendThreadId;
    return {
      ...complete,
      thread: {
        ...complete.thread,
        ...(backendThreadId ? { backendThreadId } : {}),
        messages: this.list(stored.thread.messages, live.thread.messages),
      },
      queue:     this.list(stored.queue, live.queue),
      staged:    this.list(stored.staged, live.staged),
      artifacts: this.list(stored.artifacts, live.artifacts),
    };
  }
}
