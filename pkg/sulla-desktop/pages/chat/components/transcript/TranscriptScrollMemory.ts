// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

export const TRANSCRIPT_SCROLL_MEMORY_KEY = 'chat:transcript-scroll-memory';

export interface TranscriptScrollPosition {
  anchorMessageId: string;
  offset: number;
}

export interface TranscriptScrollMemoryStorage {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
}

/**
 * Small per-thread scroll snapshots that survive Transcript and ChatPage remounts,
 * and a released (destroyed) chat tab view when backed by localStorage.
 * Keeps at most `maxThreads` entries so the store cannot grow without bound.
 */
export class TranscriptScrollMemory {
  private static readonly INDEX_KEY = 'sulla:transcript-scroll:index';
  private readonly positions = new Map<string, TranscriptScrollPosition>();

  constructor(
    private readonly storage?: TranscriptScrollMemoryStorage,
    private readonly maxThreads = 200,
  ) {}

  save(threadId: string, position: TranscriptScrollPosition): void {
    if (!threadId || !position.anchorMessageId || !Number.isFinite(position.offset)) return;
    const normalized = { anchorMessageId: position.anchorMessageId, offset: position.offset };
    this.positions.set(threadId, normalized);
    try {
      this.storage?.setItem(this.storageKey(threadId), JSON.stringify(normalized));
      this.touchIndex(threadId);
    } catch {
      // A denied or full session store must not break chat navigation.
    }
  }

  get(threadId: string): TranscriptScrollPosition | undefined {
    if (!threadId) return undefined;
    const inMemory = this.positions.get(threadId);
    if (inMemory) return { ...inMemory };
    let raw: string | null = null;
    try { raw = this.storage?.getItem(this.storageKey(threadId)) ?? null; } catch { return undefined; }
    if (!raw) return undefined;
    try {
      const value = JSON.parse(raw) as Partial<TranscriptScrollPosition>;
      if (typeof value.anchorMessageId !== 'string' || !value.anchorMessageId || !Number.isFinite(value.offset)) return undefined;
      const position = { anchorMessageId: value.anchorMessageId, offset: value.offset as number };
      this.positions.set(threadId, position);
      return { ...position };
    } catch {
      return undefined;
    }
  }

  /** Remove an anchor that cannot be restored so it does not trigger full-history paging next open. */
  forget(threadId: string): void {
    if (!threadId) return;
    this.positions.delete(threadId);
    try { this.storage?.removeItem(this.storageKey(threadId)); } catch { /* Storage is best-effort. */ }
    if (!this.storage) return;
    try {
      const parsed = JSON.parse(this.storage.getItem(TranscriptScrollMemory.INDEX_KEY) ?? '[]');
      if (!Array.isArray(parsed)) return;
      const index = parsed.filter((id): id is string => typeof id === 'string' && id !== threadId);
      if (index.length !== parsed.length) {
        this.storage.setItem(TranscriptScrollMemory.INDEX_KEY, JSON.stringify(index));
      }
    } catch {
      // A denied or full session store must not break chat navigation.
    }
  }

  /** Most-recent-last list of stored thread ids; evicts the oldest past the cap. */
  private touchIndex(threadId: string): void {
    if (!this.storage) return;
    let index: string[] = [];
    try {
      const parsed = JSON.parse(this.storage.getItem(TranscriptScrollMemory.INDEX_KEY) ?? '[]');
      if (Array.isArray(parsed)) index = parsed.filter((id): id is string => typeof id === 'string');
    } catch {
      index = [];
    }
    index = index.filter(id => id !== threadId);
    index.push(threadId);
    while (index.length > this.maxThreads) {
      const evicted = index.shift();
      if (evicted) {
        this.storage.removeItem(this.storageKey(evicted));
        this.positions.delete(evicted);
      }
    }
    this.storage.setItem(TranscriptScrollMemory.INDEX_KEY, JSON.stringify(index));
  }

  private storageKey(threadId: string): string {
    return `sulla:transcript-scroll:${encodeURIComponent(threadId)}`;
  }
}
