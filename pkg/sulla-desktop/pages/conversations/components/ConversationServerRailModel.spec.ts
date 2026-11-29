// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import { describe, expect, it } from 'vitest';
import { ConversationServerRailModel } from './ConversationServerRailModel';

describe('ConversationServerRailModel', () => {
  // risk: real server identity and unread/mention accuracy
  it('derives initials from real names and prefers a real mention count for the badge', () => {
    const tiles = new ConversationServerRailModel([
      { id: 'public-1', name: 'Sulla Community', unreadCount: 8, mentionCount: 2 },
      { id: 'org-1', name: '  Northwind   Labs ', unreadCount: 1, mentionCount: 0 },
    ]).tiles('org-1');

    expect(tiles.map(tile => [tile.initials, tile.selected, tile.unread, tile.badgeCount])).toEqual([
      ['SC', false, true, 2],
      ['NL', true, true, 1],
    ]);
  });

  // risk: do not invent markers when no real notification data exists
  it('keeps quiet servers badge-free', () => {
    const [tile] = new ConversationServerRailModel([{ id: 'public-1', name: 'Community' }]).tiles('home');

    expect(tile?.badgeCount).toBeNull();
    expect(tile?.unread).toBe(false);
  });
});
