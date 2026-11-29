// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import type { ConversationRailServerTileViewModel, ConversationRailServerViewModel } from './ConversationServerRail.types';

/** Projects real server records into muted initials tiles and real unread/mention indicators. */
export class ConversationServerRailModel {
  constructor(private readonly servers: readonly ConversationRailServerViewModel[]) {}

  tiles(activeDestinationId: string): ConversationRailServerTileViewModel[] {
    return this.servers.map(server => {
      const mentionCount = server.mentionCount ?? 0;
      const unreadCount = server.unreadCount ?? 0;
      const unread = unreadCount > 0 && mentionCount === 0;
      return {
        ...server,
        initials: this.initials(server.name),
        selected: activeDestinationId === server.id,
        unread,
        badgeCount: mentionCount > 0 ? mentionCount : null,
      };
    });
  }

  private initials(name: string): string {
    return name.trim().split(/\s+/).filter(Boolean).slice(0, 2).map(part => Array.from(part)[0] ?? '').join('').toUpperCase();
  }
}
