// SPDX-License-Identifier: GPL-2.0-or-later
import { exactTierRequest, orderTierEntries } from '../languagemodels/agentModelTiers';
import { providerForModelId } from '../languagemodels/threadModelChoice';

import type { AgentModelTiers } from '../languagemodels/agentModelTiers';
import type { ModelCandidate } from '../languagemodels/modelRouter';
import type { RoutingProviderInfo } from '../languagemodels/modelRoutingTypes';
import type { WorkerModelRoute } from '../languagemodels/workerModelBindings';

interface WorkerModelRouteOrderingDependencies {
  providerInfo(): Promise<RoutingProviderInfo[]>;
  workerLaunchCandidates(candidates: ModelCandidate[], readOnly: boolean): Promise<ModelCandidate[]>;
  resolveRoute(route: WorkerModelRoute): Promise<ModelCandidate[]>;
}

/** Orders tiered launch choices and validates explicit requests against their saved policy. */
export class WorkerModelRouteOrdering {
  constructor(private readonly dependencies: WorkerModelRouteOrderingDependencies) {}

  async orderNewRoute(route: WorkerModelRoute, request?: Partial<ModelCandidate>, previewProviders?: RoutingProviderInfo[]): Promise<WorkerModelRoute> {
    const slug = route.slug;
    if (route.modelTiers) {
      const providers = previewProviders ?? await this.dependencies.providerInfo();
      const backoff = new Set(providers.filter(row => row.status === 'cooling' || row.status === 'error').map(row => row.id));
      let entries = orderTierEntries(route.modelTiers, backoff);
      if (request && (request.provider || request.model || request.effort)) {
        let exact: ReturnType<typeof exactTierRequest>;
        if (!request.model && request.provider) {
          exact = this.providerOnlyTierRequest(slug, route, entries, request.provider, request.effort, providers);
        } else {
          if (!request.model) throw new Error(slug + ' requires an exact model for a launch request.');
          const matching = new Set(entries.filter(row => row.candidate.model === request.model).map(row => row.candidate.provider));
          if (!request.provider && matching.size > 1) throw new Error('Choose the provider for this model.');
          const provider = request.provider || [...matching][0] || providerForModelId(request.model);
          if (!provider || !route.connections?.[provider]) throw new Error(slug + ' has no approved subscription for the requested provider.');
          exact = exactTierRequest(slug, route.modelTiers, entries, { provider, model: request.model, ...(request.effort ? { effort: request.effort } : {}) });
        }
        entries = [exact];
        route.requestedModel = { ...exact.candidate };
      }
      route.candidates = entries.map(entry => entry.candidate);
      route.candidateTiers = entries.map(entry => entry.tier);
      if (route.requestedModel) await this.dependencies.resolveRoute(route);
    } else {
      route.candidates = await this.dependencies.workerLaunchCandidates(route.candidates, Boolean(previewProviders));
    }
    return route;
  }

  private providerOnlyTierRequest(
    slug: string,
    route: WorkerModelRoute,
    entries: ReturnType<typeof orderTierEntries>,
    provider: string,
    effort: string | undefined,
    providers: RoutingProviderInfo[],
  ): ReturnType<typeof exactTierRequest> {
    const config = route.modelTiers as AgentModelTiers;
    if ((config.allowLaunchOverride ?? 'any') === 'never') throw new Error(slug + " doesn't accept launch-time model choices.");
    if (!route.connections?.[provider]) throw new Error(slug + ' has no approved subscription for the requested provider.');
    const listed = entries.find(entry => entry.candidate.provider === provider);
    if (listed) {
      return exactTierRequest(slug, config, entries, {
        ...listed.candidate,
        ...(effort ? { effort } : {}),
      });
    }
    if ((config.allowLaunchOverride ?? 'any') !== 'any') throw new Error(slug + " doesn't list a model for provider " + provider + '.');
    const automatic = providers.find(row => row.id === provider)?.models.find(model => model.selectionMode === 'automatic' && !model.unverified);
    if (!automatic) throw new Error(slug + ' has no automatic default model for provider ' + provider + '.');
    return exactTierRequest(slug, config, entries, { provider, model: automatic.id, ...(effort ? { effort } : {}) });
  }
}
