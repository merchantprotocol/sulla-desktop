// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import type { HeartbeatRunProvenance } from '../database/models/HeartbeatRunAuditModel';
import type { HeartbeatDefaultChoice } from '../languagemodels/modelDefaultsTypes';
import { providerForModelId, isAgentModelChoice } from '../languagemodels/threadModelChoice';
import type { AgentModelChoice } from '../languagemodels/modelRoutingTypes';
import type { AgentGraphState } from '../nodes/Graph';
import type { RoutableAgent } from './ChatAgentRouting';

type LoadedAgentConfig = AgentGraphState['metadata']['agent'];

export interface HeartbeatAgentResolution {
  agentId: string;
  agentConfig: LoadedAgentConfig;
  /** Set on thread metadata only when the selected agent has no model of its own. */
  metadataModelChoice?: AgentModelChoice;
  /** The selected agent choice or Heartbeat default, for provenance and model preflight. */
  modelChoice: AgentModelChoice;
  modelChoiceSource: 'agent' | 'heartbeat_default';
  heartbeatDefaultModelChoice: AgentModelChoice;
  heartbeatRun: HeartbeatRunProvenance;
}

export interface HeartbeatAgentResolverDependencies {
  resolveAgent: (agentId: string) => Promise<RoutableAgent | null>;
  findAgent: (agentId: string) => Promise<{ enabled: boolean; status: string } | null>;
  loadAgentConfig: (agentId: string) => Promise<LoadedAgentConfig>;
  isCoreAgent: (agentId: string) => boolean;
}

interface LoadedRoute {
  agentId: string;
  agentConfig: LoadedAgentConfig;
}

/** Resolves the assigned Heartbeat agent, or the shipped heartbeat agent when it is unavailable. */
export class HeartbeatAgentResolver {
  constructor(private readonly dependencies: HeartbeatAgentResolverDependencies) {}

  async resolve(heartbeatAgentId: string, choice: HeartbeatDefaultChoice): Promise<HeartbeatAgentResolution> {
    const startedAt = new Date().toISOString();
    const assignedAgentId = choice.agentId;
    const assigned = await this.loadRoutableAgent(assignedAgentId, 'assigned_agent');
    if (assigned.route) {
      return this.result(assignedAgentId, assigned.route, startedAt, false, undefined, heartbeatAgentId, choice.modelChoice);
    }

    const heartbeat = await this.loadRoutableAgent(heartbeatAgentId, 'heartbeat_agent');
    const fallbackReason = this.appendReason(assigned.reason, heartbeat.reason);
    return this.result(
      assignedAgentId,
      heartbeat.route ?? { agentId: heartbeatAgentId, agentConfig: undefined },
      startedAt,
      true,
      fallbackReason,
      heartbeatAgentId,
      choice.modelChoice,
      true,
    );
  }

  /** Switches only an unavailable assigned-agent model route to the shipped agent/default model. */
  async fallbackForUnavailableModel(
    current: HeartbeatAgentResolution,
    heartbeatAgentId: string,
    error: unknown,
  ): Promise<HeartbeatAgentResolution> {
    const heartbeat = await this.loadRoutableAgent(heartbeatAgentId, 'heartbeat_agent');
    const assignedModelReason = this.modelUnavailableReason('assigned_agent_model_unavailable', current.modelChoice, error);
    const fallbackReason = this.appendReason(assignedModelReason, heartbeat.reason);
    return this.result(
      current.heartbeatRun.assignedAgentId,
      heartbeat.route ?? { agentId: heartbeatAgentId, agentConfig: undefined },
      current.heartbeatRun.startedAt,
      true,
      fallbackReason,
      heartbeatAgentId,
      current.heartbeatDefaultModelChoice,
      true,
    );
  }

  modelUnavailableReason(resolution: HeartbeatAgentResolution, error: unknown): string {
    const prefix = resolution.modelChoiceSource === 'agent'
      ? 'assigned_agent_model_unavailable'
      : resolution.heartbeatRun.ranAsAgentId === 'heartbeat' ? 'heartbeat_agent_model_unavailable' : 'heartbeat_default_model_unavailable';
    return this.modelUnavailableReason(prefix, resolution.modelChoice, error);
  }

  isProviderUnavailable(modelChoice: AgentModelChoice, error: unknown): boolean {
    if (modelChoice.mode !== 'pin') return false;
    const detail = error instanceof Error ? error.message : String(error);
    return detail.includes(`Provider ${ modelChoice.provider } is not connected`)
      || detail.includes(`Model ${ modelChoice.provider }/${ modelChoice.model } is unavailable in the validated catalog`);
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

    return { route: { agentId: routable.graphAgentId, agentConfig } };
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
    fallbackReason: string | undefined,
    heartbeatAgentId: string,
    heartbeatDefaultModelChoice: AgentModelChoice,
    forceHeartbeatDefault = false,
  ): HeartbeatAgentResolution {
    const agentOwnModelChoice = this.agentOwnModelChoice(route.agentConfig);
    const modelChoiceSource = forceHeartbeatDefault || route.agentId === heartbeatAgentId || !agentOwnModelChoice
      ? 'heartbeat_default'
      : 'agent';
    const modelChoice = modelChoiceSource === 'agent' ? agentOwnModelChoice! : heartbeatDefaultModelChoice;
    const metadataModelChoice = modelChoiceSource === 'heartbeat_default' ? heartbeatDefaultModelChoice : undefined;
    const heartbeatRun: HeartbeatRunProvenance = {
      assignedAgentId,
      ranAsAgentId: route.agentId,
      fellBack,
      ...(fallbackReason ? { fallbackReason } : {}),
      modelChoice,
      modelChoiceSource,
      startedAt,
      resolvedProvider: null,
      resolvedModel: null,
    };
    return {
      agentId: route.agentId,
      agentConfig: route.agentConfig,
      ...(metadataModelChoice ? { metadataModelChoice } : {}),
      modelChoice,
      modelChoiceSource,
      heartbeatDefaultModelChoice,
      heartbeatRun,
    };
  }

  private agentOwnModelChoice(agentConfig: LoadedAgentConfig): AgentModelChoice | null {
    if (isAgentModelChoice(agentConfig?.modelChoice)) return agentConfig.modelChoice;
    const model = String(agentConfig?.model ?? '').trim();
    const provider = String(agentConfig?.provider ?? '').trim() || providerForModelId(model);
    if (!provider || !model || ['primary', 'secondary', 'subconscious'].includes(model.toLowerCase())) return null;
    return { mode: 'pin', provider, model };
  }

  private modelUnavailableReason(prefix: string, modelChoice: AgentModelChoice, error: unknown): string {
    const model = modelChoice.mode === 'pin'
      ? `${ modelChoice.provider }/${ modelChoice.model }`
      : modelChoice.mode === 'class' ? `class:${ modelChoice.class }` : 'list';
    const detail = error instanceof Error ? error.message : String(error);
    return `${ prefix}: ${ model }; ${ detail }`;
  }

  private appendReason(current: string | undefined, reason: string | undefined): string | undefined {
    if (!reason) return current;
    return current ? `${ current }; ${ reason }` : reason;
  }
}
