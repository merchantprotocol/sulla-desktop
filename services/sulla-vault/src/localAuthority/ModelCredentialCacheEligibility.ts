// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import type { BrokerExecuteRequest } from '../contracts.js';
import {
  ModelProviderCredentialCatalog, type ModelProviderRoute,
} from '../operationPolicies/ModelProviderCredentialCatalog.js';

/** A request the managed model-credential cache may serve, with its exact bound destination. */
export interface ModelCredentialCacheRoute extends ModelProviderRoute {
  readonly origin: string;
}

/**
 * One generic eligibility rule for every model provider the Vault brokers.
 *
 * Eligible iff: operation is provider.inference or provider.cli; method POST;
 * claims.credential_scope is exactly {integration_id, account_id} and ref is
 * exactly {integrationId, accountId} with equal values; the integration is a
 * model provider in ModelProviderCredentialCatalog; the injections exactly
 * equal one of its auth profiles (field, target, name, scheme, in order); the
 * target is https with no user info, non-default port or fragment and equals
 * the request URL; and, for fixed-host providers, the host is trusted for that
 * integration and auth mode. Account-configured providers additionally must
 * match the account's stored endpoint origin, which the caller checks inside
 * the fenced load (see accountOriginMatches). Paths and queries may vary within
 * the bound origin, as on the legacy path; the route is part of the cache key.
 */
export class ModelCredentialCacheEligibility {
  constructor(private readonly catalog: ModelProviderCredentialCatalog = new ModelProviderCredentialCatalog()) {}

  isEligible(input: BrokerExecuteRequest, target: URL): boolean {
    return this.routeFor(input, target) !== null;
  }

  routeFor(input: BrokerExecuteRequest, target: URL): ModelCredentialCacheRoute | null {
    if (!input || typeof input !== 'object' || !(target instanceof URL)) return null;
    if (input.method !== 'POST') return null;
    if (input.operation !== 'provider.inference' && input.operation !== 'provider.cli') return null;
    if (typeof input.url !== 'string') return null;

    const requestTarget = this.parseTarget(input.url);
    if (
      !requestTarget ||
      !this.isPlainHttpsTarget(requestTarget) ||
      !this.isPlainHttpsTarget(target) ||
      requestTarget.href !== target.href
    ) {
      return null;
    }

    const integrationId = this.matchingIntegrationScope(input);
    if (!integrationId || !Array.isArray(input.injections)) return null;
    const route = this.catalog.routeFor(integrationId, input.injections, target.hostname);
    if (!route) return null;
    // Fixed-host providers stay port-less; account-bound endpoints may use a
    // non-default port because the stored origin (with its port) must match exactly.
    if (target.port !== '' && route.binding !== 'account') return null;
    return { ...route, origin: target.origin };
  }

  /** Inside the fenced load: does the decrypted account bind this route to the target origin? */
  accountOriginMatches(route: ModelCredentialCacheRoute, properties: Readonly<Record<string, unknown>> | undefined): boolean {
    if (route.binding !== 'account') return true;
    const bound = this.catalog.accountOriginFor(route.integrationId, properties);
    return bound !== null && bound === route.origin;
  }

  private parseTarget(value: string): URL | null {
    try {
      return new URL(value);
    } catch {
      return null;
    }
  }

  private isPlainHttpsTarget(target: URL): boolean {
    return (
      target.protocol === 'https:' &&
      target.hostname !== '' &&
      target.username === '' &&
      target.password === '' &&
      target.hash === ''
    );
  }

  private matchingIntegrationScope(input: BrokerExecuteRequest): string | null {
    const scope = input.claims?.credential_scope;
    const ref = input.ref;

    if (
      !scope ||
      typeof scope !== 'object' ||
      !ref ||
      typeof ref !== 'object' ||
      !this.hasExactOwnKeys(scope, ['integration_id', 'account_id']) ||
      !this.hasExactOwnKeys(ref, ['integrationId', 'accountId'])
    ) {
      return null;
    }

    const integrationId = scope.integration_id;
    const accountId = scope.account_id;
    if (typeof integrationId !== 'string' || integrationId.length === 0) return null;
    if (typeof accountId !== 'string' || accountId.length === 0) return null;
    return ref.integrationId === integrationId && ref.accountId === accountId ? integrationId : null;
  }

  private hasExactOwnKeys(value: object, expected: readonly string[]): boolean {
    const keys = Reflect.ownKeys(value);
    return keys.length === expected.length && expected.every((key) => keys.includes(key));
  }
}
