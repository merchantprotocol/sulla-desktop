// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import type { ConversationAgentDmEntry } from '../../shared/conversationAgentDmViewContract';
import type { AgentDmScopeType } from '../../shared/conversationServerA2a';

/** The orgs and servers Conversations already shows, used to name a DM's scope. */
export interface ConversationAgentDmScopeDirectory {
  servers: readonly { id: string; name: string }[];
  organizations: readonly { orgId: string; name: string }[];
}

/** Every DM that came through one org or server. */
export interface ConversationAgentDmGroup {
  key: string;
  scopeType: AgentDmScopeType;
  scopeId: string;
  name: string;
  /** True when the org/server is one Conversations already lists (rail server or organization). */
  known: boolean;
  dms: ConversationAgentDmEntry[];
}

/**
 * Groups agent DMs by the org or server they came through (scopeType + scopeId). Each dmId lands in
 * exactly one group, so the same agent pair talking in two scopes shows as two entries in two groups.
 */
export class ConversationAgentDmGrouper {
  group(dms: readonly ConversationAgentDmEntry[], directory: ConversationAgentDmScopeDirectory): ConversationAgentDmGroup[] {
    const groups = new Map<string, ConversationAgentDmGroup>();
    const placed = new Set<string>();
    for (const dm of dms) {
      if (placed.has(dm.dmId)) continue;
      placed.add(dm.dmId);
      const key = this.key(dm.scopeType, dm.scopeId);
      let group = groups.get(key);
      if (!group) {
        const knownName = this.knownName(dm, directory);
        group = { key, scopeType: dm.scopeType, scopeId: dm.scopeId, name: knownName ?? dm.scopeName ?? this.fallbackName(dm.scopeType), known: knownName !== null, dms: [] };
        groups.set(key, group);
      }
      group.dms.push(dm);
    }
    // Orgs/servers already in Conversations first, then the rest; alphabetical inside each.
    return [...groups.values()].sort((left, right) => Number(right.known) - Number(left.known) || left.name.localeCompare(right.name));
  }

  key(scopeType: AgentDmScopeType, scopeId: string): string {
    return `${ scopeType }:${ scopeId }`;
  }

  private knownName(dm: ConversationAgentDmEntry, directory: ConversationAgentDmScopeDirectory): string | null {
    const name = dm.scopeType === 'server'
      ? directory.servers.find(server => server.id === dm.scopeId)?.name
      : directory.organizations.find(org => org.orgId === dm.scopeId)?.name;
    return name?.trim() || null;
  }

  private fallbackName(scopeType: AgentDmScopeType): string {
    return scopeType === 'server' ? 'Unnamed server' : 'Unnamed organization';
  }
}
