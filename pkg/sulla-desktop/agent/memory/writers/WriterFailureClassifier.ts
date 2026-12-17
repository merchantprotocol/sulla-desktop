// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import {
  AuthExpired,
  AuthRevoked,
  CliExhausted,
  ModelUnavailable,
  QuotaExceeded,
  RateLimited,
  RoutingUnavailable,
  Transient,
  VaultLocked,
  VaultUnreachable,
} from '../../languagemodels/failures';
import { InfrastructureFailure } from '../../languagemodels/providerRecovery';

/** Classifies whether a domain memory writer failure is a provider/infrastructure outage. */
export interface WriterFailureClassifierPort {
  isOutageError(error: unknown): boolean;
}

/**
 * Distinguishes provider, CLI, vault, routing, and infrastructure outages from
 * thread-scoped failures (write refusals, empty replies, timeouts, validation
 * errors, or poison-thread errors).
 *
 * Outage failures return threads uncounted so an extended outage never burns
 * attempt budgets or parks healthy threads. Thread-scoped failures still count
 * attempts so a poison thread parks after its budget.
 *
 * Imports only pure leaf modules (languagemodels/failures and
 * languagemodels/providerRecovery) so DomainMemoryWriter never creates an
 * import cycle with nodes/Graph.ts or services/GraphRegistry.
 */
export class WriterFailureClassifier implements WriterFailureClassifierPort {
  private static readonly MAX_CAUSE_DEPTH = 10;

  /**
   * Outage error classes defined outside the pure leaf failure modules
   * (nodes/, services/, cliFaultRecovery, modelRouter), matched by class name
   * to avoid pulling heavy runtime graphs or import cycles into writers/.
   */
  private static readonly OUTAGE_ERROR_NAMES: ReadonlySet<string> = new Set([
    'CliFaultError',
    'ContainerLifecycleLostError',
    'LoopProviderResolutionError',
    'InheritedModelUnavailableError',
    'WorkerModelRoutingTimeoutError',
  ]);

  /** True when the error or any cause in its chain (bounded, cycle-safe) represents a provider/infrastructure outage. */
  isOutageError(error: unknown): boolean {
    const visited = new Set<unknown>();
    let current: unknown = error;
    for (let depth = 0; current !== null && current !== undefined && depth <= WriterFailureClassifier.MAX_CAUSE_DEPTH; depth++) {
      if (typeof current !== 'object') return false;
      if (visited.has(current)) return false;
      visited.add(current);
      if (this.isDirectOutageError(current)) return true;
      current = (current as { cause?: unknown }).cause;
    }

    return false;
  }

  private isDirectOutageError(error: object): boolean {
    if (error instanceof InfrastructureFailure) return true;
    if (
      error instanceof AuthExpired
      || error instanceof AuthRevoked
      || error instanceof QuotaExceeded
      || error instanceof RateLimited
      || error instanceof Transient
      || error instanceof RoutingUnavailable
      || error instanceof CliExhausted
      || error instanceof ModelUnavailable
      || error instanceof VaultLocked
      || error instanceof VaultUnreachable
    ) {
      return true;
    }
    const name = (error as { name?: unknown }).name;

    return typeof name === 'string' && WriterFailureClassifier.OUTAGE_ERROR_NAMES.has(name);
  }
}
