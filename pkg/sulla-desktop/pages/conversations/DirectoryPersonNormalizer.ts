// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import { ConversationMemberNames } from './ConversationMemberNames';

const ROLES = ['owner', 'admin', 'member'] as const;

export interface DirectoryMembershipPerson { userId?: unknown; role?: unknown; name?: unknown }

/** A directory entry after normalisation: always has userId and displayName, plus the optional fields the view reads. */
export interface NormalizedDirectoryPerson extends Record<string, unknown> {
  userId: string;
  displayName: string;
  agentHostOnline?: boolean;
  role?: string;
}

/**
 * Turns the org directory wire format into the People entries the view reads.
 * Production sends `{ id, name, agent_host_active }` (snake_case, 0/1). Newer hosts may send camelCase
 * fields, so both are accepted and camelCase wins when both are present. Roles come from memberships,
 * and a member without a known role gets no role, so the view shows no pill.
 */
export class DirectoryPersonNormalizer {
  normalize(raw: Record<string, unknown>): NormalizedDirectoryPerson {
    const userId = String(raw.userId ?? raw.id ?? '');
    const displayName = String(raw.displayName ?? raw.name ?? userId);
    const agentFlag = raw.agentHostOnline ?? raw.agent_host_active;
    const hasAgentFlag = typeof agentFlag === 'boolean' || agentFlag === 0 || agentFlag === 1;
    return { ...raw, userId, displayName, ...(hasAgentFlag ? { agentHostOnline: agentFlag === true || agentFlag === 1 } : {}) };
  }

  /**
   * Directory displayName/name wins when usable; otherwise only the matching current-org membership's
   * name is considered. Membership-only people are included for inbox participants the directory omits.
   * Roles still come only from the exact membership userId, and unknown roles are dropped.
   */
  withRoles(people: readonly Record<string, unknown>[], memberships: readonly DirectoryMembershipPerson[]): NormalizedDirectoryPerson[] {
    const members = new Map<string, { role?: string; name?: string }>();
    for (const member of memberships) {
      if (typeof member.userId !== 'string' || !member.userId) continue;
      const existing = members.get(member.userId) ?? {};
      const role = typeof member.role === 'string' && (ROLES as readonly string[]).includes(member.role) ? member.role : existing.role;
      const name = existing.name ?? ConversationMemberNames.usableName(member.userId, member.name);
      members.set(member.userId, { ...(role ? { role } : {}), ...(name ? { name } : {}) });
    }

    const normalized = people.map(raw => {
      const person = this.normalize(raw);
      const member = members.get(person.userId);
      const directoryName = ConversationMemberNames.usableName(person.userId, raw.displayName)
        ?? ConversationMemberNames.usableName(person.userId, raw.name);
      const displayName = directoryName ?? member?.name ?? person.displayName;
      return { ...person, displayName, ...(member?.role ? { role: member.role } : {}) };
    });

    const seen = new Set(normalized.map(person => person.userId));
    for (const [userId, member] of members) {
      if (seen.has(userId)) continue;
      normalized.push({ userId, displayName: member.name ?? userId, ...(member.role ? { role: member.role } : {}) });
    }
    return normalized;
  }
}
