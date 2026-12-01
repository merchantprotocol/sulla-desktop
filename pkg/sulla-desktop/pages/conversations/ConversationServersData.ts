// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import { ConversationServerProfileRules, type ConversationServerAgentPolicy, type ConversationServerCategory, type ConversationServerDiscoveryState } from '../../shared/conversationServerProfileContract';

export type NotificationLevel = 'all' | 'mentions' | 'nothing';
export type ConversationServer = {
  id: string; name: string; visibility: 'public' | 'organization'; orgId?: string; ownerUserId: string; notificationDefault: NotificationLevel; joined?: boolean; discoverMetadata?: { official?: boolean };
  /** Profile fields from Cloud (sulla-workers #434); absent when the deployed Cloud does not store profiles. */
  description?: string; category?: ConversationServerCategory | null; discovery?: ConversationServerDiscoveryState; agentPolicy?: ConversationServerAgentPolicy; a2aEnabled?: boolean;
};
export type ConversationChannel = { id: string; serverId: string; name: string; kind: 'text' | 'a2a' | 'announcement'; private: boolean; memberUserIds?: string[]; notificationOverride?: NotificationLevel; notificationPreference?: NotificationLevel; notificationLevel: NotificationLevel; notificationAvailable?: boolean };
export type ConversationServerMember = { userId: string; role: string };

/** Applies the shared per-member → channel override → server default notification policy. */
export class ConversationServersData {
  constructor(private readonly profileRules: ConversationServerProfileRules = new ConversationServerProfileRules()) {}

  /**
   * Keeps a rail DTO's profile fields only when they pass the shared profile rules as a whole; otherwise the
   * server carries none, so the editor starts from honest defaults instead of a malformed value.
   */
  withCheckedProfile(server: ConversationServer): ConversationServer {
    const { description: _description, category: _category, discovery: _discovery, agentPolicy: _agentPolicy, a2aEnabled: _a2aEnabled, ...base } = server;
    const profile = this.profileRules.readProfile(server);
    if (!profile) return base;
    const { name: _name, ...fields } = profile;
    return { ...base, ...fields };
  }

  mentionToken(userId: string): string { return `<@${userId}>`; }

  badge(level: NotificationLevel, unread: number, mentions: number): string {
    if (level === 'nothing') return '';
    const count = level === 'mentions' ? mentions : unread;
    return count > 0 ? (level === 'mentions' ? `${count} mentions` : String(count)) : '';
  }

  effectiveLevel(server: ConversationServer, channel: ConversationChannel, preference?: NotificationLevel): NotificationLevel {
    return preference ?? channel.notificationOverride ?? server.notificationDefault;
  }
}
