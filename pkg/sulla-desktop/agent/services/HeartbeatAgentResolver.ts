// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Praxeic Inc.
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
  /** The human Heartbeat pin, selected agent choice, or Heartbeat default, for provenance and preflight. */
  modelChoice?: AgentModelChoice;
  modelChoiceSource: 'agent' | 'heartbeat_default' | 'settings';
  heartbeatDefaultModelChoice?: AgentModelChoice;
  workerModelRoute?: WorkerModelRoute;
  heartbeatRun: HeartbeatRunProvenance;
  /** No agent may execute this wake until its selected model/binding is available. */
  deferred?: boolean;
  /** An explicit choice cannot run; HeartbeatService must audit and stop before graph execution. */
  skipped?: boolean;
  /** No agent can run this wake (the shipped Heartbeat agent is unavailable); HeartbeatService records it failed. */
  failed?: boolean;
}

export type HeartbeatProviderConnectionState = 'connected' | 'disconnected' | 'unknown';

export interface HeartbeatAgentResolverDependencies {
  resolveAgent: (agentId: string) => Promise<RoutableAgent | null>;
  findAgent: (agentId: string) => Promise<{ enabled: boolean; status: string } | null>;
  loadAgentConfig: (agentId: string) => Promise<LoadedAgentConfig>;
  /** The legacy Heartbeat provider/model pin, used only when no Heartbeat default was saved. */
  legacyHeartbeatPin?: () => Promise<AgentModelChoice | undefined>;
  resolveWorkerRoute?: (agentId: string) => Promise<WorkerModelRoute | undefined>;
  providerConnectionState?: (providerId: string) => Promise<HeartbeatProviderConnectionState>;
  isCoreAgent: (agentId: string) => boolean;
}

interface LoadedRoute {
  agentId: string;
  agentConfig: LoadedAgentConfig;
  workerModelRoute?: WorkerModelRoute;
}

/** Resolves the chosen Heartbeat route without replacing an unavailable explicit choice. */
export class HeartbeatAgentResolver {
  constructor(
    private readonly dependencies: HeartbeatAgentResolverDependencies,
    private readonly modelOwnership = new HeartbeatModelOwnershipPolicy(),
    private readonly transientPreflightRetryDelayMs = 3_000,
  ) {}

