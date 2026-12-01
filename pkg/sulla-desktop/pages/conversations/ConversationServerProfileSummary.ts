// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import { CONVERSATION_SERVER_CATEGORY_LABELS } from '../../shared/conversationServerProfileContract';
import type { ConversationServer } from './ConversationServersData';

/** Short, factual lines for the Server profile section; nothing Cloud did not send is invented. */
export class ConversationServerProfileSummary {
  lines(server: Pick<ConversationServer, 'visibility' | 'description' | 'category' | 'discovery' | 'agentPolicy' | 'a2aEnabled'>): string[] {
    const lines: string[] = [];
    if (server.visibility === 'public' && server.discovery) {
      const findability = server.discovery === 'listed' ? 'Listed in Discover' : server.discovery === 'invite_only' ? 'Invite link only' : 'Unlisted (older setting)';
      const category = server.category ? CONVERSATION_SERVER_CATEGORY_LABELS[server.category] : '';
      lines.push(category ? `${ findability } · ${ category }` : findability);
    }
    if (server.agentPolicy) {
      lines.push(`Agents: ${ server.agentPolicy === 'off' ? 'No' : server.agentPolicy === 'mention' ? 'When @mentioned' : 'Freely' }`);
    }
    if (typeof server.a2aEnabled === 'boolean') lines.push(server.a2aEnabled ? '#agents-a2a on' : '#agents-a2a off');
    return lines.length ? lines : ['Not set'];
  }
}
