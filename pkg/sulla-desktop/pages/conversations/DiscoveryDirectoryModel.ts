// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import type { DiscoverySections, DiscoveryServerCard, DiscoveryTone } from './components/ConversationServerDiscovery.types';

type Clock = () => number;

/**
 * Holds the listed public servers Cloud returned for Discover and turns them
 * into the mockup's sections. Untrusted rows are validated here: only public,
 * org-less, listed servers with a known membership state survive. Official
 * comes only from Cloud's staff registry; Popular only from an unexpired rank.
 */
export class DiscoveryDirectoryModel {
  private static readonly HERO_TILES = 6;
  private static readonly TONES = 6;
  private cards: DiscoveryServerCard[] = [];

  constructor(private readonly now: Clock = () => Date.now()) {}

  /** Replaces the directory with a fresh Cloud response. */
  load(rows: unknown): void {
    const seen = new Set<string>();
    const cards: DiscoveryServerCard[] = [];
    for (const row of Array.isArray(rows) ? rows : []) {
      const card = this.toCard(row);
      if (!card || seen.has(card.id)) continue;
      seen.add(card.id);
      cards.push(card);
    }
    this.cards = cards;
  }

  /** Records a confirmed membership so the card flips to Joined/Open without a refetch. */
  markJoined(serverId: string): boolean {
    const index = this.cards.findIndex(card => card.id === serverId);
    if (index < 0 || this.cards[index].joined) return false;
    this.cards = this.cards.map((card, i) => i === index ? { ...card, joined: true } : card);
    return true;
  }

  /** True only for a listed server the user has not joined yet. */
  canJoin(serverId: string): boolean {
    return this.cards.some(card => card.id === serverId && !card.joined);
  }

  sections(query = ''): DiscoverySections {
    const matches = this.filter(query);
    const official = matches.filter(card => card.official);
    const popular = matches
      .filter(card => !card.official && card.popularityRank !== null)
      .sort((a, b) => (a.popularityRank as number) - (b.popularityRank as number) || a.name.localeCompare(b.name));
    const others = matches.filter(card => !card.official && card.popularityRank === null);
    return { official, popular, others, matched: matches.length };
  }

  heroTiles(): DiscoveryServerCard[] {
    const { official, popular, others } = this.sections();
    return [...official, ...popular, ...others].slice(0, DiscoveryDirectoryModel.HERO_TILES);
  }

  get size(): number {
    return this.cards.length;
  }

  private filter(query: string): DiscoveryServerCard[] {
    const needle = query.trim().replace(/\s+/g, ' ').toLowerCase();
    if (!needle) return [...this.cards];
    return this.cards.filter(card => card.name.toLowerCase().includes(needle));
  }

  private toCard(row: unknown): DiscoveryServerCard | null {
    if (!row || typeof row !== 'object' || Array.isArray(row)) return null;
    const value = row as Record<string, unknown>;
    const id = typeof value.id === 'string' ? value.id.trim() : '';
    const name = typeof value.name === 'string' ? value.name.trim().replace(/\s+/g, ' ') : '';
    if (!id || !name || value.visibility !== 'public' || value.orgId) return null;
    if (value.discovery !== 'listed' || typeof value.joined !== 'boolean') return null;
    const metadata = value.discoverMetadata && typeof value.discoverMetadata === 'object' ? value.discoverMetadata as Record<string, unknown> : {};
    return {
      id,
      name,
      initials: this.initials(name),
      tone: this.tone(id),
      joined: value.joined === true,
      official: metadata.official === true,
      popularityRank: this.popularityRank(metadata.popularity),
    };
  }

  private popularityRank(value: unknown): number | null {
    if (!value || typeof value !== 'object') return null;
    const { rank, expiresAt } = value as Record<string, unknown>;
    if (typeof rank !== 'number' || !Number.isSafeInteger(rank) || rank < 1) return null;
    if (typeof expiresAt !== 'number' || !Number.isSafeInteger(expiresAt) || expiresAt * 1000 <= this.now()) return null;
    return rank;
  }

  private initials(name: string): string {
    const words = name.split(' ').filter(Boolean);
    const letters = words.length > 1
      ? words.slice(0, 2).map(word => Array.from(word)[0])
      : Array.from(words[0] ?? '').slice(0, 2);
    return letters.join('').toUpperCase() || '?';
  }

  private tone(id: string): DiscoveryTone {
    let hash = 0;
    for (const char of id) hash = (hash * 31 + (char.codePointAt(0) ?? 0)) >>> 0;
    return (hash % DiscoveryDirectoryModel.TONES) as DiscoveryTone;
  }
}
