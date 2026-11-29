// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import { describe, expect, it } from 'vitest';
import { ConversationChannelSidebarModel } from './ConversationChannelSidebarModel';
import type { ConversationChannelSidebarChannelViewModel } from './ConversationChannelSidebar.types';

describe('ConversationChannelSidebarModel', () => {
  // risk: channel navigation and category mapping
  it('groups real channels by API kind under the selected mockup category labels and preserves source order within each group', () => {
    const channels: ConversationChannelSidebarChannelViewModel[] = [
      { id: 'general', name: 'general', kind: 'text', isPrivate: false },
      { id: 'announcement', name: 'announcements', kind: 'announcement', isPrivate: false },
      { id: 'private', name: 'leadership', kind: 'text', isPrivate: true },
      { id: 'agents', name: 'agents-a2a', kind: 'a2a', isPrivate: false },
    ];

    const groups = new ConversationChannelSidebarModel(channels).groups();

    expect(groups.map(group => [group.label, group.channels.map(channel => channel.id)])).toEqual([
      ['Start here', ['announcement']],
      ['Channels', ['general', 'private']],
      ['Agents', ['agents']],
    ]);
  });

  // risk: empty states must not show fixture categories
  it('omits empty kinds rather than rendering fixture or placeholder rows', () => {
    const groups = new ConversationChannelSidebarModel([
      { id: 'one', name: 'one', kind: 'text', isPrivate: false },
    ]).groups();

    expect(groups.map(group => group.label)).toEqual(['Channels']);
    expect(groups[0]?.channels.map(channel => channel.id)).toEqual(['one']);
    expect(new ConversationChannelSidebarModel([]).groups()).toEqual([]);
  });
});
