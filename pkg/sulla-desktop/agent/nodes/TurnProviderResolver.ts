// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import { getServiceByProvider, getPrimaryService, getSubconsciousService, modelDispatchService } from '../languagemodels';
import { isDesktopAntigravityThread } from '../languagemodels/antigravityCliConfig';
import { resolveModelSlot } from '../languagemodels/modelSlotRouting';
import { effectiveModelChoice } from '../languagemodels/threadModelChoice';
import type { AgentModelChoice } from '../languagemodels/modelRoutingTypes';
import type { BaseLanguageModel } from '../languagemodels/BaseLanguageModel';
import type { ModelCandidate } from '../languagemodels/modelRouter';
import { agentDefinitionService } from '../services/AgentDefinitionService';
import { postgresClient } from '../database/PostgresClient';
import { ProviderResolutionStepTimer, type ProviderResolutionTimingContext } from '../services/ProviderResolutionStepTimer';
import { resolveAgentIdentity } from '../utils/agentIdentity';
import type { BaseThreadState } from './Graph';
import { turnAgentDefinitionMemo } from './turnAgentDefinitionMemo';
import { turnProviderMemo } from './turnProviderMemo';

export interface ResolvedTurnProvider { provider: BaseLanguageModel; candidates: ModelCandidate[] }

/** Resolves once per user-message turn for prompt construction, middleware, and execution. */
export class TurnProviderResolver {
  async resolve(state: BaseThreadState, signal?: AbortSignal, timer?: ProviderResolutionStepTimer): Promise<ResolvedTurnProvider> {
    // Reads performed while selecting a provider must be bounded server-side; the attempt signal also
    // cancels a pending pool checkout so a timed-out turn cannot keep occupying a slot.
    const stepTimer = timer ?? new ProviderResolutionStepTimer(String(state.metadata.threadId || 'unknown'));
    return postgresClient.withStatementTimeout(12_000, () => this.resolveWithinAttempt(state, signal, stepTimer), signal);
  }

  private async resolveWithinAttempt(state: BaseThreadState, signal?: AbortSignal, timer?: ProviderResolutionStepTimer): Promise<ResolvedTurnProvider> {
    if (signal?.aborted) throw signal.reason ?? Object.assign(new Error('Aborted'), { name: 'AbortError' });
    const definition = await this.resolveAgentDefinition(state, signal, timer);
    const memoized = turnProviderMemo.get(state, signal);
    if (memoized) return { provider: memoized.provider, candidates: [...memoized.candidates] };
    const timing: ProviderResolutionTimingContext | undefined = timer ? { timer, signal, depth: 1 } : undefined;

    let inheritedResumeFallback = false;
    if (state.metadata.inheritedResumeModel && !(state.metadata as any).workerModelChatOverride) {
      const { InheritedModelUnavailableError, modelRouter } = await import('../languagemodels/modelRouter');
      try {
        const candidate = timing
          ? await timing.timer.measure('modelRouter.checkInheritedResume', () => modelRouter.checkInheritedResume(state.metadata.inheritedResumeModel!, { ...timing, depth: (timing.depth ?? 1) + 1 }), timing.signal, timing.depth)
          : await modelRouter.checkInheritedResume(state.metadata.inheritedResumeModel);
        const provider = timing
          ? await timing.timer.measure('providerRegistry.getServiceByProvider', () => getServiceByProvider(candidate.provider, candidate.model, candidate.effort), timing.signal, timing.depth)
          : await getServiceByProvider(candidate.provider, candidate.model, candidate.effort);
        turnProviderMemo.set(state, provider, [candidate], signal);
        return { provider, candidates: [candidate] };
      } catch (error) {
        if (!(error instanceof InheritedModelUnavailableError)) throw error;
        const previous = state.metadata.inheritedResumeModel;
        const reason = `Inherited model ${ previous.provider }/${ previous.model } is ${ error.reason }; resumed using the current shared route.`;
        const decision = (state.metadata as any).modelDecision;
        (state.metadata as any).modelDecision = {
          ...(decision ?? { requested: null, ran: null, step: 'category' }),
          reason: [decision?.reason, reason].filter(Boolean).join('; '),
        };
        inheritedResumeFallback = true;
      }
    }
    const target = resolveModelSlot(state.metadata as any) === 'subconscious' ? 'subconscious'
      : isDesktopAntigravityThread(state.metadata) ? 'desktop' : 'agents';
    const explicitProvider = String((state.metadata as any).agent?.provider || '').trim();
    const explicitModel = String((state.metadata as any).agent?.model || '').trim();
    const explicitEffort = (state.metadata as any).agent?.effort;
    const agentId = resolveAgentIdentity(state.metadata);
    const choice: AgentModelChoice = effectiveModelChoice({ provider: explicitProvider, model: explicitModel, effort: explicitEffort, metadata: state.metadata, agentChoice: definition?.model_choice });
    const routed = timing
      ? await timing.timer.measure('modelRouteService.resolve', () => modelDispatchService.resolve(target, choice, timing), timing.signal, timing.depth)
      : await modelDispatchService.resolve(target, choice);
    const candidates = routed ? [...routed.candidates] : [];
    const provider = routed?.service ?? (target === 'subconscious'
      ? timing
        ? await timing.timer.measure('providerRegistry.getSubconsciousService', () => getSubconsciousService(), timing.signal, timing.depth)
        : await getSubconsciousService()
      : timing
        ? await timing.timer.measure('providerRegistry.getPrimaryService', () => getPrimaryService(), timing.signal, timing.depth)
        : await getPrimaryService());
    if (inheritedResumeFallback && state.metadata.inheritedResumeModel) {
      const selected = candidates[0];
      if (selected) state.metadata.inheritedResumeModel = { ...selected };
    }
    turnProviderMemo.set(state, provider, candidates, signal);
    return { provider, candidates };
  }

  /** The resolver owns definition memo creation so every read has its attempt deadline and signal. */
  async resolveAgentDefinition(state: BaseThreadState, signal?: AbortSignal, timer?: ProviderResolutionStepTimer): Promise<any> {
    const agentId = resolveAgentIdentity(state.metadata);
    if (!agentId) return null;
    const load = () => turnAgentDefinitionMemo.get(state, agentId, () => agentDefinitionService.findBySlug(agentId), signal);
    const boundedLoad = () => postgresClient.withStatementTimeout(12_000, load, signal);
    return timer
      ? timer.measure('agentDefinition.findBySlug', boundedLoad, signal, 2)
      : boundedLoad();
  }
}

export const turnProviderResolver = new TurnProviderResolver();
