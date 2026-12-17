// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import Logging from '@pkg/utils/logging';
import { isCliManagedLoop, type BaseLanguageModel } from '../../languagemodels/BaseLanguageModel';
import type { ModelCandidate } from '../../languagemodels/modelRouter';
import { InfrastructureFailure } from '../../languagemodels/providerRecovery';
import type { BaseThreadState } from '../../nodes/Graph';
import type { ResolvedTurnProvider } from '../../nodes/TurnProviderResolver';
import type { WriterLogger } from './DomainWriterContracts';

/**
 * Capability interface duck-typed on resolved language model services so the
 * writer runtime never hardcodes provider names, model IDs, or fallback chains.
 */
export interface ContainerCapableModel extends BaseLanguageModel {
  supportsContainerTransport?(): boolean;
  requiredContainerBinary?(): string | null;
}

/** One candidate from the Subconscious role paired with its instantiated service. */
export interface ResolvedSubconsciousCandidate {
  readonly candidate: ModelCandidate;
  readonly service:   ContainerCapableModel;
}

/** Memoized Subconscious-role resolution returned for reuse by the graph turn. */
export interface SubconsciousRoleResolution {
  readonly provider?:          ContainerCapableModel | null;
  readonly candidates:         readonly ModelCandidate[];
  readonly resolvedCandidates: readonly ResolvedSubconsciousCandidate[];
}

/** Port resolving ALL ordered Subconscious-role candidates and their model services. */
export interface SubconsciousCandidateResolverPort {
  resolve(state?: BaseThreadState): Promise<SubconsciousRoleResolution>;
}

/** Typed runtime execution mode derived strictly from resolved candidate capabilities. */
export type DomainWriterRuntimeDecision =
  | {
    readonly mode:               'container-cli';
    readonly triggeringProvider: string;
    readonly requiredBinaries:   ReadonlySet<string>;
    readonly resolution:         SubconsciousRoleResolution;
  }
  | {
    readonly mode:               'api';
    readonly triggeringProvider: string;
    readonly resolution:         SubconsciousRoleResolution;
  }
  | {
    readonly mode:       'unsupported-cli';
    readonly reason:     string;
    readonly resolution: SubconsciousRoleResolution;
  };

export type SupportedDomainWriterRuntimeDecision = Exclude<DomainWriterRuntimeDecision, { mode: 'unsupported-cli' }>;

export interface DefaultSubconsciousCandidateResolverDeps {
  resolveTurn?:                   (state: BaseThreadState) => Promise<ResolvedTurnProvider>;
  resolveSubconsciousCandidates?: () => Promise<readonly ModelCandidate[]>;
  loadService?:                   (candidate: ModelCandidate) => Promise<ContainerCapableModel>;
  loadFallbackService?:           () => Promise<ContainerCapableModel | null>;
  logger?:                        WriterLogger;
}

/**
 * Resolves ALL ordered candidates from the user's Subconscious role via
 * `TurnProviderResolver` (when given a graph state, preserving turn memoization)
 * or `modelRouter` (when called outside a turn), then loads each candidate's
 * model service so every fallback candidate's runtime capability is inspected.
 */
export class DefaultSubconsciousCandidateResolver implements SubconsciousCandidateResolverPort {
  private readonly resolveTurn: (state: BaseThreadState) => Promise<ResolvedTurnProvider>;
  private readonly resolveSubconsciousCandidates: () => Promise<readonly ModelCandidate[]>;
  private readonly loadService: (candidate: ModelCandidate) => Promise<ContainerCapableModel>;
  private readonly loadFallbackService: () => Promise<ContainerCapableModel | null>;
  private readonly logger: WriterLogger;

