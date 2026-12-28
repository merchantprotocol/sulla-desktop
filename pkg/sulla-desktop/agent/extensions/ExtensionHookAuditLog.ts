// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import type { HookAuditEvent } from './HookRegistry';

/** Durable home of the bounded extension-hook audit trail. */
export interface ExtensionHookAuditStorage {
  read(): Promise<HookAuditEvent[]>;
  write(events: HookAuditEvent[]): Promise<void>;
}

/** Keeps the audit trail in the `extensionHookAuditEvents` setting, where the permissions UI reads it. */
export class SettingsExtensionHookAuditStorage implements ExtensionHookAuditStorage {
  private static readonly property = 'extensionHookAuditEvents';

  async read(): Promise<HookAuditEvent[]> {
    const { SullaSettingsModel } = await import('../database/models/SullaSettingsModel');
    const events = await SullaSettingsModel.get(SettingsExtensionHookAuditStorage.property, []);

    return Array.isArray(events) ? events : [];
  }

  async write(events: HookAuditEvent[]): Promise<void> {
    const { SullaSettingsModel } = await import('../database/models/SullaSettingsModel');
    await SullaSettingsModel.set(SettingsExtensionHookAuditStorage.property, events, 'json');
  }
}

export interface ExtensionHookAuditLogOptions {
  /** Last N events kept durably. */
  limit?: number;
  /** Batching delay between the first unpersisted event and its write. */
  flushDelayMs?: number;
  /** A routine event identical to one persisted within this window is delivered live and folded into it, not persisted again. */
  repeatWindowMs?: number;
  now?: () => number;
}

/** A durable trail entry; identical routine events folded into it carry their volume here. */
export interface PersistedHookAuditEvent extends HookAuditEvent {
  /** Identical events folded into this one since it was kept. */
  repeatCount?: number;
  /** Timestamp of the latest folded repeat. */
  lastAt?: number;
}

/** One event chosen for the durable trail, plus the repeats folded into it that are not written yet. */
interface KeptHookAuditEvent {
  key: string;
  event: HookAuditEvent;
  /** Set only once the write holding this event succeeded; the repeat window starts here. */
  persistedAt?: number;
  unflushedRepeats: number;
  lastAt?: number;
}

/**
 * Batches hook audit events into the durable trail without rewriting it on every hook call.
 *
 * Every hook invocation emits an event, so with a registered-but-ungranted hook each tool
 * or model call produced an identical `permission_denied` event, and the trail's settings
 * row (read + rewrite of up to 500 events) was rewritten every second while agents ran.
 * Live listeners still receive every event. Only routine outcomes (`ok`, `permission_denied`)
 * are folded: an identical one (same extension, hook, outcome and detail) arriving while the
 * kept event is queued or within the repeat window after it was written is not persisted
 * again; it bumps the kept event's `repeatCount`/`lastAt`, which ride along with the next
 * write. Every other outcome is persisted each time. A failed write forgets its events'
 * keys, so the next occurrence is queued again instead of being suppressed.
 */
export class ExtensionHookAuditLog {
  private static readonly foldedOutcomes: ReadonlySet<HookAuditEvent['outcome']> = new Set(['ok', 'permission_denied']);
  private readonly listeners = new Set<(event: HookAuditEvent) => void>();
  private readonly kept = new Map<string, KeptHookAuditEvent>();
  private readonly unflushed = new Set<KeptHookAuditEvent>();
  private pending: KeptHookAuditEvent[] = [];
  private timer: ReturnType<typeof setTimeout> | undefined;
  private writeChain: Promise<void> = Promise.resolve();
  private readonly limit: number;
  private readonly flushDelayMs: number;
  private readonly repeatWindowMs: number;
  private readonly now: () => number;

  constructor(private readonly storage: ExtensionHookAuditStorage, options: ExtensionHookAuditLogOptions = {}) {
    this.limit = options.limit ?? 500;
    this.flushDelayMs = options.flushDelayMs ?? 1_000;
    this.repeatWindowMs = options.repeatWindowMs ?? 60_000;
    this.now = options.now ?? Date.now;
  }

  subscribe(listener: (event: HookAuditEvent) => void): () => void {
    this.listeners.add(listener);

    return () => { this.listeners.delete(listener) };
  }

