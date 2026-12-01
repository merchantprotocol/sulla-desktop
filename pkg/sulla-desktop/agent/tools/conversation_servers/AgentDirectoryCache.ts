// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import type { AgentDirectoryEntry, AgentDirectoryListing, AgentDmScope } from '../../../shared/conversationServerA2a';

type CachedRegistration = { entries: AgentDirectoryEntry[]; cachedAt: number };
type CachedOrgScopes = { scopes: AgentDmScope[]; cachedAt: number };

/**
 * Remembers which orgs/servers each directory registration is reachable in (one entry per scope)
 * and which orgs the caller belongs to, so a DM send can pick the sender registration without
 * re-listing every time. Entries expire; Cloud still re-checks recipient and scope on every send,
 * so a stale entry can only cause a clear refusal, never a misdelivery.
 */
export class AgentDirectoryCache {
  private readonly registrations = new Map<string, CachedRegistration>();
  private orgScopes: CachedOrgScopes | null = null;

  constructor(
    private readonly ttlMs = 5 * 60_000,
    private readonly now: () => number = Date.now,
  ) {}

  /** Merges a partial (one-scope) listing: each registration's entry for that scope is replaced. */
  remember(entries: readonly AgentDirectoryEntry[]): void {
    const cachedAt = this.now();
    for (const entry of entries) {
      if (!entry.registrationId || !entry.scopeId) continue;
      const current = this.liveEntries(entry.registrationId)
        .filter(existing => existing.scopeType !== entry.scopeType || existing.scopeId !== entry.scopeId);
      this.registrations.set(entry.registrationId, { entries: [...current, entry], cachedAt });
    }
  }

  /** Replaces the cache with a complete (every-scope) listing so removed agents and scopes stop resolving. */
  replaceAll(listing: AgentDirectoryListing): void {
    this.registrations.clear();
    this.remember(listing.agents);
    this.orgScopes = {
      scopes: listing.groups.filter(group => group.scopeType === 'org')
        .map(group => ({ scopeType: group.scopeType, scopeId: group.scopeId, scopeName: group.scopeName })),
      cachedAt: this.now(),
    };
  }

  /** Every scope the registration was listed in; empty when unknown or expired. */
  find(registrationId: string): AgentDirectoryEntry[] {
    return this.liveEntries(registrationId);
  }

  /** Orgs the caller belongs to (from the last complete listing), or null when unknown or expired. */
  callerOrgs(): AgentDmScope[] | null {
    if (!this.orgScopes || this.now() - this.orgScopes.cachedAt > this.ttlMs) return null;
    return this.orgScopes.scopes;
  }

  /** Orgs where this Desktop already has a live registration matching `isCaller`. */
  selfOrgIds(isCaller: (entry: AgentDirectoryEntry) => boolean): string[] {
    const orgIds: string[] = [];
    for (const registrationId of [...this.registrations.keys()]) {
      for (const entry of this.liveEntries(registrationId)) {
        if (entry.scopeType === 'org' && entry.isSelfDevice && isCaller(entry)) orgIds.push(entry.scopeId);
      }
    }
    return orgIds;
  }

  forget(registrationId: string): void {
    this.registrations.delete(registrationId);
  }

  private liveEntries(registrationId: string): AgentDirectoryEntry[] {
    const cached = this.registrations.get(registrationId);
    if (!cached) return [];
    if (this.now() - cached.cachedAt > this.ttlMs) {
      this.registrations.delete(registrationId);
      return [];
    }
    return cached.entries;
  }
}

/** One cache per main process, shared by every tool instance (tools are created per call). */
export const agentDirectoryCache = new AgentDirectoryCache();
