// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import {
  AuthExpired,
  AuthRevoked,
  CandidateIncompatible,
  CliExhausted,
  ModelUnavailable,
  ProviderFailure,
  QuotaExceeded,
  RateLimited,
  RoutingUnavailable,
  Transient,
  VaultLocked,
  VaultUnreachable,
  legacyProviderFailure,
} from '../../languagemodels/failures';
import { InfrastructureFailure, isProviderBridgeFailure } from '../../languagemodels/providerRecovery';

/** Classifies whether a domain memory writer failure is a provider/infrastructure outage. */
export interface WriterFailureClassifierPort {
  isOutageError(error: unknown): boolean;
}

/**
 * Distinguishes provider, CLI, vault, routing, network, and infrastructure
 * outages from thread-scoped failures (write refusals, empty replies, timeouts,
 * validation errors, or poison-thread errors).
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

  /** Mirrors DomainMemoryWriter.OWN_ERROR_PREFIX without importing writers/. */
  private static readonly WRITER_OWN_ERROR_PREFIX = 'memory writer run for';

  /** OpenAICompatibleService preserveHttpErrors status-prefixed outage messages. */
  private static readonly HTTP_OUTAGE_PREFIX = /^HTTP (?:401|402|429|5\d\d):/i;

  /**
   * Outage error classes defined outside the pure leaf failure modules
   * (nodes/, services/, cliFaultRecovery, modelRouter, vault-broker), matched
   * by class name to avoid pulling heavy runtime graphs or import cycles into
   * writers/.
   */
  private static readonly OUTAGE_ERROR_NAMES: ReadonlySet<string> = new Set([
    'CliFaultError',
    'ContainerLifecycleLostError',
    'LoopProviderResolutionError',
    'InheritedModelUnavailableError',
    'WorkerModelRoutingTimeoutError',
    'ProviderBridgeRevokedError',
  ]);

  private static readonly VAULT_ERROR_NAMES: ReadonlySet<string> = new Set([
    'VaultBrokerError',
    'LocalVaultError',
  ]);

  private static readonly VAULT_OUTAGE_CODES: ReadonlySet<string> = new Set([
    'vault_locked',
    'vault_unavailable',
  ]);

  private static readonly VAULT_OUTAGE_STATUSES: ReadonlySet<number> = new Set([
    423,
    502,
    503,
  ]);

  private static readonly NETWORK_ERROR_CODES: ReadonlySet<string> = new Set([
    'ECONNREFUSED',
    'ECONNRESET',
    'ENOTFOUND',
    'EAI_AGAIN',
    'EHOSTUNREACH',
    'ENETUNREACH',
    'EPIPE',
    'ERR_SOCKET_CLOSED',
    'UND_ERR_CONNECT_TIMEOUT',
    'UND_ERR_SOCKET',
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
    if (error instanceof CandidateIncompatible) {
      // With encoded-byte range budgeting (fitPrefix) and candidate failover
      // already breaking input-limit loops, any remaining CandidateIncompatible
      // (e.g. accumulated writer session context or missing runtime container)
      // must never burn thread attempts and silently park threads unreviewed.
      return true;
    }
    if (error instanceof InfrastructureFailure) return true;
    if (this.isOutageProviderFailure(error)) return true;

    const record = error as {
      name?: unknown;
      code?: unknown;
      status?: unknown;
      retryable?: unknown;
      providerBridgeRevoked?: unknown;
    };

    if (record.code === 'SULLA_INFRA' || record.providerBridgeRevoked === true) return true;

    if (typeof record.name === 'string') {
      if (WriterFailureClassifier.OUTAGE_ERROR_NAMES.has(record.name)) return true;
      if (WriterFailureClassifier.VAULT_ERROR_NAMES.has(record.name)) {
        return this.isVaultOutageError(record);
      }
    }

    if (typeof record.code === 'string' && WriterFailureClassifier.NETWORK_ERROR_CODES.has(record.code)) {
      return true;
    }

    if (isProviderBridgeFailure(error)) return true;

    if (error instanceof Error && !(error instanceof ProviderFailure)) {
      if (error.message.startsWith(WriterFailureClassifier.WRITER_OWN_ERROR_PREFIX)) return false;
      if (WriterFailureClassifier.HTTP_OUTAGE_PREFIX.test(error.message)) return true;

      return this.isOutageProviderFailure(legacyProviderFailure('provider', error));
    }

    return false;
  }

  private isOutageProviderFailure(error: unknown): boolean {
    return error instanceof AuthExpired
      || error instanceof AuthRevoked
      || error instanceof QuotaExceeded
      || error instanceof RateLimited
      || error instanceof Transient
      || error instanceof RoutingUnavailable
      || error instanceof CliExhausted
      || error instanceof ModelUnavailable
      || error instanceof VaultLocked
      || error instanceof VaultUnreachable;
  }

  private isVaultOutageError(error: { code?: unknown; status?: unknown; retryable?: unknown }): boolean {
    if (typeof error.code === 'string' && WriterFailureClassifier.VAULT_OUTAGE_CODES.has(error.code)) return true;
    if (typeof error.status === 'number' && WriterFailureClassifier.VAULT_OUTAGE_STATUSES.has(error.status)) return true;

    return error.retryable === true;
  }
}
