// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import type { AgentDefinitionService } from '../../agent/services/AgentDefinitionService';
import type { OrgMembershipSource } from '../../agent/services/OrgMembershipDirectory';
import type { ConversationOrgIdSource, EnabledRoutableLocalAgentSource, RoutableLocalAgent } from './ConversationAgentRegistrar';

/** Converts enabled AgentDefinition slugs into the registrar's routable-agent model. */
export class AgentDefinitionRoutableAgentSource implements EnabledRoutableLocalAgentSource {
  constructor(private readonly definitions: Pick<AgentDefinitionService, 'list'>) {}

  async listEnabledRoutableAgents(): Promise<readonly RoutableLocalAgent[]> {
    return (await this.definitions.list()).flatMap(agent => {
      const localAgentId = agent.slug.trim();
      if (!agent.enabled || agent.status === 'archive' || !localAgentId) return [];
      return [{ localAgentId, displayName: agent.name.trim() || localAgentId }];
    });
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
