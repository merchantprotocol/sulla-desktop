// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

// Hotfix: under VM-wide CPU starvation (event-loop lag p99 ~5 s) the broker's 3 s
// TCP+TLS deadline fired before the handshake callback ran, so healthy upstreams
// failed with UPSTREAM_CONNECT_TIMEOUT and retries added load. The deadline now
// defaults to 10 s and is env-configurable within 1-30 s. No network is touched:
// the request factory is a synthetic socket that never finishes its handshake.

import { EventEmitter } from 'node:events';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { UpstreamConnectDeadline } from '../../../../../../services/sulla-vault/src/localAuthority/UpstreamConnectDeadline';
import { UpstreamHttpClient, type UpstreamHttpRequestFactory } from '../../../../../../services/sulla-vault/src/localAuthority/UpstreamHttpClient';

import type { ClientRequest } from 'node:http';
import type { LocalAuthorityHost } from '../../../../../../services/sulla-vault/src/localAuthority/LocalAuthorityHost';
import type { LocalVaultError } from '../../../../../../services/sulla-vault/src/localAuthority/LocalVaultError';

const ENV = 'SULLA_VAULT_UPSTREAM_CONNECT_TIMEOUT_MS';

/** A request whose fresh socket never completes TCP+TLS, like a starved event loop that has not run the callback yet. */
class StalledHandshakeRequest extends EventEmitter {
  readonly reusedSocket = false;
  destroyedWith: (Error & { code?: string }) | undefined;

  destroy(error: Error): this {
    if (this.destroyedWith) return this;
    this.destroyedWith = error;
    this.emit('error', error);
    return this;
  }

  write(): boolean { return true }
  end(): this {
    queueMicrotask(() => this.emit('socket', new EventEmitter()));
    return this;
  }
}

class StalledHandshakeFactory implements UpstreamHttpRequestFactory {
  readonly requests: StalledHandshakeRequest[] = [];

  request(): ClientRequest {
    const request = new StalledHandshakeRequest();
    this.requests.push(request);
    return request as unknown as ClientRequest;
  }
}

class ConnectProbe {
  readonly factory = new StalledHandshakeFactory();
  readonly errors: LocalVaultError[] = [];
  private readonly host = { requireGeneration: () => undefined, inFlight: new Set(), generation: 1 } as unknown as LocalAuthorityHost;

  constructor(private readonly deadline?: UpstreamConnectDeadline) {}

  open(): void {
    const client = this.deadline
      ? new UpstreamHttpClient(this.host, undefined, undefined, this.factory, undefined, undefined, this.deadline)
      : new UpstreamHttpClient(this.host, undefined, undefined, this.factory);
    const target = Object.assign(new URL('https://api.example.test/v1/messages'), {
      pinnedAddress: '93.184.216.34', pinnedFamily: 4 as const, pinnedAddresses: [{ address: '93.184.216.34', family: 4 as const }],
    });
    client.openUpstream(target, {
      operation: 'broker.request', method: 'POST', headers: {}, timeoutMs: 30_000, generation: 1,
      failureMessage: 'Broker upstream request failed',
      timeoutError: () => new Error('request timeout') as LocalVaultError,
    } as any, {
      onRequest: () => undefined,
      onResponse: () => undefined,
      onError: (_request, error) => { this.errors.push(error) },
      canRetry: () => false,
    });
  }

  get connectTimedOut(): boolean {
    return this.factory.requests.some(request => request.destroyedWith?.code === 'UPSTREAM_CONNECT_TIMEOUT');
  }
}

describe('Broker upstream connect deadline', () => {
  const saved = process.env[ENV];

  beforeEach(() => {
    delete process.env[ENV];
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    if (saved === undefined) delete process.env[ENV];
    else process.env[ENV] = saved;
  });

  it('defaults to 10 s and reads the override from the environment within 1-30 s', () => {
    // risk: availability — a too-short deadline fails healthy upstreams under load; a missing bound could disable it.
    expect(new UpstreamConnectDeadline({}).milliseconds).toBe(10_000);
    expect(new UpstreamConnectDeadline({ [ENV]: '15000' }).milliseconds).toBe(15_000);
    expect(new UpstreamConnectDeadline({ [ENV]: '200' }).milliseconds).toBe(1_000);
    expect(new UpstreamConnectDeadline({ [ENV]: '0' }).milliseconds).toBe(1_000);
    expect(new UpstreamConnectDeadline({ [ENV]: '600000' }).milliseconds).toBe(30_000);
    expect(new UpstreamConnectDeadline({ [ENV]: 'soon' }).milliseconds).toBe(10_000);
    expect(new UpstreamConnectDeadline({ [ENV]: '' }).milliseconds).toBe(10_000);
    expect(new UpstreamConnectDeadline({ [ENV]: '-5' }).milliseconds).toBe(10_000);
  });

  it('gives a lagging TCP+TLS handshake 10 s by default before calling it a connect timeout', async() => {
    // risk: availability — model, tool and git calls failed fleet-wide when the 3 s timer beat a starved handshake.
    vi.useFakeTimers();
    const probe = new ConnectProbe();
    probe.open();
    await vi.advanceTimersByTimeAsync(9_900);
    expect(probe.connectTimedOut).toBe(false);
    expect(probe.errors).toEqual([]);

    await vi.advanceTimersByTimeAsync(200);
    expect(probe.connectTimedOut).toBe(true);
    expect(probe.errors).toHaveLength(1);
    expect(probe.errors[0]).toMatchObject({ code: 'upstream_failed', status: 502 });
  });

  it('applies the configured deadline to the real request path', async() => {
    // risk: availability — the operator's env override must actually change when connects are abandoned.
    vi.useFakeTimers();
    const probe = new ConnectProbe(new UpstreamConnectDeadline({ [ENV]: '2000' }));
    probe.open();
    await vi.advanceTimersByTimeAsync(1_900);
    expect(probe.connectTimedOut).toBe(false);

    await vi.advanceTimersByTimeAsync(200);
    expect(probe.connectTimedOut).toBe(true);
  });
});
