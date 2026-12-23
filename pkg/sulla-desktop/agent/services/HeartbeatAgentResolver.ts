// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import type { HeartbeatRunProvenance } from '../database/models/HeartbeatRunAuditModel';
import type { ModelDefaultChoice } from '../languagemodels/modelDefaultsTypes';
import type { AgentModelChoice } from '../languagemodels/modelRoutingTypes';
import type { AgentGraphState } from '../nodes/Graph';
import { HeartbeatModelOwnershipPolicy } from '../languagemodels/HeartbeatModelOwnershipPolicy';
import { redactLLMFailureMessage } from '../languagemodels/providerRecovery';
import { WorkerCatalogUnavailable, type WorkerModelRoute } from '../languagemodels/workerModelBindings';
import type { RoutableAgent } from './ChatAgentRouting';
import { isWorkerAccountTemporarilyUnavailable } from './WorkerModelRoutingPolicy';
import { WorkerModelBindingPendingPublication } from './WorkerModelRouting';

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
  workerModelRoute?: WorkerModelRoute;
  heartbeatRun: HeartbeatRunProvenance;
  /** No agent may execute this wake until its selected model/binding is available. */
  deferred?: boolean;
}

export interface HeartbeatAgentResolverDependencies {
  resolveAgent: (agentId: string) => Promise<RoutableAgent | null>;
  findAgent: (agentId: string) => Promise<{ enabled: boolean; status: string } | null>;
  loadAgentConfig: (agentId: string) => Promise<LoadedAgentConfig>;
  resolveWorkerRoute?: (agentId: string) => Promise<WorkerModelRoute | undefined>;
  isCoreAgent: (agentId: string) => boolean;
}

interface LoadedRoute {
  agentId: string;
  agentConfig: LoadedAgentConfig;
  workerModelRoute?: WorkerModelRoute;
}

/** Resolves the assigned Heartbeat agent, or the shipped heartbeat agent when it is unavailable. */
export class HeartbeatAgentResolver {
  constructor(
    private readonly dependencies: HeartbeatAgentResolverDependencies,
    private readonly modelOwnership = new HeartbeatModelOwnershipPolicy(),
    private readonly transientPreflightRetryDelayMs = 3_000,
  ) {}

  async resolve(heartbeatAgentId: string, choice: ModelDefaultChoice): Promise<HeartbeatAgentResolution> {
    const startedAt = new Date().toISOString();
    const assignedAgentId = choice.kind === 'agent' ? choice.agentId : heartbeatAgentId;
    const defaultModelChoice = choice.kind === 'model' ? choice.choice : { mode: 'list' as const };
    let assigned: { route?: LoadedRoute; reason?: string };
    try {
      assigned = await this.loadRoutableAgent(assignedAgentId, 'assigned_agent');
    } catch (error) {
      if (!(error instanceof WorkerModelBindingPendingPublication)) throw error;
      return this.deferredForPendingPublication(assignedAgentId, heartbeatAgentId, startedAt, defaultModelChoice, 'assigned_agent_model_pending_publication');
    }
    if (assigned.route) {
      return this.result(assignedAgentId, assigned.route, startedAt, false, undefined, defaultModelChoice);
    }

    let heartbeat = assigned;
    if (assignedAgentId !== heartbeatAgentId) {
      try {
        heartbeat = await this.loadRoutableAgent(heartbeatAgentId, 'heartbeat_agent');
      } catch (error) {
        if (!(error instanceof WorkerModelBindingPendingPublication)) throw error;
        return this.deferredForPendingPublication(assignedAgentId, heartbeatAgentId, startedAt, defaultModelChoice, 'heartbeat_agent_model_pending_publication');
      }
    }
    const fallbackReason = assignedAgentId === heartbeatAgentId
      ? assigned.reason
      : this.appendReason(assigned.reason, heartbeat.reason);
    return this.result(
      assignedAgentId,
      heartbeat.route ?? { agentId: heartbeatAgentId, agentConfig: undefined },
      startedAt,
      true,
      fallbackReason,
      defaultModelChoice,
      true,
    );
  }

  /** Switches only an unavailable assigned-agent model route to the shipped agent/default model. */
  async fallbackForUnavailableModel(
    current: HeartbeatAgentResolution,
    heartbeatAgentId: string,
    error: unknown,
  ): Promise<HeartbeatAgentResolution> {
    let heartbeat: { route?: LoadedRoute; reason?: string };
    try {
      heartbeat = await this.loadRoutableAgent(heartbeatAgentId, 'heartbeat_agent');
    } catch (error) {
      if (!(error instanceof WorkerModelBindingPendingPublication)) throw error;
      return this.deferredForPendingPublication(
        current.heartbeatRun.assignedAgentId,
        heartbeatAgentId,
        current.heartbeatRun.startedAt,
        current.heartbeatDefaultModelChoice,
        'heartbeat_agent_model_pending_publication',
      );
    }
    const assignedModelReason = this.fallbackReasonFor(current, error);
    const fallbackReason = this.appendReason(assignedModelReason, heartbeat.reason);
    return this.result(
      current.heartbeatRun.assignedAgentId,
      heartbeat.route ?? { agentId: heartbeatAgentId, agentConfig: undefined },
      current.heartbeatRun.startedAt,
      true,
      fallbackReason,
      { mode: 'list' },
      true,
    );
  }

