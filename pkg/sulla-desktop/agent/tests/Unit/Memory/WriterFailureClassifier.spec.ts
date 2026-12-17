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
import { InfrastructureFailure, ProviderBridgeDeniedFailure } from '../../../languagemodels/providerRecovery';
import { WriterFailureClassifier } from '../../../memory/writers/WriterFailureClassifier';

function namedError(name: string, message = 'synthetic outage', cause?: unknown): Error {
  const error = new Error(message, cause === undefined ? undefined : { cause });
  error.name = name;
  return error;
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
  ])('classifies %s as an outage', (_label, error) => {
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

  // Story: Thread-scoped failures are not classified as outages so poison threads still consume attempts and park after their budget
  // Asked: 2026-12-16 · Source: Jonathon, FEATURE-memory-writers-unblock.md / PR #4043 (AC-8)
  // Catches: thread-scoped errors (plain Error, TimedOut, EmptyResponse) being retried forever instead of parking
  it.each([
    ['plain Error', new Error('synthetic thread failure')],
    ['TimedOut', new TimedOut('claude-code')],
    ['EmptyResponse', new EmptyResponse('claude-code')],
    ['Interrupted', new Interrupted('claude-code')],
    ['Unknown', new Unknown('claude-code')],
    ['wrapped TimedOut', new Error('outer wrapper', { cause: new TimedOut('claude-code') })],
  ])('returns false for thread-scoped %s', (_label, error) => {
    expect(classifier.isOutageError(error)).toBe(false);
  });
});
