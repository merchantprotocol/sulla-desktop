// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import type { AgentDefinitionService } from '../../agent/services/AgentDefinitionService';
import { LocalA2aAgentIdentity } from '../../agent/services/LocalA2aAgentIdentity';
import type { OrgMembershipSource } from '../../agent/services/OrgMembershipDirectory';
import { SubconsciousAgentFilter } from '../../shared/SubconsciousAgentFilter';
import type { ConversationOrgIdSource, EnabledRoutableLocalAgentSource, RoutableLocalAgent } from './ConversationAgentRegistrar';

/** Converts enabled AgentDefinition slugs into the registrar's routable-agent model. */
export class AgentDefinitionRoutableAgentSource implements EnabledRoutableLocalAgentSource {
  constructor(
    private readonly definitions: Pick<AgentDefinitionService, 'list'>,
    private readonly subconsciousFilter: SubconsciousAgentFilter = new SubconsciousAgentFilter(),
  ) {}

  async listEnabledRoutableAgents(): Promise<readonly RoutableLocalAgent[]> {
    return this.subconsciousFilter
      .excludeInternalSubconscious(await this.definitions.list())
      .flatMap(agent => {
        const localAgentId = agent.slug.trim();
        if (!agent.enabled || agent.status === 'archive' || !localAgentId) return [];
        return [{ localAgentId, displayName: agent.name.trim() || localAgentId }];
      });
  }
}

/**
 * Adds the built-in Sulla to the routable agents. Every Desktop has it, with or without a `sulla`
 * agent definition, so the default Sulla chat can always send and receive agent messages. Ids are
 * normalized through LocalA2aAgentIdentity and deduped, so an enabled `sulla` definition (whose
 * display name wins) still yields one registration per org.
 */
export class BuiltInSullaRoutableAgentSource implements EnabledRoutableLocalAgentSource {
  constructor(
    private readonly definitions: EnabledRoutableLocalAgentSource,
    private readonly identity: LocalA2aAgentIdentity = new LocalA2aAgentIdentity(),
  ) {}

  async listEnabledRoutableAgents(): Promise<readonly RoutableLocalAgent[]> {
    const agents = new Map<string, RoutableLocalAgent>();
    for (const agent of await this.definitions.listEnabledRoutableAgents()) {
      const localAgentId = this.identity.registrableId(agent.localAgentId);
      if (localAgentId && !agents.has(localAgentId)) agents.set(localAgentId, { localAgentId, displayName: agent.displayName });
    }
    const sulla = this.identity.builtInSulla();
    if (!agents.has(sulla.localAgentId)) agents.set(sulla.localAgentId, sulla);
    return [...agents.values()];
  }
}

/** Derives organization scope from the signed-in user's Cloud membership list. */
export class CloudOrgMembershipOrgIdSource implements ConversationOrgIdSource {
  constructor(private readonly memberships: Pick<OrgMembershipSource, 'organizations'>) {}

  async listOrgIds(): Promise<readonly string[]> {
    const organizations = await this.memberships.organizations();
    return [...new Set(organizations
      .map(organization => organization.orgId.trim())
      .filter(Boolean))];
  }
}
