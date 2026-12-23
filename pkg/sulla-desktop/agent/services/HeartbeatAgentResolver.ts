// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import type { HeartbeatRunProvenance } from '../database/models/HeartbeatRunAuditModel';
import type { ModelDefaultChoice } from '../languagemodels/modelDefaultsTypes';
import type { AgentModelChoice } from '../languagemodels/modelRoutingTypes';
import type { AgentGraphState } from '../nodes/Graph';
import type { RoutableAgent } from './ChatAgentRouting';

type LoadedAgentConfig = AgentGraphState['metadata']['agent'];

export interface HeartbeatAgentResolution {
  agentId: string;
  agentConfig: LoadedAgentConfig;
  modelChoice?: AgentModelChoice;
  heartbeatRun: HeartbeatRunProvenance;
}

export interface HeartbeatAgentResolverDependencies {
  getHeartbeatChoice: () => Promise<ModelDefaultChoice>;
  resolveAgent: (agentId: string) => Promise<RoutableAgent | null>;
  findAgent: (agentId: string) => Promise<{ enabled: boolean; status: string } | null>;
  loadAgentConfig: (agentId: string) => Promise<LoadedAgentConfig>;
  isCoreAgent: (agentId: string) => boolean;
}

interface LoadedRoute {
  agentId: string;
  agentConfig: LoadedAgentConfig;
  /** The agent's own model pin, when its definition sets one. */
  modelChoice?: AgentModelChoice;
}

/** Heartbeat-only routing policy. Chat continues to use resolveDefaultChoice. */
export class HeartbeatAgentResolver {
  constructor(private readonly dependencies: HeartbeatAgentResolverDependencies) {}

  async resolve(wsChannel: string, heartbeatAgentId: string): Promise<HeartbeatAgentResolution> {
    const startedAt = new Date().toISOString();
    let choice: ModelDefaultChoice | undefined;
    let assignedAgentId: string | null = null;
    let modelChoice: AgentModelChoice | undefined;
    let fallbackReason: string | undefined;

    try {
      choice = await this.dependencies.getHeartbeatChoice();
    } catch {
      fallbackReason = 'defaults_unavailable';
    }

    if (choice?.kind === 'model') {
      modelChoice = choice.choice;
    } else if (choice?.kind === 'agent') {
      assignedAgentId = choice.agentId;
      const assigned = await this.loadRoutableAgent(choice.agentId, 'assigned_agent');
      if (assigned.route) return this.result(assignedAgentId, assigned.route, startedAt, false);
      fallbackReason = this.appendReason(fallbackReason, assigned.reason);
    } else if (choice) {
      fallbackReason = this.appendReason(fallbackReason, 'defaults_unavailable');
    }

    const heartbeat = await this.loadRoutableAgent(heartbeatAgentId, 'heartbeat_agent');
    if (heartbeat.route) {
      return this.result(assignedAgentId, heartbeat.route, startedAt, Boolean(fallbackReason), fallbackReason, modelChoice);
    }
    fallbackReason = this.appendReason(fallbackReason, heartbeat.reason);

    // Last resort is the old heartbeat-channel route. It intentionally does not
    // throw when the shipped definition is absent, disabled, or unreadable.
    let channelAgentConfig: LoadedAgentConfig;
    try {
      channelAgentConfig = await this.dependencies.loadAgentConfig(wsChannel);
    } catch {
      channelAgentConfig = undefined;
    }
    return this.result(assignedAgentId, { agentId: wsChannel, agentConfig: channelAgentConfig }, startedAt, true, fallbackReason, modelChoice);
  }

  private async loadRoutableAgent(agentId: string, reasonPrefix: 'assigned_agent' | 'heartbeat_agent'): Promise<{ route?: LoadedRoute; reason?: string }> {
    let routable: RoutableAgent | null;
    try {
      routable = await this.dependencies.resolveAgent(agentId);
    } catch {
      return { reason: `${ reasonPrefix }_resolution_failed` };
    }

    if (!routable) return { reason: await this.unavailableReason(agentId, reasonPrefix) };

    let agentConfig: LoadedAgentConfig;
    try {
      agentConfig = await this.dependencies.loadAgentConfig(routable.graphAgentId);
    } catch {
      return { reason: `${ reasonPrefix }_unavailable` };
    }
    if (!agentConfig && !this.dependencies.isCoreAgent(routable.agentId) && !this.dependencies.isCoreAgent(routable.graphAgentId)) {
      return { reason: await this.unavailableReason(agentId, reasonPrefix) };
    }

    return { route: { agentId: routable.graphAgentId, agentConfig, ...(routable.modelChoice ? { modelChoice: routable.modelChoice } : {}) } };
  }

  private async unavailableReason(agentId: string, prefix: 'assigned_agent' | 'heartbeat_agent'): Promise<string> {
    try {
      const definition = await this.dependencies.findAgent(agentId);
      if (!definition) return `${ prefix }_missing`;
      if (!definition.enabled || definition.status === 'archive') return `${ prefix }_disabled`;
      return `${ prefix }_unavailable`;
    } catch {
      return `${ prefix }_resolution_failed`;
    }
  }

  private result(
    assignedAgentId: string | null,
    route: LoadedRoute,
    startedAt: string,
    fellBack: boolean,
    fallbackReason?: string,
    explicitModelChoice?: AgentModelChoice,
  ): HeartbeatAgentResolution {
    // An explicit Heartbeat model default wins; otherwise the routed agent's own pin applies.
    const modelChoice = explicitModelChoice ?? route.modelChoice;
    const heartbeatRun: HeartbeatRunProvenance = {
      assignedAgentId,
      ranAsAgentId: route.agentId,
      fellBack,
      ...(fallbackReason ? { fallbackReason } : {}),
      ...(modelChoice ? { modelChoice } : {}),
      startedAt,
      resolvedProvider: null,
      resolvedModel: null,
    };
    return { agentId: route.agentId, agentConfig: route.agentConfig, ...(modelChoice ? { modelChoice } : {}), heartbeatRun };
  }

  private appendReason(current: string | undefined, reason: string | undefined): string | undefined {
    if (!reason) return current;
    return current ? `${ current }; ${ reason }` : reason;
  }
}