  fallbackReasonFor(resolution: HeartbeatAgentResolution, error: unknown): string {
    const prefix = resolution.modelChoiceSource === 'agent'
      ? 'assigned_agent_model_unavailable'
      : 'heartbeat_default_model_unavailable';
    return this.modelUnavailableReason(prefix, resolution.modelChoice, error);
  }

  isProviderUnavailable(modelChoice: AgentModelChoice, error: unknown): boolean {
    if (modelChoice.mode !== 'pin') return false;
    const detail = error instanceof Error ? error.message : String(error);
    return detail.includes(`Provider ${ modelChoice.provider } is not connected`)
      || detail.includes(`Unknown model provider: ${ modelChoice.provider }`)
      || detail.includes(`Model ${ modelChoice.provider }/${ modelChoice.model } is unavailable in the validated catalog`)
      || detail.includes('No configured worker model is available')
      || detail.includes('No configured worker subscription still matches')
      || detail.includes('approved subscription model list is temporarily unavailable');
  }

  isTransientPreflightUnavailable(error: unknown): boolean {
    return error instanceof WorkerCatalogUnavailable || isWorkerAccountTemporarilyUnavailable(error);
  }

  /** Run one immediate preflight, then retry only a catalog/account discovery outage once. */
  async retryTransientPreflight(operation: () => Promise<void>): Promise<{ completed: true } | { completed: false; error: unknown }> {
    try {
      await operation();
      return { completed: true };
    } catch (error) {
      if (!this.isTransientPreflightUnavailable(error)) throw error;
    }

    if (this.transientPreflightRetryDelayMs > 0) {
      await new Promise<void>(resolve => setTimeout(resolve, this.transientPreflightRetryDelayMs));
    }

    try {
      await operation();
      return { completed: true };
    } catch (error) {
      if (!this.isTransientPreflightUnavailable(error)) throw error;
      return { completed: false, error };
    }
  }

  deferForTemporaryModelUnavailable(current: HeartbeatAgentResolution, error: unknown): HeartbeatAgentResolution {
    const isAssignedRoute = current.agentId === current.heartbeatRun.assignedAgentId;
    const prefix = current.modelChoiceSource === 'agent'
      ? isAssignedRoute ? 'assigned_agent_model_temporarily_unavailable' : 'heartbeat_agent_model_temporarily_unavailable'
      : 'heartbeat_default_model_temporarily_unavailable';
    const detail = redactLLMFailureMessage(error);
    const fallbackReason = this.appendReason(current.heartbeatRun.fallbackReason, `${ prefix }: ${ detail }`);
    return {
      ...current,
      deferred: true,
      heartbeatRun: { ...current.heartbeatRun, deferred: true, fallbackReason },
    };
  }

  withFallbackReason(current: HeartbeatAgentResolution, reason: string): HeartbeatAgentResolution {
    return {
      ...current,
      heartbeatRun: {
        ...current.heartbeatRun,
        fellBack: true,
        fallbackReason: this.appendReason(current.heartbeatRun.fallbackReason, reason),
      },
    };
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

    let workerModelRoute: WorkerModelRoute | undefined;
    try {
      workerModelRoute = await this.dependencies.resolveWorkerRoute?.(routable.graphAgentId);
    } catch (error) {
      if (error instanceof WorkerModelBindingPendingPublication) throw error;
      return { reason: this.modelUnavailableReason(`${ reasonPrefix }_model_unavailable`, { mode: 'list' }, error) };
    }

    return { route: { agentId: routable.graphAgentId, agentConfig, workerModelRoute } };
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
    heartbeatDefaultModelChoice: AgentModelChoice,
    forceHeartbeatDefault = false,
  ): HeartbeatAgentResolution {
    const workerModelRoute = forceHeartbeatDefault ? undefined : route.workerModelRoute;
    const ownership = this.modelOwnership.resolve({
      modelChoice: route.agentConfig?.modelChoice,
      modelChoiceExplicit: route.agentConfig?.modelChoiceExplicit === true,
      workerModelRoute,
    });
    const modelChoiceSource = forceHeartbeatDefault || !ownership.hasOwnModel ? 'heartbeat_default' : 'agent';
    const modelChoice = modelChoiceSource === 'agent' ? ownership.modelChoice! : heartbeatDefaultModelChoice;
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
      ...(workerModelRoute ? { workerModelRoute } : {}),
      heartbeatRun,
    };
  }

  private deferredForPendingPublication(
    assignedAgentId: string | null,
    heartbeatAgentId: string,
    startedAt: string,
    heartbeatDefaultModelChoice: AgentModelChoice,
    fallbackReason: string,
  ): HeartbeatAgentResolution {
    const agentId = assignedAgentId || heartbeatAgentId;
    const heartbeatRun: HeartbeatRunProvenance = {
      assignedAgentId,
      ranAsAgentId: agentId,
      fellBack: false,
      fallbackReason,
      modelChoice: heartbeatDefaultModelChoice,
      modelChoiceSource: 'agent',
      startedAt,
      resolvedProvider: null,
      resolvedModel: null,
      deferred: true,
    };
    return {
      agentId,
      agentConfig: undefined,
      modelChoice: heartbeatDefaultModelChoice,
      modelChoiceSource: 'agent',
      heartbeatDefaultModelChoice,
      heartbeatRun,
      deferred: true,
    };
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
