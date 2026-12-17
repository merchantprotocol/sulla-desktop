// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.
import { describe, expect, it } from 'vitest';

import {
  AuthExpired,
  AuthRevoked,
  CliExhausted,
  EmptyResponse,
  Interrupted,
  ModelUnavailable,
  QuotaExceeded,
  RateLimited,
  RoutingUnavailable,
  TimedOut,
  Transient,
  Unknown,
  UsageLimitReached,
  VaultLocked,
  VaultUnreachable,
} from '../../../languagemodels/failures';
import { VaultBrokerError } from '../../../../vault-broker/VaultBrokerError';
import { InfrastructureFailure, ProviderBridgeDeniedFailure } from '../../../languagemodels/providerRecovery';
import { WriterFailureClassifier } from '../../../memory/writers/WriterFailureClassifier';

function namedError(name: string, message = 'synthetic outage', cause?: unknown): Error {
  const error = new Error(message, cause === undefined ? undefined : { cause });
  error.name = name;
  return error;
}

function vaultShapedError(
  name: string,
  fields: { code: string; status: number; retryable?: boolean; message?: string },
): Error {
  const error = namedError(name, fields.message ?? `synthetic ${ name }`);
  return Object.assign(error, {
    code:      fields.code,
    status:    fields.status,
    retryable: fields.retryable ?? false,
  });
}

