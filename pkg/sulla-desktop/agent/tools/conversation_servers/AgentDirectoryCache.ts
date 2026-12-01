// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import type { AgentDirectoryEntry } from '../../../shared/conversationServerA2a';

type CachedDirectoryEntry = { entry: AgentDirectoryEntry; cachedAt: number };

/**
 * Remembers which org each directory registration belongs to so a DM send can find the
 * recipient's org without re-listing every time. Entries expire; Cloud still re-checks the
 * recipient on every send, so a stale entry can only cause a clear refusal, never a misdelivery.
 */
export class AgentDirectoryCache {
  private readonly entries = new Map<string, CachedDirectoryEntry>();

  constructor(
    private readonly ttlMs = 5 * 60_000,
    private readonly now: () => number = Date.now,
  ) {}

  remember(entries: readonly AgentDirectoryEntry[]): void {
    const cachedAt = this.now();
    for (const entry of entries) {
      if (entry.registrationId && entry.orgId) this.entries.set(entry.registrationId, { entry, cachedAt });
    }
  }

  /** Replaces the cache with a complete (all-org) listing so removed agents stop resolving. */
  replaceAll(entries: readonly AgentDirectoryEntry[]): void {
    this.entries.clear();
    this.remember(entries);
  }

  find(registrationId: string): AgentDirectoryEntry | null {
    const cached = this.entries.get(registrationId);
    if (!cached) return null;
    if (this.now() - cached.cachedAt > this.ttlMs) {
      this.entries.delete(registrationId);
      return null;
    }
    return cached.entry;
  }

  forget(registrationId: string): void {
    this.entries.delete(registrationId);
  }
}

/** One cache per main process, shared by every tool instance (tools are created per call). */
export const agentDirectoryCache = new AgentDirectoryCache();
