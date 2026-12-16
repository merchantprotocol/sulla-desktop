// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import { EventEmitter } from 'node:events';
import type { ClientRequest, IncomingMessage } from 'node:http';
import type { RequestOptions } from 'node:https';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { PinnedAddress } from '../src/pinnedLookup.js';
import type { LocalAuthorityHost } from '../src/localAuthority/LocalAuthorityHost.js';
import { LocalVaultError } from '../src/localAuthority/LocalVaultError.js';
import { UpstreamHttpClient, type UpstreamHttpRequestFactory } from '../src/localAuthority/UpstreamHttpClient.js';

class SyntheticRetryRequest extends EventEmitter {
  readonly reusedSocket = false;
  destroyed = false;

  constructor(private readonly failBeforeConnect: boolean) { super(); }

  write(): boolean { return true; }

  end(): this {
    queueMicrotask(() => {
      if (this.failBeforeConnect) {
        this.emit('error', Object.assign(new Error('synthetic connect refusal'), {
          code: 'ECONNREFUSED', syscall: 'connect', address: '192.0.2.40', port: 443,
        }));
      }
    });
    return this;
  }

  destroy(error?: Error): this {
    this.destroyed = true;
    if (error) queueMicrotask(() => this.emit('error', error));
    return this;
  }
}

class SyntheticRetryFactory implements UpstreamHttpRequestFactory {
  readonly requests: SyntheticRetryRequest[] = [];
  readonly secondRequestStarted: Promise<void>;
  private markSecondRequestStarted: (() => void) | undefined;

  constructor() {
    this.secondRequestStarted = new Promise(resolve => { this.markSecondRequestStarted = resolve; });
  }

  request(_options: RequestOptions, _callback: (response: IncomingMessage) => void): ClientRequest {
    const request = new SyntheticRetryRequest(this.requests.length === 0);
    this.requests.push(request);
    if (this.requests.length === 2) this.markSecondRequestStarted?.();
    return request as unknown as ClientRequest;
  }
}

class SyntheticRetryClient extends UpstreamHttpClient {
  freshResolutionStarted = Promise.resolve();
  private markFreshResolutionStarted: (() => void) | undefined;

  constructor(host: LocalAuthorityHost, factory: UpstreamHttpRequestFactory) {
    super(host, undefined, undefined, factory);
    this.freshResolutionStarted = new Promise(resolve => { this.markFreshResolutionStarted = resolve; });
  }

  protected override async resolvePinnedAddresses(
    _hostname: string, options: { fresh?: boolean } = {}, _attempt = 1,
  ): Promise<PinnedAddress[]> {
    if (options.fresh) this.markFreshResolutionStarted?.();
    return [{ address: '192.0.2.41', family: 4 }];
  }
}

type AttemptOptions = Parameters<UpstreamHttpClient['openUpstream']>[1];
type AttemptHooks = Parameters<UpstreamHttpClient['openUpstream']>[2];

class RetryFenceHarness {
  readonly factory = new SyntheticRetryFactory();
  readonly host = {
    generation: 7,
    inFlight: new Set<ClientRequest>(),
    requireGeneration: (generation: number) => {
      if (generation !== 7) throw new LocalVaultError('vault_locked', 423, 'Vault locked during request');
    },
  } as unknown as LocalAuthorityHost;
  readonly client = new SyntheticRetryClient(this.host, this.factory);
  cacheGeneration = 11;

  open(withFence: boolean): Promise<LocalVaultError> {
    const capturedGeneration = this.cacheGeneration;
    const target = Object.assign(new URL('https://api.anthropic.com/v1/messages'), {
      pinnedAddress: '192.0.2.40',
      pinnedFamily: 4 as const,
      pinnedAddresses: [{ address: '192.0.2.40', family: 4 as const }],
    });
    // Production callers pass the generation fence in the request options, so the fixture does too.
    const options: AttemptOptions = {
      operation: 'broker.request',
      method: 'POST',
      headers: { authorization: 'Bearer synthetic-material-never-log' },
      payload: Buffer.from('{"synthetic":true}'),
      generation: 7,
      failureMessage: 'Broker upstream request failed',
      ...(withFence ? {
        beforeAttempt: () => {
          if (capturedGeneration !== this.cacheGeneration) {
            throw new LocalVaultError(
              'stale_credential_cache', 409,
              'Credential state changed before broker dispatch; retry the request',
            );
          }
        },
      } : {}),
    };
    return new Promise(resolve => {
      const hooks: AttemptHooks = {
        onRequest: () => undefined,
        onResponse: () => undefined,
        onError: (_request, error) => resolve(error),
        canRetry: () => true,
      };
      this.client.openUpstream(target, options, hooks);
    });
  }
}

describe('Vault outbound retry generation fence', () => {
  beforeEach(() => {
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  // Story: Model credentials from the unlocked Vault cache must never start another outbound
  // attempt after that cache generation is invalidated while a connect retry is waiting.
  // Asked: 2026-12-15 · Source: delegated Vault outbound retry generation-fence brief
  // Catches: stale credential bytes being sent on a retry after lock, relock, or cache invalidation
  it('blocks the retry send when the managed cache generation changes during backoff', async() => {
    const harness = new RetryFenceHarness();
    const failed = harness.open(true);

    await harness.client.freshResolutionStarted;
    expect(harness.factory.requests).toHaveLength(1);
    // The fresh DNS lookup runs before the retry backoff, so this invalidation lands mid-retry.
    harness.cacheGeneration++;
    // If the fence is bypassed the stale retry is sent; fail on that instead of waiting forever.
    const outcome = await Promise.race([
      failed,
      harness.factory.secondRequestStarted.then(() => 'stale retry was sent'),
    ]);
    expect(outcome).toMatchObject({
      code: 'stale_credential_cache',
      status: 409,
      message: 'Credential state changed before broker dispatch; retry the request',
    });
    expect(harness.factory.requests).toHaveLength(1);
    expect(JSON.stringify(await failed)).not.toContain('synthetic-material-never-log');
  });

  // Story: A still-current Vault cache entry may recover from a pre-connect failure without
  // making model calls fail merely because the defensive generation fence exists.
  // Asked: 2026-12-15 · Source: delegated Vault outbound retry generation-fence brief
  // Catches: the fence disabling valid cache-enabled connect retries
  it('starts the retry when the managed cache generation remains current', async() => {
    const harness = new RetryFenceHarness();
    void harness.open(true);

    await harness.client.freshResolutionStarted;
    await harness.factory.secondRequestStarted;

    expect(harness.factory.requests).toHaveLength(2);
  });

  // Story: Generic and legacy outbound calls retain their established retry behavior when no
  // managed-cache generation fence applies.
  // Asked: 2026-12-15 · Source: delegated Vault outbound retry generation-fence brief
  // Catches: the cache safety hook accidentally suppressing unrelated broker retries
  it('preserves retry parity for calls without a managed-cache fence', async() => {
    const harness = new RetryFenceHarness();
    void harness.open(false);

    await harness.client.freshResolutionStarted;
    harness.cacheGeneration++;
    await harness.factory.secondRequestStarted;

    expect(harness.factory.requests).toHaveLength(2);
  });
});
