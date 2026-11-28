// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import type { AgentRegistration } from '../../shared/conversationServerA2a';

export interface ConversationAgentRegistrarCloud {
  registerAgent(orgId: string, localAgentId: string, displayName: string): Promise<AgentRegistration>;
  archiveAgent(registrationId: string): Promise<void>;
}

export interface RoutableLocalAgent {
  localAgentId: string;
  displayName: string;
}

export interface EnabledRoutableLocalAgentSource {
  listEnabledRoutableAgents(): Promise<readonly RoutableLocalAgent[]>;
}

export interface ConversationOrgIdSource {
  listOrgIds(): Promise<readonly string[]>;
}

export interface LocalAgentRegistration {
  localAgentId: string;
  orgId: string;
}

/** Registers only enabled local agents in member orgs and keeps a verified local identity cache. */
export class ConversationAgentRegistrar {
  private registrationsByPair = new Map<string, AgentRegistration>();
  private localAgentsByRegistration = new Map<string, LocalAgentRegistration>();

  constructor(
    private readonly cloud: ConversationAgentRegistrarCloud,
    private readonly agents: EnabledRoutableLocalAgentSource,
    private readonly organizations: ConversationOrgIdSource,
  ) {}

  async syncAll(): Promise<void> {
    const [agents, orgIds] = await Promise.all([
      this.agents.listEnabledRoutableAgents(),
      this.organizations.listOrgIds(),
    ]);
    const nextByPair = new Map<string, AgentRegistration>();
    const nextByRegistration = new Map<string, LocalAgentRegistration>();
    const uniqueAgents = new Map<string, RoutableLocalAgent>();
    for (const agent of agents) {
      const localAgentId = agent.localAgentId.trim();
      const displayName = agent.displayName.trim();
      if (localAgentId && displayName) uniqueAgents.set(localAgentId, { localAgentId, displayName });
    }
    const uniqueOrgIds = [...new Set(orgIds.map(orgId => orgId.trim()).filter(Boolean))];

    for (const orgId of uniqueOrgIds) {
      for (const agent of uniqueAgents.values()) {
        const pairKey = this.pairKey(orgId, agent.localAgentId);
        const cached = this.registrationsByPair.get(pairKey);
        const registration = cached?.displayName === agent.displayName
          ? cached
          : await this.cloud.registerAgent(orgId, agent.localAgentId, agent.displayName);
        if (registration.status !== 'active') throw new Error(`Cloud agent registration ${registration.registrationId} is not active`);
        nextByPair.set(pairKey, registration);
        nextByRegistration.set(registration.registrationId, { orgId, localAgentId: agent.localAgentId });
      }
    }

    for (const [registrationId] of this.localAgentsByRegistration) {
      if (!nextByRegistration.has(registrationId)) await this.cloud.archiveAgent(registrationId);
    }

    this.registrationsByPair = nextByPair;
    this.localAgentsByRegistration = nextByRegistration;
  }

  registrationFor(orgId: string, localAgentId: string): AgentRegistration | null {
    return this.registrationsByPair.get(this.pairKey(orgId, localAgentId)) ?? null;
  }

  localAgentForRegistration(registrationId: string): LocalAgentRegistration | null {
    return this.localAgentsByRegistration.get(registrationId) ?? null;
  }

  isLocalRegistration(registrationId: string): boolean {
    return this.localAgentsByRegistration.has(registrationId);
  }

  private pairKey(orgId: string, localAgentId: string): string {
    return JSON.stringify([orgId, localAgentId]);
  }
}