  constructor(deps: DefaultSubconsciousCandidateResolverDeps = {}) {
    this.resolveTurn = deps.resolveTurn ?? (async state => {
      const { turnProviderResolver } = await import('../../nodes/TurnProviderResolver');
      return turnProviderResolver.resolve(state);
    });
    this.resolveSubconsciousCandidates = deps.resolveSubconsciousCandidates ?? (async() => {
      const { modelRouter } = await import('../../languagemodels/modelRouter');
      return modelRouter.resolve('subconscious', { mode: 'list' });
    });
    this.loadService = deps.loadService ?? (async candidate => {
      const { getServiceByProvider } = await import('../../languagemodels');
      return await getServiceByProvider(candidate.provider, candidate.model, candidate.effort) as ContainerCapableModel;
    });
    this.loadFallbackService = deps.loadFallbackService ?? (async() => {
      const { getSubconsciousService } = await import('../../languagemodels');
      return await getSubconsciousService() as ContainerCapableModel;
    });
    this.logger = deps.logger ?? DefaultSubconsciousCandidateResolver.defaultLogger();
  }

  async resolve(state?: BaseThreadState): Promise<SubconsciousRoleResolution> {
    if (state) {
      const turn = await this.resolveTurn(state);
      const candidates = [...turn.candidates];
      const primaryService = turn.provider as ContainerCapableModel | null | undefined;
      const resolvedCandidates = await this.resolveAllCandidateServices(candidates, primaryService);

      return {
        provider: primaryService ?? resolvedCandidates[0]?.service ?? null,
        candidates,
        resolvedCandidates,
      };
    }

    const candidates = [...(await this.resolveSubconsciousCandidates())];
    const resolvedCandidates = await this.resolveAllCandidateServices(candidates, undefined);

    if (resolvedCandidates.length === 0) {
      try {
        const fallback = await this.loadFallbackService();
        if (fallback) {
          resolvedCandidates.push({
            candidate: this.candidateFromService(fallback),
            service:   fallback,
          });
        }
      } catch (error) {
        this.logger.warn(`[MemoryWriter] ${ JSON.stringify({
          event: 'subconscious_fallback_service_unavailable',
          error: error instanceof Error ? error.message : String(error),
        }) }`);
      }
    }

    return {
      provider: resolvedCandidates[0]?.service ?? null,
      candidates,
      resolvedCandidates,
    };
  }

  private async resolveAllCandidateServices(
    candidates: readonly ModelCandidate[],
    primaryService: ContainerCapableModel | null | undefined,
  ): Promise<ResolvedSubconsciousCandidate[]> {
    if (candidates.length === 0) {
      if (!primaryService) return [];
      return [{
        candidate: this.candidateFromService(primaryService),
        service:   primaryService,
      }];
    }

    const resolved: ResolvedSubconsciousCandidate[] = [];
    for (let index = 0; index < candidates.length; index++) {
      const candidate = candidates[index];
      if (index === 0 && primaryService) {
        resolved.push({ candidate, service: primaryService });
        continue;
      }
      try {
        const service = await this.loadService(candidate);
        resolved.push({ candidate, service });
      } catch (error) {
        this.logger.warn(`[MemoryWriter] ${ JSON.stringify({
          event:    'subconscious_candidate_load_failed',
          provider: candidate.provider,
          model:    candidate.model,
          error:    error instanceof Error ? error.message : String(error),
        }) }`);
      }
    }
    return resolved;
  }

  private candidateFromService(service: ContainerCapableModel): ModelCandidate {
    const providerId = typeof service.getProviderId === 'function' ? service.getProviderId() : undefined;
    const providerName = typeof service.getProviderName === 'function' ? service.getProviderName() : '';
    const model = typeof service.getModel === 'function' ? service.getModel() : '';
    return {
      provider: (providerId || providerName || 'unknown').trim(),
      model:    model.trim(),
    };
  }

  private static defaultLogger(): WriterLogger {
    return {
      info: (...args: unknown[]) => Logging.background.info(args[0], ...args.slice(1)),
      warn: (...args: unknown[]) => Logging.background.warn(args[0], ...args.slice(1)),
    };
  }
}

