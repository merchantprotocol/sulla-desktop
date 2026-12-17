// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import type { AgentContainerInventoryItem } from './AgentContainerPruneTypes';

export interface StoppedAgentContainerRunAnswerClock {
  now(): number;
}

/**
 * Remembers one answer per STOPPED container run (id + StartedAt + FinishedAt).
 * A stopped run's writable layer does not change until it is started again, and
 * a restart changes StartedAt, so a remembered answer never outlives its run.
 * Answers the caller marks as retryable (`unknown`) expire after `retryMs`; every
 * other answer is kept for the run. The oldest run is forgotten first once more
 * than `maxEntries` are held. In-flight answers are shared, so concurrent callers
 * for the same run wait on one probe.
 */
export class StoppedAgentContainerRunAnswerCache<T> {
  /** Insertion order doubles as age for eviction. */
  private readonly entries = new Map<string, { answer: Promise<T>; settledAt: number | null }>();

  constructor(
    private readonly retryMs: number,
    private readonly maxEntries: number,
    private readonly isRetryable: (answer: T) => boolean,
    private readonly clock: StoppedAgentContainerRunAnswerClock,
  ) {}

  static runKey(container: AgentContainerInventoryItem): string {
    return `${ container.id }|${ container.startedAt ?? '' }|${ container.finishedAt ?? container.finishedAtMs ?? '' }`;
  }

  answer(container: AgentContainerInventoryItem, compute: () => Promise<T>): Promise<T> {
    const key = StoppedAgentContainerRunAnswerCache.runKey(container);
    const cached = this.entries.get(key);
    if (cached && !this.expired(cached.settledAt)) return cached.answer;
    this.entries.delete(key);
    const entry: { answer: Promise<T>; settledAt: number | null } = { answer: compute(), settledAt: null };
    void entry.answer.then(result => {
      if (this.isRetryable(result)) entry.settledAt = this.clock.now();
    }, () => {
      entry.settledAt = this.clock.now();
    });
    this.entries.set(key, entry);
    this.evictOldest();

    return entry.answer;
  }

  private expired(settledAt: number | null): boolean {
    return settledAt !== null && this.clock.now() - settledAt >= this.retryMs;
  }

  private evictOldest(): void {
    while (this.entries.size > Math.max(1, this.maxEntries)) {
      const oldest = this.entries.keys().next().value;
      if (oldest === undefined) return;
      this.entries.delete(oldest);
    }
  }
}