  record(event: HookAuditEvent): void {
    for (const listener of this.listeners) {
      try { listener(event) } catch { /* listeners never affect hooks */ }
    }
    const key = this.keyOf(event);
    const folds = ExtensionHookAuditLog.foldedOutcomes.has(event.outcome);
    if (folds && this.foldRepeat(key, event)) return;
    const entry: KeptHookAuditEvent = { key, event, unflushedRepeats: 0 };
    if (folds) {
      // A stale kept event's unwritten repeats stay in `unflushed` and still reach storage.
      this.kept.set(key, entry);
      this.pruneKept();
    }
    this.pending.push(entry);
    if (this.timer) return;
    this.timer = setTimeout(() => this.flush(), this.flushDelayMs);
  }

  async list(): Promise<HookAuditEvent[]> {
    return await this.storage.read();
  }

  private keyOf(event: HookAuditEvent): string {
    return JSON.stringify([event.extensionId, event.hook, event.outcome, event.detail ?? null]);
  }

  private foldRepeat(key: string, event: HookAuditEvent): boolean {
    const kept = this.kept.get(key);
    if (!kept) return false;
    if (kept.persistedAt !== undefined && this.now() - kept.persistedAt >= this.repeatWindowMs) return false;
    kept.unflushedRepeats += 1;
    kept.lastAt = event.timestamp;
    this.unflushed.delete(kept);
    this.unflushed.add(kept);
    // Bounded: the oldest unwritten tallies go first.
    while (this.unflushed.size > this.limit) {
      const [oldest] = this.unflushed;
      oldest.unflushedRepeats = 0;
      this.unflushed.delete(oldest);
    }

    return true;
  }

  /** Keys only matter inside the window; drop stale written ones so the map stays bounded. */
  private pruneKept(): void {
    if (this.kept.size <= this.limit) return;
    const now = this.now();
    for (const [key, entry] of this.kept) {
      if (entry.persistedAt !== undefined && now - entry.persistedAt >= this.repeatWindowMs) this.kept.delete(key);
    }
  }

  private flush(): void {
    this.timer = undefined;
    const batch = this.pending.splice(0);
    if (batch.length === 0) return;
    this.writeChain = this.writeChain
      .then(() => this.persist(batch))
      .catch(error => console.warn('[ExtensionHookAudit] Could not persist events', error));
  }

  private async persist(batch: KeptHookAuditEvent[]): Promise<void> {
    const inBatch = new Set(batch);
    // Tallies for events in this batch or already written; a kept event still queued for a later batch waits for it.
    const folded = [...this.unflushed]
      .filter(entry => inBatch.has(entry) || entry.persistedAt !== undefined)
      .map(entry => ({ entry, count: entry.unflushedRepeats, lastAt: entry.lastAt }));
    const foldedFor = new Map(folded.map(fold => [fold.entry, fold]));
    try {
      const current = [...await this.storage.read()] as PersistedHookAuditEvent[];
      for (const fold of folded) {
        if (inBatch.has(fold.entry)) continue;
        const index = this.storedIndexOf(current, fold.entry);
        if (index < 0) continue; // the kept event already rolled off the trail
        const stored = current[index];
        current[index] = { ...stored, repeatCount: (stored.repeatCount ?? 0) + fold.count, lastAt: fold.lastAt };
      }
      const written: PersistedHookAuditEvent[] = batch.map(entry => {
        const fold = foldedFor.get(entry);

        return fold && fold.count > 0 ? { ...entry.event, repeatCount: fold.count, lastAt: fold.lastAt } : entry.event;
      });
      await this.storage.write([...current, ...written].slice(-this.limit));
    } catch (error) {
      // Nothing from this batch reached storage: forget its keys so the next occurrence is queued again.
      for (const entry of batch) {
        this.unflushed.delete(entry);
        if (this.kept.get(entry.key) === entry) this.kept.delete(entry.key);
      }
      throw error;
    }
    const persistedAt = this.now();
    for (const entry of batch) entry.persistedAt = persistedAt;
    for (const { entry, count } of folded) {
      entry.unflushedRepeats = Math.max(0, entry.unflushedRepeats - count);
      if (entry.unflushedRepeats === 0) this.unflushed.delete(entry);
    }
  }

  private storedIndexOf(current: PersistedHookAuditEvent[], entry: KeptHookAuditEvent): number {
    for (let index = current.length - 1; index >= 0; index -= 1) {
      const stored = current[index];
      if (stored.timestamp === entry.event.timestamp && this.keyOf(stored) === entry.key) return index;
    }

    return -1;
  }
}
