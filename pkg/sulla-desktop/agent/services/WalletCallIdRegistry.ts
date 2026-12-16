// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

/** Per-thread wallet tool-call ids, least recently used thread first. Holds ids only, never wallet data. */
export type WalletCallIdSnapshot = Array<[threadId: string, callIds: string[]]>;

/** Where the registry keeps its ids between runs. */
export interface WalletCallIdStore {
  /** Startup only: reads what earlier runs saved. Empty when nothing was saved. */
  loadSync(): WalletCallIdSnapshot;
  /** Replaces what is saved, atomically. */
  save(snapshot: WalletCallIdSnapshot): Promise<void>;
  /** Process-exit path only: synchronous so it completes before the process ends. */
  saveSync(snapshot: WalletCallIdSnapshot): void;
}

export interface WalletCallIdRegistryLogger {
  warn(message: string, ...args: unknown[]): void;
  error(message: string, ...args: unknown[]): void;
}

/**
 * Remembers which tool-call ids belong to crypto-wallet calls, per thread, so
 * a result logged later (even in a later run) is recognized as wallet data.
 *
 * One registry is shared by every wallet filter that must agree: the
 * Postgres transcript seal (spool and Postgres) and the training export.
 *
 * With a store, ids saved by earlier runs are loaded once, synchronously, at
 * startup, before any event is encoded, so the seal holds from a thread's
 * first event in every run, with or without Postgres. New ids are saved
 * asynchronously right after they are learned (the agent never waits on
 * disk) and synchronously at process exit. Without a store the registry is
 * in-memory only.
 */
export class WalletCallIdRegistry {
  private readonly callIdsByThread = new Map<string, Set<string>>();
  /**
   * Threads whose Postgres-saved ids were merged in this process. Bounded like
   * the ids and cleared when a thread's ids are evicted, so an evicted thread
   * is always restored from Postgres again before it is trusted.
   */
  private readonly restoredThreads = new Set<string>();
  private loaded = false;
  private dirty = false;
  private saving: Promise<void> | null = null;
  private saveFailing = false;

  constructor(
    private readonly store: WalletCallIdStore | null = null,
    private readonly logger: WalletCallIdRegistryLogger = console,
    private readonly maxThreads = 1000,
    private readonly maxCallIdsPerThread = 512,
  ) {}

  /** Loads the ids earlier runs saved. Call once, at startup, before any event is filtered. */
  load(): void {
    if (this.loaded || !this.store) return;
    this.loaded = true;
    let snapshot: WalletCallIdSnapshot;
    try {
      snapshot = this.store.loadSync();
    } catch (error) {
      // Postgres still holds each thread's ids; the transcript writer merges them in.
      this.logger.error(`[WalletCallIdRegistry] Could not load saved wallet call ids (${ this.errorName(error) })`);
      return;
    }
    for (const [threadId, callIds] of snapshot) this.setThread(threadId, [...callIds, ...this.ids(threadId)]);
  }

  has(threadId: string, callId: string): boolean {
    return this.callIdsByThread.get(threadId)?.has(callId) ?? false;
  }

  ids(threadId: string): string[] {
    return [...(this.callIdsByThread.get(threadId) ?? [])];
  }

  /** True until this thread's Postgres-saved ids were merged in (again, after an eviction). */
  needsRestore(threadId: string): boolean {
    return !this.restoredThreads.has(threadId);
  }

  /** Records that this thread's Postgres-saved ids are merged in. */
  markRestored(threadId: string): void {
    this.restoredThreads.delete(threadId);
    if (this.restoredThreads.size >= this.maxThreads) {
      const oldest = this.restoredThreads.values().next().value;
      if (oldest !== undefined) this.restoredThreads.delete(oldest);
    }
    this.restoredThreads.add(threadId);
  }

  remember(threadId: string, callId: string): void {
    let ids = this.callIdsByThread.get(threadId);
    if (!ids) {
      this.evictOldestThreadIfFull();
      ids = new Set<string>();
      this.callIdsByThread.set(threadId, ids);
    } else {
      this.callIdsByThread.delete(threadId);
      this.callIdsByThread.set(threadId, ids);
    }
    if (ids.size >= this.maxCallIdsPerThread && !ids.has(callId)) {
      const oldestId = ids.values().next().value;
      if (oldestId) ids.delete(oldestId);
    }
    ids.add(callId);
    this.changed();
  }

  /** Sets a thread's ids to exactly these (the legacy importer restores per file this way). */
  replace(threadId: string, callIds: readonly string[]): void {
    this.callIdsByThread.delete(threadId);
    if (callIds.length > 0) this.setThread(threadId, callIds);
    this.changed();
  }

  /** Adds ids from another source (Postgres) without forgetting ids already known. */
  merge(threadId: string, callIds: readonly string[]): void {
    if (callIds.length === 0) return;
    const current = this.ids(threadId);
    const merged = [...new Set([...callIds, ...current])];
    if (merged.length === current.length) return;
    this.setThread(threadId, merged);
    this.changed();
  }

  /** Process exit: saves ids not yet on disk, synchronously. */
  flushSyncOnExit(): void {
    if (!this.store || (!this.dirty && !this.saving)) return;
    try {
      this.store.saveSync(this.snapshot());
      this.dirty = false;
    } catch (error) {
      this.logger.error(`[WalletCallIdRegistry] Could not save wallet call ids at exit (${ this.errorName(error) })`);
    }
  }

  private setThread(threadId: string, callIds: readonly string[]): void {
    this.callIdsByThread.delete(threadId);
    this.evictOldestThreadIfFull();
    this.callIdsByThread.set(threadId, new Set(callIds.slice(-this.maxCallIdsPerThread)));
  }

  private evictOldestThreadIfFull(): void {
    if (this.callIdsByThread.size < this.maxThreads) return;
    const oldestThread = this.callIdsByThread.keys().next().value;
    if (oldestThread === undefined) return;
    this.callIdsByThread.delete(oldestThread);
    // Its ids are gone from memory; the next insert must restore them from Postgres.
    this.restoredThreads.delete(oldestThread);
  }

  /** Schedules a save off the caller's stack; saves coalesce while one is running. */
  private changed(): void {
    if (!this.store) return;
    this.dirty = true;
    this.saving ??= Promise.resolve().then(() => this.saveWhileDirty());
  }

  private async saveWhileDirty(): Promise<void> {
    try {
      while (this.dirty && this.store) {
        this.dirty = false;
        try {
          await this.store.save(this.snapshot());
          if (this.saveFailing) {
            this.saveFailing = false;
            this.logger.warn('[WalletCallIdRegistry] Saving wallet call ids works again');
          }
        } catch (error) {
          // Keep the ids in memory; the next change (or exit) tries again.
          this.dirty = true;
          if (!this.saveFailing) {
            this.saveFailing = true;
            this.logger.error(`[WalletCallIdRegistry] Could not save wallet call ids (${ this.errorName(error) })`);
          }
          return;
        }
      }
    } finally {
      this.saving = null;
    }
  }

  private snapshot(): WalletCallIdSnapshot {
    return [...this.callIdsByThread].map(([threadId, ids]) => [threadId, [...ids]]);
  }

  private errorName(error: unknown): string {
    return error instanceof Error ? error.name : 'UnknownError';
  }
}
