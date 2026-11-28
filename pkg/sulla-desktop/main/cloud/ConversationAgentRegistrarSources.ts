// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import type { ConversationServersCloudClient } from '../ConversationServersCloudClient';
import type { AgentDefinitionService } from '../../agent/services/AgentDefinitionService';
import type { ConversationOrgIdSource, EnabledRoutableLocalAgentSource, RoutableLocalAgent } from './ConversationAgentRegistrar';

/** Converts enabled AgentDefinition slugs into the registrar's routable-agent model. */
export class AgentDefinitionRoutableAgentSource implements EnabledRoutableLocalAgentSource {
  constructor(private readonly definitions: Pick<AgentDefinitionService, 'list'>) {}

  async listEnabledRoutableAgents(): Promise<readonly RoutableLocalAgent[]> {
    return (await this.definitions.list())
      .filter(agent => agent.enabled && agent.status !== 'archive' && agent.slug.trim())
      .map(agent => ({ localAgentId: agent.slug, displayName: agent.name.trim() || agent.slug }));
  }
}

/** Derives the unique organization scope from the current conversation-server inventory. */
export class ConversationServerOrgIdSource implements ConversationOrgIdSource {
  constructor(private readonly servers: Pick<ConversationServersCloudClient, 'list'>) {}

  async listOrgIds(): Promise<readonly string[]> {
    const inventory = await this.servers.list();
    return [...new Set(inventory
      .map(server => server.orgId)
      .filter((orgId): orgId is string => typeof orgId === 'string' && !!orgId.trim()))];
  }
}