describe('WriterFailureClassifier', () => {
  const classifier = new WriterFailureClassifier();

  // Story: Provider, CLI, vault, routing, and infrastructure outages are classified as outages so memory writers return
  //        threads uncounted with backoff instead of burning retry budgets and parking healthy threads
  // Asked: 2026-12-16 · Source: Jonathon, FEATURE-memory-writers-unblock.md / PR #4043 (AC-8)
  // Catches: an outage failure subclass or named runtime outage being treated as a thread-scoped error
  it.each([
    ['RateLimited', new RateLimited('claude-code')],
    ['QuotaExceeded', new QuotaExceeded('claude-code')],
    ['UsageLimitReached', new UsageLimitReached('claude-code')],
    ['AuthExpired', new AuthExpired('claude-code')],
    ['AuthRevoked', new AuthRevoked('claude-code')],
    ['Transient', new Transient('claude-code')],
    ['CliExhausted', new CliExhausted('claude-code')],
    ['ModelUnavailable', new ModelUnavailable('claude-code', 'claude-opus')],
    ['RoutingUnavailable', new RoutingUnavailable('claude-code')],
    ['VaultLocked', new VaultLocked()],
    ['VaultUnreachable', new VaultUnreachable()],
    ['InfrastructureFailure', new InfrastructureFailure('synthetic spawn failure')],
    ['ProviderBridgeDeniedFailure', new ProviderBridgeDeniedFailure(new Error('synthetic bridge denial'))],
    ['CliFaultError (named)', namedError('CliFaultError')],
    ['ContainerLifecycleLostError (named)', namedError('ContainerLifecycleLostError')],
    ['LoopProviderResolutionError (named)', namedError('LoopProviderResolutionError')],
    ['InheritedModelUnavailableError (named)', namedError('InheritedModelUnavailableError')],
    ['WorkerModelRoutingTimeoutError (named)', namedError('WorkerModelRoutingTimeoutError')],
    ['ProviderBridgeRevokedError (named)', namedError('ProviderBridgeRevokedError')],
  ])('classifies %s as an outage', (_label, error) => {
    expect(classifier.isOutageError(error)).toBe(true);
  });

  // Story: Sulla infrastructure/bridge revocations and vault outages classify as outages while non-outage vault
  //        client/approval errors stay thread-scoped so healthy threads never park during vault/bridge outages
  // Asked: 2026-12-16 · Source: Jonathon, FEATURE-memory-writers-unblock.md / PR #4043 (AC-8 / MF-1)
  // Catches: SULLA_INFRA, provider bridge revocations, or locked/unreachable vault broker errors parking threads,
  //          or 400 invalid_operation / approval_required vault errors being misclassified as outages
  it.each([
    ['code=SULLA_INFRA', Object.assign(new Error('synthetic infra fault'), { code: 'SULLA_INFRA' })],
    ['providerBridgeRevoked=true', Object.assign(new Error('synthetic bridge revoked'), { providerBridgeRevoked: true })],
    ['provider bridge message', new Error('Provider bridge temporarily unavailable')],
    ['provider_bridge_ code', Object.assign(new Error('synthetic bridge fault'), { code: 'provider_bridge_unavailable' })],
    ['wrapped provider bridge cause', new Error('outer failure', { cause: new Error('Provider bridge request denied (lease_revoked)') })],
    ['VaultBrokerError vault_locked (423)', new VaultBrokerError('vault_locked', 'Vault is locked', 423)],
    ['VaultBrokerError vault_locked code alone', new VaultBrokerError('vault_locked', 'Vault is locked', 400)],
    ['VaultBrokerError vault_unavailable (503)', new VaultBrokerError('vault_unavailable', 'Vault unavailable', 503)],
    ['VaultBrokerError vault_unavailable code alone', new VaultBrokerError('vault_unavailable', 'Vault unavailable', 400)],
    ['VaultBrokerError status 423', new VaultBrokerError('locked_state', 'Locked', 423)],
    ['VaultBrokerError status 502', new VaultBrokerError('upstream_error', 'Bad gateway', 502)],
    ['VaultBrokerError status 503', new VaultBrokerError('database_unavailable', 'Unavailable', 503)],
    ['VaultBrokerError retryable=true', new VaultBrokerError('upstream_failed', 'Transient broker failure', 500, 'connect_ECONNREFUSED', true)],
    ['LocalVaultError vault_locked', vaultShapedError('LocalVaultError', { code: 'vault_locked', status: 423 })],
    ['LocalVaultError vault_unavailable', vaultShapedError('LocalVaultError', { code: 'vault_unavailable', status: 503 })],
    ['LocalVaultError status 502', vaultShapedError('LocalVaultError', { code: 'upstream_error', status: 502 })],
    ['LocalVaultError retryable=true', vaultShapedError('LocalVaultError', { code: 'upstream_failed', status: 500, retryable: true })],
  ])('classifies vault/bridge outage %s as an outage', (_label, error) => {
    expect(classifier.isOutageError(error)).toBe(true);
  });

  // Story: Non-outage vault broker errors (bad request, approval required) stay thread-scoped rather than triggering outage backoff
  // Asked: 2026-12-16 · Source: Jonathon, FEATURE-memory-writers-unblock.md / PR #4043 (AC-8 / MF-1)
  // Catches: permanent 400 invalid_operation or 428 approval_required vault errors retrying forever as outages
  it.each([
    ['VaultBrokerError 400 invalid_operation', new VaultBrokerError('invalid_operation', 'Unsupported broker operation', 400)],
    ['LocalVaultError 400 invalid_operation', vaultShapedError('LocalVaultError', { code: 'invalid_operation', status: 400 })],
    ['VaultApprovalRequiredError (428 approval_required)', vaultShapedError('VaultApprovalRequiredError', {
      code:    'approval_required',
      status:  428,
      message: 'Vault approval is required for this operation',
    })],
  ])('returns false for non-outage vault error %s', (_label, error) => {
    expect(classifier.isOutageError(error)).toBe(false);
  });

  // Story: Raw fetch/socket network failures and OpenAI-compatible HTTP/quota errors classify as outages so writers
  //        back off and return threads uncounted instead of burning attempts during network or upstream API outages
  // Asked: 2026-12-16 · Source: Jonathon, FEATURE-memory-writers-unblock.md / PR #4043 (AC-8 / MF-2)
  // Catches: undici/socket error codes in fetch cause chains or HTTP 401/402/429/5xx / Quota exhausted plain errors parking threads
  it.each([
    ['fetch cause ECONNREFUSED', new TypeError('fetch failed', { cause: Object.assign(new Error('connect ECONNREFUSED 127.0.0.1:443'), { code: 'ECONNREFUSED' }) })],
    ['fetch cause ENOTFOUND', new TypeError('fetch failed', { cause: Object.assign(new Error('getaddrinfo ENOTFOUND api.example.test'), { code: 'ENOTFOUND' }) })],
    ['fetch cause EAI_AGAIN', new TypeError('fetch failed', { cause: Object.assign(new Error('getaddrinfo EAI_AGAIN api.example.test'), { code: 'EAI_AGAIN' }) })],
    ['fetch cause UND_ERR_CONNECT_TIMEOUT', new TypeError('fetch failed', { cause: Object.assign(new Error('Connect Timeout Error'), { code: 'UND_ERR_CONNECT_TIMEOUT' }) })],
    ['fetch cause ECONNRESET', new TypeError('fetch failed', { cause: Object.assign(new Error('socket hang up'), { code: 'ECONNRESET' }) })],
    ['fetch cause EHOSTUNREACH', new TypeError('fetch failed', { cause: Object.assign(new Error('host unreachable'), { code: 'EHOSTUNREACH' }) })],
    ['fetch cause ENETUNREACH', new TypeError('fetch failed', { cause: Object.assign(new Error('network unreachable'), { code: 'ENETUNREACH' }) })],
    ['fetch cause EPIPE', new TypeError('fetch failed', { cause: Object.assign(new Error('broken pipe'), { code: 'EPIPE' }) })],
    ['fetch cause ERR_SOCKET_CLOSED', new TypeError('fetch failed', { cause: Object.assign(new Error('socket closed'), { code: 'ERR_SOCKET_CLOSED' }) })],
    ['fetch cause UND_ERR_SOCKET', new TypeError('fetch failed', { cause: Object.assign(new Error('other side closed'), { code: 'UND_ERR_SOCKET' }) })],
    ['OpenAI-compatible HTTP 401', new Error('HTTP 401: Invalid API key')],
    ['OpenAI-compatible HTTP 402', new Error('HTTP 402: Payment required')],
    ['OpenAI-compatible HTTP 429', new Error('HTTP 429: Too many requests')],
    ['OpenAI-compatible HTTP 500', new Error('HTTP 500: Internal server error')],
    ['OpenAI-compatible HTTP 502', new Error('HTTP 502: Bad gateway')],
    ['OpenAI-compatible HTTP 503', new Error('HTTP 503: Service unavailable')],
    ['plain Quota exhausted error', new Error('Quota exhausted for current billing period')],
    ['wrapped HTTP 503 cause', new Error('upstream call failed', { cause: new Error('HTTP 503: Service unavailable') })],
  ])('classifies network/HTTP/quota error %s as an outage', (_label, error) => {
    expect(classifier.isOutageError(error)).toBe(true);
  });

  // Story: Wrapped provider outages in error cause chains still classify as outages, and cyclic cause chains never throw
  // Asked: 2026-12-16 · Source: Jonathon, FEATURE-memory-writers-unblock.md / PR #4043 (AC-8)
  // Catches: wrapped outage causes burning attempt budgets, or cyclic error causes causing infinite loops / stack overflows
  it('detects outages through wrapped cause chains and handles cyclic or non-object causes safely', () => {
    const wrappedLeaf = new Error('outer wrapper', {
      cause: new Error('middle wrapper', { cause: new RateLimited('claude-code') }),
    });
    const wrappedNamed = new Error('outer wrapper', { cause: namedError('CliFaultError') });

    expect(classifier.isOutageError(wrappedLeaf)).toBe(true);
    expect(classifier.isOutageError(wrappedNamed)).toBe(true);

    const selfCycle = new Error('self cycle') as Error & { cause?: unknown };
    selfCycle.cause = selfCycle;
    expect(classifier.isOutageError(selfCycle)).toBe(false);

    const cycleA = new Error('cycle A') as Error & { cause?: unknown };
    const cycleB = new Error('cycle B') as Error & { cause?: unknown };
    cycleA.cause = cycleB;
    cycleB.cause = cycleA;
    expect(classifier.isOutageError(cycleA)).toBe(false);

    expect(classifier.isOutageError(null)).toBe(false);
    expect(classifier.isOutageError(undefined)).toBe(false);
    expect(classifier.isOutageError('plain string error')).toBe(false);
  });

  // Story: Thread-scoped failures, HTTP 400 bad requests, and writer-owned errors are not classified as outages so
  //        poison threads still consume attempts and park after their budget
  // Asked: 2026-12-16 · Source: Jonathon, FEATURE-memory-writers-unblock.md / PR #4043 (AC-8 / MF-2)
  // Catches: thread-scoped errors (plain Error, TimedOut, EmptyResponse, Interrupted, Unknown, HTTP 400, or
  //          writer-owned errors whose seq range contains 5xx numbers) being retried forever instead of parking
  it.each([
    ['plain Error', new Error('synthetic thread failure')],
    ['HTTP 400 bad request', new Error('HTTP 400: invalid request schema')],
    ['writer-owned empty error with 5xx seq range', new Error('memory writer run for thread-1 (500..510) returned empty')],
    ['writer-owned failed write error with 5xx seq range', new Error('memory writer run for human left a failed write (503) in conv-1 500..510')],
    ['TimedOut', new TimedOut('claude-code')],
    ['EmptyResponse', new EmptyResponse('claude-code')],
    ['Interrupted', new Interrupted('claude-code')],
    ['Unknown', new Unknown('claude-code')],
    ['wrapped TimedOut', new Error('outer wrapper', { cause: new TimedOut('claude-code') })],
  ])('returns false for thread-scoped %s', (_label, error) => {
    expect(classifier.isOutageError(error)).toBe(false);
  });
});