  async resolve(heartbeatAgentId: string, choice: ModelDefaultChoice, allowLegacyHeartbeatPin = false): Promise<HeartbeatAgentResolution> {
    const startedAt = new Date().toISOString();
    const assignedAgentId = choice.kind === 'agent' ? choice.agentId : heartbeatAgentId;
    let humanPinnedModelChoice = this.humanPinnedModelChoice(choice);
    if (!humanPinnedModelChoice && allowLegacyHeartbeatPin) humanPinnedModelChoice = await this.dependencies.legacyHeartbeatPin?.();
    const defaultModelChoice = humanPinnedModelChoice ?? (choice.kind === 'model'
      ? choice.choice
      : choice.modelChoice ?? { mode: 'list' as const });
    const defaultModelChoiceSource = humanPinnedModelChoice ? 'settings' : 'heartbeat_default';
    // A model default or human pin is explicit, so the running agent's own model mapping is never read.
    const usesOwnModel = choice.kind === 'agent' && !humanPinnedModelChoice;
    let assigned: { route?: LoadedRoute; reason?: string };
    try {
      assigned = await this.loadRoutableAgent(assignedAgentId, 'assigned_agent', usesOwnModel);
    } catch (error) {
      if (!(error instanceof WorkerModelBindingPendingPublication)) throw error;
      return this.deferredForPendingPublication(assignedAgentId, heartbeatAgentId, startedAt, defaultModelChoice, 'assigned_agent_model_pending_publication');
    }
    if (assigned.reason?.endsWith('_resolution_failed')) {
      return this.deferredForAgentResolutionFailure(
        assignedAgentId,
        heartbeatAgentId,
        startedAt,
        defaultModelChoice,
        humanPinnedModelChoice ? 'settings' : choice.kind === 'agent' ? 'agent' : 'heartbeat_default',
        assigned.reason,
      );
    }
    if (assigned.route) {
      // A model-mode default or human pin is the explicit pick for this run, so it
      // wins over any model that the selected agent might own itself.
      return this.result(
        assignedAgentId,
        assigned.route,
        startedAt,
        false,
        undefined,
        defaultModelChoice,
        choice.kind === 'model' || Boolean(humanPinnedModelChoice),
        defaultModelChoiceSource,
      );
    }

    if (choice.kind === 'agent' && assigned.reason?.startsWith('assigned_agent_model_unavailable:')) {
      return this.skippedResolution(assignedAgentId, heartbeatAgentId, startedAt, defaultModelChoice, this.pickedModelUnavailableReason(assigned.reason));
    }

    // The picked agent (or, for a model default, the Heartbeat agent itself) is deleted, disabled or
    // unloadable: the shipped Heartbeat agent runs the wake and the audit records why.
    const pickedReason = this.pickedAgentReason(assignedAgentId, assigned.reason);
    if (assignedAgentId === heartbeatAgentId) {
      return this.failedResolution(assignedAgentId, heartbeatAgentId, startedAt, defaultModelChoice, pickedReason, defaultModelChoiceSource);
    }
    let heartbeat: { route?: LoadedRoute; reason?: string };
    try {
      heartbeat = await this.loadRoutableAgent(heartbeatAgentId, 'heartbeat_agent', usesOwnModel);
    } catch (error) {
      if (!(error instanceof WorkerModelBindingPendingPublication)) throw error;
      return this.deferredForPendingPublication(assignedAgentId, heartbeatAgentId, startedAt, defaultModelChoice, 'heartbeat_agent_model_pending_publication');
    }
    if (!heartbeat.route) {
      const reason = this.appendReason(pickedReason, this.pickedAgentReason(heartbeatAgentId, heartbeat.reason));
      return this.failedResolution(assignedAgentId, heartbeatAgentId, startedAt, defaultModelChoice, reason!, defaultModelChoiceSource);
    }
    // A model default or settings pin stays the explicit model pick; an agent default lets Heartbeat use its own model.
    return this.result(
      assignedAgentId,
      heartbeat.route,
      startedAt,
      true,
      pickedReason,
      defaultModelChoice,
      choice.kind === 'model' || Boolean(humanPinnedModelChoice),
      defaultModelChoiceSource,
    );
  }

  skipForUnavailableSettings(heartbeatAgentId: string, reason = 'heartbeat_default_unavailable'): HeartbeatAgentResolution {
    const startedAt = new Date().toISOString();
    const heartbeatRun: HeartbeatRunProvenance = {
      assignedAgentId: heartbeatAgentId,
      ranAsAgentId: heartbeatAgentId,
      fellBack: false,
      modelChoiceSource: 'heartbeat_default',
      startedAt,
      resolvedProvider: null,
      resolvedModel: null,
      skipReason: reason,
    };
    return {
      agentId: heartbeatAgentId,
      agentConfig: undefined,
      modelChoiceSource: 'heartbeat_default',
      heartbeatRun,
      skipped: true,
    };
  }

  skipForUnavailableModel(current: HeartbeatAgentResolution, error: unknown, providerId?: string): HeartbeatAgentResolution {
    const pickedProviderId = providerId || this.selectedProviderId(current) || this.providerIdFromError(error);
    const skipReason = pickedProviderId ? `picked_model_unavailable:${ pickedProviderId }` : 'picked_model_unavailable';
    return {
      ...current,
      skipped: true,
      heartbeatRun: { ...current.heartbeatRun, skipReason },
    };
  }

  async disconnectedProviderId(current: HeartbeatAgentResolution): Promise<string | undefined> {
    const providerId = this.selectedProviderId(current);
    if (!providerId || !this.dependencies.providerConnectionState) return undefined;
    try {
      return await this.dependencies.providerConnectionState(providerId) === 'disconnected' ? providerId : undefined;
    } catch {
      // A failed status read is not proof of sign-out; the provider's last-known-good state remains authoritative.
      return undefined;
    }
  }