/**
 * Classifies the execution runtime for a domain memory writer turn strictly by
 * inspecting the OOP capabilities of EVERY resolved Subconscious-role candidate:
 *
 * - If at least one candidate is a container-capable CLI loop, selects
 *   `'container-cli'` and unions all `requiredContainerBinary()` values so even
 *   mid-turn failover from an HTTP API candidate to a CLI candidate executes
 *   inside the shared non-root container while HTTP API candidates still use
 *   their normal HTTP transport.
 * - Else if at least one candidate is a non-CLI HTTP API provider, selects
 *   `'api'`.
 * - Else (all candidates are guest-only CLIs without container transport or no
 *   usable candidates exist), returns `'unsupported-cli'` so callers fail closed
 *   with `InfrastructureFailure` (zero VM root fallback).
 */
export class DomainWriterRuntimePolicy {
  private readonly candidateResolver: SubconsciousCandidateResolverPort;

  constructor(
    candidateResolver: SubconsciousCandidateResolverPort = new DefaultSubconsciousCandidateResolver(),
  ) {
    this.candidateResolver = candidateResolver;
  }

  /** Resolves all Subconscious candidates and classifies the turn's runtime mode. */
  async decide(state?: BaseThreadState): Promise<DomainWriterRuntimeDecision> {
    const resolution = await this.candidateResolver.resolve(state);
    return this.classify(resolution);
  }

  /**
   * Resolves and classifies the turn's runtime mode, throwing an
   * `InfrastructureFailure` when no container-capable CLI or API candidate is
   * available (fail-closed, triggers uncounted outage backoff).
   */
  async decideOrThrow(state?: BaseThreadState): Promise<SupportedDomainWriterRuntimeDecision> {
    const decision = await this.decide(state);
    if (decision.mode === 'unsupported-cli') {
      throw new InfrastructureFailure(decision.reason);
    }
    return decision;
  }

  /** Pure capability classification over an already-resolved Subconscious candidate list. */
  classify(resolution: SubconsciousRoleResolution): DomainWriterRuntimeDecision {
    let firstContainerCliProvider: string | null = null;
    let firstApiProvider: string | null = null;
    const requiredBinaries = new Set<string>();
    const unsupportedCliProviders: string[] = [];

    for (const entry of resolution.resolvedCandidates) {
      const { candidate, service } = entry;
      const providerLabel = this.providerLabel(candidate, service);
      const isCli = isCliManagedLoop(service);
      const canContainer = typeof service.supportsContainerTransport === 'function'
        && service.supportsContainerTransport() === true;
      const reqBin = typeof service.requiredContainerBinary === 'function'
        ? service.requiredContainerBinary()
        : null;

      if (isCli && canContainer) {
        if (!firstContainerCliProvider) {
          firstContainerCliProvider = providerLabel;
        }
        if (typeof reqBin === 'string' && reqBin.trim().length > 0) {
          requiredBinaries.add(reqBin.trim());
        }
      } else if (!isCli) {
        if (!firstApiProvider) {
          firstApiProvider = providerLabel;
        }
      } else {
        unsupportedCliProviders.push(providerLabel);
      }
    }

    if (firstContainerCliProvider) {
      return {
        mode:               'container-cli',
        triggeringProvider: firstContainerCliProvider,
        requiredBinaries,
        resolution,
      };
    }

    if (firstApiProvider) {
      return {
        mode:               'api',
        triggeringProvider: firstApiProvider,
        resolution,
      };
    }

    const reason = unsupportedCliProviders.length > 0
      ? `All configured Subconscious candidates (${ unsupportedCliProviders.join(', ') }) require guest-only CLI loops without container transport support.`
      : 'No usable Subconscious model candidates are available for domain memory writer execution.';

    return {
      mode: 'unsupported-cli',
      reason,
      resolution,
    };
  }

  private providerLabel(candidate: ModelCandidate, service: ContainerCapableModel): string {
    const fromCandidate = typeof candidate.provider === 'string' ? candidate.provider.trim() : '';
    if (fromCandidate) return fromCandidate;
    const fromId = typeof service.getProviderId === 'function' ? service.getProviderId()?.trim() : '';
    if (fromId) return fromId;
    const fromName = typeof service.getProviderName === 'function' ? service.getProviderName()?.trim() : '';
    return fromName || 'unknown';
  }
}
