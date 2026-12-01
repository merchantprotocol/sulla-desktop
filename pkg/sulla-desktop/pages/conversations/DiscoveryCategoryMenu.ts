// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import {
  CONVERSATION_SERVER_CATEGORIES,
  CONVERSATION_SERVER_CATEGORY_LABELS,
  ConversationServerProfileRules,
} from '../../shared/conversationServerProfileContract';
import type { DiscoveryCategoryFilter, DiscoveryCategoryItem } from './components/ConversationServerDiscovery.types';

/**
 * The approved Discover sidebar's category list (discoverSidebar): Featured, then Cloud's six categories
 * with the mockup's labels. Featured shows every listed server; there is no separate curated list yet.
 */
export class DiscoveryCategoryMenu {
  constructor(private readonly rules: ConversationServerProfileRules = new ConversationServerProfileRules()) {}

  items(selected: DiscoveryCategoryFilter): DiscoveryCategoryItem[] {
    return [
      { key: 'featured', label: 'Featured', icon: 'compass', selected: selected === 'featured' },
      ...CONVERSATION_SERVER_CATEGORIES.map(category => ({
        key:      category,
        label:    CONVERSATION_SERVER_CATEGORY_LABELS[category],
        icon:     category === 'agents_a2a' ? 'link' as const : 'hash' as const,
        selected: selected === category,
      })),
    ];
  }

  /** An unknown key from the view falls back to Featured rather than an empty, unexplained grid. */
  normalize(value: unknown): DiscoveryCategoryFilter {
    return this.rules.isCategory(value) ? value : 'featured';
  }
}