  fallbackReasonFor(resolution: HeartbeatAgentResolution, error: unknown): string {
    const prefix = resolution.modelChoiceSource === 'agent'
      ? 'assigned_agent_model_unavailable'
      : resolution.modelChoiceSource === 'settings'
        ? 'heartbeat_settings_model_unavailable'
        : 'heartbeat_default_model_unavailable';
    return resolution.modelChoice
      ? this.modelUnavailableReason(prefix, resolution.modelChoice, error)
      : `${ prefix }: ${ error instanceof Error ? error.message : String(error) }`;
  }

  isProviderUnavailable(modelChoice: AgentModelChoice | undefined, error: unknown): boolean {
    if (!modelChoice || modelChoice.mode !== 'pin') return false;
    const detail = error instanceof Error ? error.message : String(error);
    return detail.includes(`Provider ${ modelChoice.provider } is not connected`)
      || detail.includes(`Unknown model provider: ${ modelChoice.provider }`)
      || detail.includes(`Model ${ modelChoice.provider }/${ modelChoice.model } is unavailable in the validated catalog`)
      || detail.includes('is not in the model catalog')
      || detail.includes('No configured worker model is available')
      || detail.includes('No configured worker subscription still matches')
      || detail.includes('Worker model selection is invalid; refusing another route.');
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
      : current.modelChoiceSource === 'settings'
        ? 'heartbeat_settings_model_temporarily_unavailable'
        : 'heartbeat_default_model_temporarily_unavailable';
    const detail = redactLLMFailureMessage(error);
    const fallbackReason = this.appendReason(current.heartbeatRun.fallbackReason, `${ prefix }: ${ detail }`);
    return {
      ...current,
      deferred: true,
      heartbeatRun: { ...current.heartbeatRun, deferred: true, fallbackReason },
    };
  }

