// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import type { ConversationServerCategory } from '../../../shared/conversationServerProfileContract';

/** Neutral banner/icon tone index; picked from the server id, never from fixture colours. */
export type DiscoveryTone = 0 | 1 | 2 | 3 | 4 | 5;

/** One tag pill on a Discover card, in the mockup's order: agent policy, public a2a, category. */
export interface DiscoveryCardTag {
  /** `agent` = the mockup's .pill.agent, `a2a` = .pill.acc with the eye icon, `category` = .pill.idle. */
  readonly kind: 'agent' | 'a2a' | 'category';
  readonly label: string;
}

/** The Discover sidebar filter: Featured (every listed server) or one Cloud category. */
export type DiscoveryCategoryFilter = 'featured' | ConversationServerCategory;

/** One row of the Discover sidebar's category list. */
export interface DiscoveryCategoryItem {
  readonly key: DiscoveryCategoryFilter;
  readonly label: string;
  /** The mockup's row glyph: compass for Featured, link for Agents and a2a, # for the rest. */
  readonly icon: 'compass' | 'link' | 'hash';
  readonly selected: boolean;
}

/** One real, listed public server as the Discover grid shows it. */
export interface DiscoveryServerCard {
  readonly id: string;
  readonly name: string;
  readonly initials: string;
  readonly tone: DiscoveryTone;
  readonly joined: boolean;
  /** Staff-designated by Sulla (Cloud's official registry). Drives the Official section and verified badge. */
  readonly official: boolean;
  /** Current, unexpired weekly popularity rank, or null. */
  readonly popularityRank: number | null;
  /** "4,812 members" from Cloud's real member count, or null when Cloud sent none; the card draws no count row then. */
  readonly memberCountLabel: string | null;
  /** "312 online", only when Cloud's presence answered for this server; null draws no online text (never a fake 0). */
  readonly onlineCountLabel: string | null;
  /** Owner-written description, or null on servers without one (older Cloud or legacy rows). */
  readonly description: string | null;
  readonly category: ConversationServerCategory | null;
  readonly tags: readonly DiscoveryCardTag[];
}

/** One Discover section as the grid draws it. Sections with no cards are never produced. */
export interface DiscoverySectionGroup {
  readonly key: 'official' | 'popular' | 'others';
  readonly title: string;
  readonly note: string;
  readonly cards: readonly DiscoveryServerCard[];
}

/** The mockup's Discover sections, already filtered by the search query. */
export interface DiscoverySections {
  readonly official: readonly DiscoveryServerCard[];
  readonly popular: readonly DiscoveryServerCard[];
  /** Listed servers that are neither official nor currently ranked; still joinable. */
  readonly others: readonly DiscoveryServerCard[];
  /** Total cards across sections after filtering. */
  readonly matched: number;
}

export type DiscoveryLoadState = 'loading' | 'ready' | 'error';

/** Props for ConversationServerDiscovery.vue. Everything is real data supplied by the wiring layer. */
export interface ConversationServerDiscoveryProps {
  readonly state: DiscoveryLoadState;
  readonly sections: DiscoverySections;
  /** The sections to draw, in order; an empty Official or Popular this week is left out, as in the mockup. */
  readonly groups: readonly DiscoverySectionGroup[];
  /** Up to six real listed servers for the hero tiles; empty hides the tiles. */
  readonly heroTiles: readonly DiscoveryServerCard[];
  readonly query: string;
  /** The sidebar's selected category; anything but Featured narrows every section to that category. */
  readonly category: DiscoveryCategoryFilter;
  /** Server id whose Join request is in flight; disables every Join button. */
  readonly pendingServerId: string | null;
  readonly inviteBusy: boolean;
  /** Status text for join/load feedback (role=status); empty hides it. */
  readonly message: string;
  /** Status text under the invite box; empty hides it. */
  readonly inviteMessage: string;
}

export interface ConversationServerDiscoveryEmits {
  (event: 'update:query', query: string): void;
  (event: 'join', serverId: string): void;
  (event: 'open', serverId: string): void;
  /** Raw pasted link or code; the wiring layer parses it with ConversationInviteTokenParser. */
  (event: 'redeem-invite', input: string): void;
  (event: 'retry'): void;
}
