// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Praxeic Inc.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import crypto from 'node:crypto';

const REMOTE_IDEMPOTENCY_TTL_MS = 24 * 60 * 60 * 1000;
const REMOTE_IDEMPOTENCY_MAX_ENTRIES = 1_000;

interface IdempotencyEntry {
  fingerprint: string;
  createdAt:   number;
  expiresAt:   number;
  settled:     boolean;
  result:      Promise<unknown>;
}

export type IdempotencyResult<T> =
  | { kind: 'executed'; value: T }
  | { kind: 'replayed'; value: T }
  | { kind: 'conflict' }
  | { kind: 'capacity' };

/** Keeps bounded, session-scoped idempotency results for Remote Access mutations. */
export class RemoteIdempotencyStore {
  private readonly entries = new Map<string, IdempotencyEntry>();

  constructor(
    private readonly now: () => number = Date.now,
    private readonly ttlMs = REMOTE_IDEMPOTENCY_TTL_MS,
    private readonly maxEntries = REMOTE_IDEMPOTENCY_MAX_ENTRIES,
  ) {}

  async execute<T>(
    sessionId: string,
    key: string,
    request: unknown,
    action: () => Promise<T>,
  ): Promise<IdempotencyResult<T>> {
    const scopedKey = JSON.stringify([sessionId, key]);
    const fingerprint = crypto.createHash('sha256').update(JSON.stringify(request) ?? 'undefined').digest('hex');
    const currentTime = this.now();
    this.removeExpired(currentTime);

    const existing = this.entries.get(scopedKey);
    if (existing && (!existing.settled || existing.expiresAt > currentTime)) {
      if (existing.fingerprint !== fingerprint) return { kind: 'conflict' };
      return { kind: 'replayed', value: await existing.result as T };
    }
    if (existing) this.entries.delete(scopedKey);

    if (this.entries.size >= this.maxEntries && !this.evictOldestSettled()) return { kind: 'capacity' };

    const entry: IdempotencyEntry = {
      fingerprint,
      createdAt: currentTime,
      expiresAt: currentTime + this.ttlMs,
      settled:   false,
      result:    Promise.resolve().then(action),
    };
    this.entries.set(scopedKey, entry);
    void entry.result.then(
      value => {
        entry.settled = true;
        if (!this.isDefinitiveOutcome(value) && this.entries.get(scopedKey) === entry) this.entries.delete(scopedKey);
      },
      () => {
        entry.settled = true;
        if (this.entries.get(scopedKey) === entry) this.entries.delete(scopedKey);
      },
    );
    return { kind: 'executed', value: await entry.result as T };
  }

  private isDefinitiveOutcome(value: unknown): boolean {
    if (!value || typeof value !== 'object') return false;
    const status = (value as { status?: unknown }).status;
    if (typeof status !== 'number') return false;
    return (status >= 200 && status < 300)
      || (status >= 400 && status < 500 && status !== 408 && status !== 425 && status !== 429);
  }

  private removeExpired(currentTime: number): void {
    for (const [key, entry] of this.entries) {
      if (entry.settled && entry.expiresAt <= currentTime) this.entries.delete(key);
    }
  }

  private evictOldestSettled(): boolean {
    let oldestKey: string | undefined;
    let oldestCreatedAt = Number.POSITIVE_INFINITY;
    for (const [key, entry] of this.entries) {
      if (entry.settled && entry.createdAt < oldestCreatedAt) {
        oldestKey = key;
        oldestCreatedAt = entry.createdAt;
      }
    }
    if (!oldestKey) return false;
    this.entries.delete(oldestKey);
    return true;
  }
}