  private async loadRoutableAgent(agentId: string, reasonPrefix: 'assigned_agent' | 'heartbeat_agent', usesOwnModel: boolean): Promise<{ route?: LoadedRoute; reason?: string }> {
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
      workerModelRoute = usesOwnModel ? await this.dependencies.resolveWorkerRoute?.(routable.graphAgentId) : undefined;
    } catch (error) {
      if (error instanceof WorkerModelBindingPendingPublication) throw error;
      const detail = error instanceof Error ? error.message : String(error);
      return { reason: `${ reasonPrefix }_model_unavailable: ${ detail }` };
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
    forcedModelChoiceSource: 'heartbeat_default' | 'settings' = 'heartbeat_default',
  ): HeartbeatAgentResolution {
    const workerModelRoute = forceHeartbeatDefault ? undefined : route.workerModelRoute;
    const ownership = this.modelOwnership.resolve({
      modelChoice: route.agentConfig?.modelChoice,
      modelChoiceExplicit: route.agentConfig?.modelChoiceExplicit === true,
      workerModelRoute,
    });
    const modelChoiceSource = forceHeartbeatDefault
      ? forcedModelChoiceSource
      : ownership.hasOwnModel ? 'agent' : 'heartbeat_default';
    const modelChoice = modelChoiceSource === 'agent' ? ownership.modelChoice! : heartbeatDefaultModelChoice;
    const metadataModelChoice = modelChoiceSource !== 'agent' ? heartbeatDefaultModelChoice : undefined;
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

  private deferredForAgentResolutionFailure(
    assignedAgentId: string,
    heartbeatAgentId: string,
    startedAt: string,
    modelChoice: AgentModelChoice,
    modelChoiceSource: 'agent' | 'heartbeat_default' | 'settings',
    fallbackReason: string,
  ): HeartbeatAgentResolution {
    const heartbeatRun: HeartbeatRunProvenance = {
      assignedAgentId,
      ranAsAgentId: assignedAgentId || heartbeatAgentId,
      fellBack: false,
      fallbackReason,
      modelChoice,
      modelChoiceSource,
      startedAt,
      resolvedProvider: null,
      resolvedModel: null,
      deferred: true,
    };
    return {
      agentId: assignedAgentId || heartbeatAgentId,
      agentConfig: undefined,
      modelChoice,
      modelChoiceSource,
      heartbeatDefaultModelChoice: modelChoice,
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

  private skippedResolution(
    assignedAgentId: string,
    heartbeatAgentId: string,
    startedAt: string,
    heartbeatDefaultModelChoice: AgentModelChoice,
    skipReason: string,
  ): HeartbeatAgentResolution {
    const heartbeatRun: HeartbeatRunProvenance = {
      assignedAgentId,
      ranAsAgentId: assignedAgentId,
      fellBack: false,
      modelChoice: heartbeatDefaultModelChoice,
      modelChoiceSource: 'heartbeat_default',
      startedAt,
      resolvedProvider: null,
      resolvedModel: null,
      skipReason,
    };
    return {
      agentId: assignedAgentId || heartbeatAgentId,
      agentConfig: undefined,
      modelChoice: heartbeatDefaultModelChoice,
      modelChoiceSource: 'heartbeat_default',
      heartbeatDefaultModelChoice,
      heartbeatRun,
      skipped: true,
    };
  }

  /** picked_agent_deleted:<id> | picked_agent_disabled:<id> | picked_agent_unavailable:<id>, plus any model detail. */
  private pickedAgentReason(agentId: string, reason: string | undefined): string {
    const state = reason?.endsWith('_missing') ? 'deleted' : reason?.endsWith('_disabled') ? 'disabled' : 'unavailable';
    const detail = reason?.includes('_model_unavailable:') ? reason.slice(reason.indexOf(':') + 1).trim() : '';
    return `picked_agent_${ state }:${ agentId }${ detail ? ` (${ detail })` : '' }`;
  }

  private failedResolution(
    assignedAgentId: string,
    heartbeatAgentId: string,
    startedAt: string,
    heartbeatDefaultModelChoice: AgentModelChoice,
    failureReason: string,
    modelChoiceSource: 'heartbeat_default' | 'settings',
  ): HeartbeatAgentResolution {
    const heartbeatRun: HeartbeatRunProvenance = {
      assignedAgentId,
      ranAsAgentId: heartbeatAgentId,
      fellBack: assignedAgentId !== heartbeatAgentId,
      fallbackReason: failureReason,
      modelChoice: heartbeatDefaultModelChoice,
      modelChoiceSource,
      startedAt,
      resolvedProvider: null,
      resolvedModel: null,
      failureReason: `heartbeat_agent_unavailable: ${ failureReason }`,
    };
    return {
      agentId: heartbeatAgentId,
      agentConfig: undefined,
      modelChoice: heartbeatDefaultModelChoice,
      modelChoiceSource,
      heartbeatDefaultModelChoice,
      heartbeatRun,
      failed: true,
    };
  }

  private pickedModelUnavailableReason(detail: string): string {
    const providerId = this.providerIdFromError(detail);
    return providerId ? `picked_model_unavailable:${ providerId }` : 'picked_model_unavailable';
  }

  private selectedProviderId(resolution: HeartbeatAgentResolution): string | undefined {
    if (resolution.modelChoice?.mode === 'pin') return resolution.modelChoice.provider;
    const route = resolution.workerModelRoute;
    return route?.candidates?.[route.selected]?.provider;
  }

  private providerIdFromError(error: unknown): string | undefined {
    const detail = error instanceof Error ? error.message : String(error);
    return detail.match(/(?:Provider|Model)\s+([^/\s]+)(?:\/|\s+is not connected)/)?.[1];
  }

  private appendReason(current: string | undefined, reason: string | undefined): string | undefined {
    if (!reason) return current;
    return current ? `${ current }; ${ reason }` : reason;
  }

  private humanPinnedModelChoice(choice: ModelDefaultChoice): AgentModelChoice | undefined {
    const modelChoice = choice.kind === 'model' ? choice.choice : choice.modelChoice;
    return modelChoice?.mode === 'pin' ? modelChoice : undefined;
  }
}
