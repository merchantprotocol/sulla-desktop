// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import { ConversationMemberCountLabel } from './ConversationMemberCountLabel';
import { DiscoveryCardProfileMapper } from './DiscoveryCardProfileMapper';
import type {
  DiscoveryCategoryFilter, DiscoverySectionGroup, DiscoverySections, DiscoveryServerCard, DiscoveryTone,
} from './components/ConversationServerDiscovery.types';

type Clock = () => number;

/**
 * Holds the listed public servers Cloud returned for Discover and turns them
 * into the mockup's sections. Untrusted rows are validated here: only public,
 * org-less, listed servers with a known membership state survive. Official
 * comes only from Cloud's staff registry; Popular only from an unexpired rank. The sidebar's category
 * narrows every section locally; Featured keeps every listed server.
 */
export class DiscoveryDirectoryModel {
  private static readonly HERO_TILES = 6;
  private static readonly TONES = 6;
  private cards: DiscoveryServerCard[] = [];

  constructor(
    private readonly now: Clock = () => Date.now(),
    private readonly memberCounts: ConversationMemberCountLabel = new ConversationMemberCountLabel(),
    private readonly profiles: DiscoveryCardProfileMapper = new DiscoveryCardProfileMapper(),
  ) {}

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

  sections(query = '', category: DiscoveryCategoryFilter = 'featured'): DiscoverySections {
    const matches = this.filter(query, category);
    const official = matches.filter(card => card.official);
    const popular = matches
      .filter(card => !card.official && card.popularityRank !== null)
      .sort((a, b) => (a.popularityRank as number) - (b.popularityRank as number) || a.name.localeCompare(b.name));
    const others = matches.filter(card => !card.official && card.popularityRank === null);
    return { official, popular, others, matched: matches.length };
  }

  /**
   * The sections the grid draws, in the mockup's order. The mockup never draws an empty section, so an
   * Official or Popular this week with no cards is left out; listed servers with neither flag keep the
   * build-only "All public servers" section (NOT-COVERED #15).
   */
  groups(query = '', category: DiscoveryCategoryFilter = 'featured'): DiscoverySectionGroup[] {
    const { official, popular, others } = this.sections(query, category);
    const all: DiscoverySectionGroup[] = [
      { key: 'official', title: 'Official', note: 'Run by the Sulla team', cards: official },
      { key: 'popular', title: 'Popular this week', note: this.serverCount(popular.length), cards: popular },
      { key: 'others', title: 'All public servers', note: this.serverCount(others.length), cards: others },
    ];
    return all.filter(group => group.cards.length > 0);
  }

  heroTiles(): DiscoveryServerCard[] {
    const { official, popular, others } = this.sections();
    return [...official, ...popular, ...others].slice(0, DiscoveryDirectoryModel.HERO_TILES);
  }

  get size(): number {
    return this.cards.length;
  }

  /** Search matches the name or description; a category keeps only servers Cloud filed under it. */
  private filter(query: string, category: DiscoveryCategoryFilter): DiscoveryServerCard[] {
    const needle = query.trim().replace(/\s+/g, ' ').toLowerCase();
    return this.cards.filter(card => (category === 'featured' || card.category === category)
      && (!needle || card.name.toLowerCase().includes(needle) || (card.description ?? '').toLowerCase().includes(needle)));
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
      memberCountLabel: this.memberCountLabel(value.memberCount),
      ...this.profiles.map(value),
    };
  }

  /** Only a real, positive whole number from Cloud gets a count row; anything else draws none (no placeholder). */
  private memberCountLabel(value: unknown): string | null {
    return typeof value === 'number' && Number.isSafeInteger(value) ? this.memberCounts.format(value) : null;
  }

  private serverCount(count: number): string {
    return `${ count } ${ count === 1 ? 'server' : 'servers' }`;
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
