// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import type { Clock } from '@sulla/foundation';

export interface SpawnDedupeCandidate {
  createdAt: number;
  status: string;
  tasks?: ReadonlyArray<{ status?: string }>;
}

export interface SpawnDedupeResult<T> {
  value: T;
  deduplicated: boolean;
}

/** A bounded, per-key mutex whose entries disappear after every waiter leaves. */
export class SpawnKeyMutex {
  private readonly locks = new Map<string, Promise<void>>();

  get activeKeyCount(): number { return this.locks.size; }

  async run<T>(key: string, operation: () => Promise<T>): Promise<T> {
    const previous = this.locks.get(key) ?? Promise.resolve();
    let release!: () => void;
    const current = new Promise<void>(resolve => { release = resolve; });
    const chained = previous.then(() => current);
    this.locks.set(key, chained);
    await previous;
    try {
      return await operation();
    } finally {
      release();
      if (this.locks.get(key) === chained) this.locks.delete(key);
    }
  }
}

/**
 * Serializes one parent/label key so concurrent retries cannot both create jobs.
 * This mutex is process-local. Desktop currently has one agent-job writer; if
 * that ownership changes, the repository lookup and insert must become one
 * Postgres advisory-lock transaction.
 */
export class SpawnDedupeGuard {
  static readonly WINDOW_MS = 30_000;
  /**
   * Only a live job, or one that completed with a usable result, may absorb a
   * same-label retry. A failed or stopped job must never block a relaunch.
   */
  static readonly REUSABLE_JOB_STATUSES: ReadonlySet<string> = new Set(['running', 'parked', 'completed']);
  static readonly REUSABLE_TASK_STATUSES: ReadonlySet<string> = new Set(['queued', 'running', 'parked', 'completed']);

  constructor(private readonly clock: Clock, private readonly windowMs = SpawnDedupeGuard.WINDOW_MS) {}
  private readonly mutex = new SpawnKeyMutex();

  get activeKeyCount(): number { return this.mutex.activeKeyCount; }

  isEligible(candidate: SpawnDedupeCandidate): boolean {
    const age = this.clock.now().getTime() - candidate.createdAt;
    if (age < 0 || age >= this.windowMs) return false;
    if (!SpawnDedupeGuard.REUSABLE_JOB_STATUSES.has(candidate.status)) return false;
    return (candidate.tasks ?? []).every(task => !task.status || SpawnDedupeGuard.REUSABLE_TASK_STATUSES.has(task.status));
  }

  async run<T>(key: string | undefined, find: () => Promise<T | undefined>, create: () => Promise<T>): Promise<SpawnDedupeResult<T>> {
    if (!key) return { value: await create(), deduplicated: false };
    return this.mutex.run(key, async() => {
      const existing = await find();
      if (existing !== undefined) return { value: existing, deduplicated: true };
      return { value: await create(), deduplicated: false };
    });
  }
}
