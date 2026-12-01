// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import { AgentDmScopeParser, type AgentDirectoryEntry, type AgentDmScope, type AgentDmScopeType } from '../../../shared/conversationServerA2a';

/** What the agent said about scope: an exact scopeType+scopeId, a name/id to resolve, or nothing. */
export interface AgentDmScopeInput {
  scopeType?: unknown;
  scopeId?: unknown;
  scope?: unknown;
}

export type AgentDmScopeChoice =
  | { kind: 'cloud_decides' }
  | { kind: 'explicit'; scope: Pick<AgentDmScope, 'scopeType' | 'scopeId'> & { scopeName: string | null } }
  | { kind: 'refused'; reason: string };

/**
 * Turns the agent's scope words into the scope a DM is sent in. It never guesses: with no scope
 * given Cloud picks the only shared org/server or refuses with candidates, and a name matches only
 * scopes the recipient was actually listed in.
 */
export class AgentDmScopeSelector {
  constructor(private readonly scopes: AgentDmScopeParser = new AgentDmScopeParser()) {}

  choose(input: AgentDmScopeInput, recipientEntries: readonly AgentDirectoryEntry[]): AgentDmScopeChoice {
    const scopeType = this.text(input.scopeType);
    const scopeId = this.text(input.scopeId);
    if (scopeType || scopeId) return this.exact(scopeType, scopeId, recipientEntries);

    const named = this.text(input.scope);
    if (!named) return { kind: 'cloud_decides' };
    const wanted = named.toLowerCase();
    const matches = this.distinct(recipientEntries)
      .filter(scope => scope.scopeId === named || (scope.scopeName ?? '').trim().toLowerCase() === wanted);
    if (matches.length === 1) return { kind: 'explicit', scope: matches[0] };
    const known = this.distinct(recipientEntries);
    if (!matches.length) {
      return {
        kind: 'refused',
        reason: `Not sent: "${ named }" is not an organization or server this agent is listed in.${ known.length ? ` Use one of: ${ this.describe(known) }.` : '' }`,
      };
    }
    return { kind: 'refused', reason: `Not sent: "${ named }" matches more than one organization or server. Give scopeType and scopeId instead: ${ this.describe(matches) }.` };
  }

  /** `organization "Acme" (scopeType org, scopeId org-1); server "Guild" (...)`, for tool messages. */
  describe(scopes: readonly AgentDmScope[]): string {
    return scopes.map(scope => `${ this.scopes.label(scope) } (scopeType ${ scope.scopeType }, scopeId ${ scope.scopeId })`).join('; ');
  }

  private exact(scopeType: string | null, scopeId: string | null, recipientEntries: readonly AgentDirectoryEntry[]): AgentDmScopeChoice {
    if (!scopeType || !scopeId) return { kind: 'refused', reason: 'Not sent: give both scopeType and scopeId, or name the organization or server in scope.' };
    if (scopeType !== 'org' && scopeType !== 'server') return { kind: 'refused', reason: 'Not sent: scopeType must be "org" or "server".' };
    const listed = recipientEntries.find(entry => entry.scopeType === scopeType && entry.scopeId === scopeId);
    return { kind: 'explicit', scope: { scopeType: scopeType as AgentDmScopeType, scopeId, scopeName: listed?.scopeName ?? null } };
  }

  private distinct(entries: readonly AgentDirectoryEntry[]): AgentDmScope[] {
    const seen = new Map<string, AgentDmScope>();
    for (const entry of entries) {
      const key = `${ entry.scopeType }:${ entry.scopeId }`;
      if (!seen.has(key)) seen.set(key, { scopeType: entry.scopeType, scopeId: entry.scopeId, scopeName: entry.scopeName });
    }
    return [...seen.values()];
  }

  private text(value: unknown): string | null {
    return typeof value === 'string' && value.trim() ? value.trim() : null;
  }
}
