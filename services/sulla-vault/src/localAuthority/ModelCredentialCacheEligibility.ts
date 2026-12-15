// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import type { BrokerExecuteRequest } from '../contracts.js';

/**
 * Restricts model-credential cache eligibility to the verified Anthropic route.
 * Add another provider only after its route and injection tuple are source-backed.
 */
export class ModelCredentialCacheEligibility {
  private readonly allowedHost = 'api.anthropic.com';
  private readonly allowedPath = '/v1/messages';

  public isEligible(input: BrokerExecuteRequest, target: URL): boolean {
    if (!input || typeof input !== 'object' || !(target instanceof URL)) return false;
    if (input.method !== 'POST') return false;
    if (input.operation !== 'provider.inference' && input.operation !== 'provider.cli') return false;
    if (typeof input.url !== 'string') return false;

    const requestTarget = this.parseTarget(input.url);
    if (
      !requestTarget ||
      !this.isExactAnthropicTarget(requestTarget) ||
      !this.isExactAnthropicTarget(target) ||
      requestTarget.href !== target.href
    ) {
      return false;
    }

    return this.hasMatchingIntegrationScope(input) && this.hasFixedInjection(input.injections);
  }

  private parseTarget(value: string): URL | null {
    try {
      return new URL(value);
    } catch {
      return null;
    }
  }

  private isExactAnthropicTarget(target: URL): boolean {
    return (
      target.protocol === 'https:' &&
      target.hostname === this.allowedHost &&
      target.host === this.allowedHost &&
      target.port === '' &&
      target.username === '' &&
      target.password === '' &&
      target.pathname === this.allowedPath &&
      target.search === '' &&
      target.hash === ''
    );
  }

  private hasMatchingIntegrationScope(input: BrokerExecuteRequest): boolean {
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
      return false;
    }

    return (
      typeof scope.integration_id === 'string' &&
      scope.integration_id.length > 0 &&
      typeof scope.account_id === 'string' &&
      scope.account_id.length > 0 &&
      ref.integrationId === scope.integration_id &&
      ref.accountId === scope.account_id
    );
  }

  private hasFixedInjection(
    injections: BrokerExecuteRequest['injections'],
  ): boolean {
    if (!Array.isArray(injections) || injections.length !== 1) return false;

    const injection = injections[0];
    if (
      !injection ||
      typeof injection !== 'object' ||
      Array.isArray(injection) ||
      !this.hasExactOwnKeys(injection, ['field', 'target', 'name', 'scheme'])
    ) {
      return false;
    }

    return (
      injection.field === 'api_key' &&
      injection.target === 'header' &&
      injection.name === 'x-api-key' &&
      injection.scheme === 'raw'
    );
  }

  private hasExactOwnKeys(value: object, expected: readonly string[]): boolean {
    const keys = Reflect.ownKeys(value);
    return keys.length === expected.length && expected.every((key) => keys.includes(key));
  }
}
