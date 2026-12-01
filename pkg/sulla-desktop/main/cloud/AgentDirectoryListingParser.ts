// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import {
  AgentDmScopeParser,
  type AgentDirectoryEntry,
  type AgentDirectoryGroup,
  type AgentDirectoryListing,
  type AgentDmScope,
} from '../../shared/conversationServerA2a';

/**
 * Reads route 1 into org/server groups. Newer Cloud sends `groups` plus a flat `agents` list with
 * scope fields; older Cloud sends only `agents` with `orgId`, which becomes an unnamed org scope.
 */
export class AgentDirectoryListingParser {
  constructor(private readonly scopes: AgentDmScopeParser = new AgentDmScopeParser()) {}

  parse(body: Record<string, unknown>): AgentDirectoryListing {
    const groups = Array.isArray(body.groups) ? this.parseGroups(body.groups) : [];
    const flat = Array.isArray(body.agents) ? this.entries(body.agents, null) : [];
    if (groups.length) return { groups, agents: flat.length ? flat : groups.flatMap(group => group.agents) };
    return { groups: this.group(flat), agents: flat };
  }

  private parseGroups(values: unknown[]): AgentDirectoryGroup[] {
    const groups: AgentDirectoryGroup[] = [];
    for (const value of values) {
      const scope = this.scopes.fromRecord(value);
      if (!scope) continue;
      const agents = (value as Record<string, unknown>).agents;
      groups.push({ ...scope, agents: Array.isArray(agents) ? this.entries(agents, scope) : [] });
    }
    return groups;
  }

  /** Groups a flat list by scope, keeping Cloud's order of first appearance. */
  private group(entries: AgentDirectoryEntry[]): AgentDirectoryGroup[] {
    const groups = new Map<string, AgentDirectoryGroup>();
    for (const entry of entries) {
      const key = `${ entry.scopeType }:${ entry.scopeId }`;
      const group = groups.get(key) ?? { scopeType: entry.scopeType, scopeId: entry.scopeId, scopeName: entry.scopeName, agents: [] };
      if (!group.scopeName && entry.scopeName) group.scopeName = entry.scopeName;
      group.agents.push(entry);
      groups.set(key, group);
    }
    return [...groups.values()];
  }

  private entries(values: unknown[], groupScope: AgentDmScope | null): AgentDirectoryEntry[] {
    return values.map(value => this.entry(value, groupScope)).filter((entry): entry is AgentDirectoryEntry => entry !== null);
  }

  private entry(value: unknown, groupScope: AgentDmScope | null): AgentDirectoryEntry | null {
    if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
    const row = value as Record<string, unknown>;
    if (typeof row.registrationId !== 'string' || !row.registrationId || typeof row.displayName !== 'string') return null;
    const scope = this.scopes.fromRecord(row) ?? groupScope;
    if (!scope) return null;
    const scopeName = scope.scopeName ?? (groupScope && this.scopes.same(groupScope, scope) ? groupScope.scopeName : null);
    return {
      ...(row as unknown as AgentDirectoryEntry),
      orgId: scope.scopeType === 'org' ? scope.scopeId : null,
      scopeType: scope.scopeType,
      scopeId: scope.scopeId,
      scopeName,
    };
  }
}
