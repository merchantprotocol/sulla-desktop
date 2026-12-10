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
}

/** Small per-thread scroll snapshots that survive Transcript and ChatPage remounts. */
export class TranscriptScrollMemory {
  private readonly positions = new Map<string, TranscriptScrollPosition>();

  constructor(private readonly storage?: TranscriptScrollMemoryStorage) {}

  save(threadId: string, position: TranscriptScrollPosition): void {
    if (!threadId || !position.anchorMessageId || !Number.isFinite(position.offset)) return;
    const normalized = { anchorMessageId: position.anchorMessageId, offset: position.offset };
    this.positions.set(threadId, normalized);
    try {
      this.storage?.setItem(this.storageKey(threadId), JSON.stringify(normalized));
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

  private storageKey(threadId: string): string {
    return `sulla:transcript-scroll:${encodeURIComponent(threadId)}`;
  }
}
