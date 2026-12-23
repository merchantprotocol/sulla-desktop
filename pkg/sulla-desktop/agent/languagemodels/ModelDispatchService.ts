// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import type { BaseLanguageModel } from './BaseLanguageModel';
import type { ModelCandidate, ModelRouteTarget } from './modelRouter';
import type { AgentModelChoice } from './modelRoutingTypes';
import type { ProviderResolutionTimingContext } from '../services/ProviderResolutionStepTimer';

export interface RoutedModelService {
  candidates: readonly ModelCandidate[];
  service:    BaseLanguageModel;
}

/**
 * The single boundary between candidate selection and provider execution.
 * Auto/class/pin choices differ only in the candidates returned by the router;
 * every chosen candidate enters the same provider service factory afterwards.
 */
export class ModelDispatchService {
  constructor(
    private readonly resolveCandidates: (target: ModelRouteTarget, choice: AgentModelChoice, timing?: ProviderResolutionTimingContext) => Promise<ModelCandidate[]>,
    private readonly createService: (provider: string, model: string, effort?: string) => Promise<BaseLanguageModel>,
  ) {}

  candidates(target: ModelRouteTarget, choice: AgentModelChoice): Promise<ModelCandidate[]> {
    return this.resolveCandidates(target, choice);
  }

  service(candidate: ModelCandidate): Promise<BaseLanguageModel> {
    return candidate.effort
      ? this.createService(candidate.provider, candidate.model, candidate.effort)
      : this.createService(candidate.provider, candidate.model);
  }

  async resolve(target: ModelRouteTarget, choice: AgentModelChoice, timing?: ProviderResolutionTimingContext): Promise<RoutedModelService | null> {
    const candidateTiming = timing ? { ...timing, depth: (timing.depth ?? 0) + 2 } : undefined;
    const candidateWork = () => this.resolveCandidates(target, choice, candidateTiming);
    const dispatchDepth = timing ? (timing.depth ?? 0) + 1 : 0;
    const candidates = timing
      ? await timing.timer.measure('modelDispatchService.candidates', candidateWork, timing.signal, dispatchDepth)
      : await candidateWork();
    const selected = candidates[0];
    if (!selected) return null;
    const create = () => this.service(selected);
    const service = timing
      ? await timing.timer.measure('providerRegistry.getServiceByProvider', create, timing.signal, dispatchDepth)
      : await create();
    return { candidates, service };
  }
}
