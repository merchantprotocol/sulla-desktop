// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import { ConversationServerProfileRules } from '../shared/conversationServerProfileContract';
import type { ConversationDiscoverServer, ConversationServerDto } from './ConversationServersCloudTypes';

/**
 * Projects Cloud's browse rows to the display-only Discover shape the renderer may see. Only listed,
 * public, org-less rows with a known membership state survive. Profile fields (sulla-workers #434) and
 * the presence count (CLOUD-3) are copied only when they are well-formed; anything else is left out, so
 * an older Cloud yields cards without a description, tags or an online count rather than guessed ones.
 */
export class ConversationDiscoverRowProjector {
  constructor(private readonly rules: ConversationServerProfileRules = new ConversationServerProfileRules()) {}

  project(servers: readonly ConversationServerDto[]): ConversationDiscoverServer[] {
    return servers
      .filter(server => server.visibility === 'public' && !server.orgId && server.discovery === 'listed' && typeof server.joined === 'boolean')
      .map(server => ({
        id:         server.id,
        name:       server.name,
        visibility: 'public' as const,
        discovery:  server.discovery,
        joined:     server.joined,
        ...(server.discoverMetadata ? { discoverMetadata: server.discoverMetadata } : {}),
        ...(this.isCount(server.memberCount) ? { memberCount: server.memberCount } : {}),
        ...(this.isCount(server.onlineCount) ? { onlineCount: server.onlineCount } : {}),
        ...(typeof server.description === 'string' && server.description.trim() ? { description: server.description.trim() } : {}),
        ...(this.rules.isCategory(server.category) ? { category: server.category } : {}),
        ...(this.rules.isAgentPolicy(server.agentPolicy) ? { agentPolicy: server.agentPolicy } : {}),
        ...(typeof server.a2aEnabled === 'boolean' ? { a2aEnabled: server.a2aEnabled } : {}),
      }));
  }

  private isCount(value: unknown): value is number {
    return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
  }
}
