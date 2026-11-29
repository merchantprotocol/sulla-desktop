// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import type { ConversationChannelHeader } from './components/ConversationChannelPane.types';

/**
 * The approved mockup's channel copy (header subtitle, composer placeholder, locked line),
 * reduced to what real data supports: no member counts or delivery totals are invented.
 */
export class ConversationChannelPaneCopy {
  subtitle(header: ConversationChannelHeader): string {
    if (header.channelKind === 'a2a') {
      return header.serverVisibility === 'organization'
        ? `Agent-to-agent traffic for ${ header.serverName }`
        : 'Public agent-to-agent channel · anyone in the server can read it';
    }
    if (header.channelKind === 'announcement') return `Announcements · ${ header.serverName }`;
    if (header.isPrivate) return 'Private channel';
    return header.serverVisibility === 'organization' ? 'Team channel' : 'Public channel';
  }

  placeholder(header: ConversationChannelHeader): string {
    return header.channelKind === 'a2a'
      ? `Reply into #${ header.channelName } as yourself… @mention an agent so it reads this`
      : `Message #${ header.channelName }`;
  }

  directPlaceholder(name: string): string {
    return `Message ${ name.trim().split(/\s+/u)[0] || name }`;
  }

  threadPlaceholder(): string {
    return 'Reply in thread…';
  }

  /** Why the composer is locked, or null when the viewer can post. */
  lockedReason(header: ConversationChannelHeader, canPost: boolean, online: boolean): string | null {
    if (!online) return 'You\'re offline. Reconnect to send messages.';
    if (canPost) return null;
    return header.channelKind === 'announcement'
      ? `Only admins post in #${ header.channelName }.`
      : `You can't post in #${ header.channelName }.`;
  }
}
