// SPDX-License-Identifier: GPL-2.0-or-later
import { describe, expect, it, vi } from 'vitest';
import { VaultBrokerServiceProvider } from '@pkg/vault-broker/VaultBrokerServiceProvider';
import { LocalVaultBrokerClient } from '@pkg/vault-broker';

describe('LocalVaultBrokerClient stream routing', () => {
  it('sends relay event responses through the stream transport', async() => {
    // risk: availability — lifetime relay sockets must not exhaust the control pool.
    const control = vi.fn(async() => new Response('{}'));
    const stream = vi.fn(async() => new Response('{}'));
    const client = new LocalVaultBrokerClient('https://127.0.0.1:30135', { serviceId: 'sulla-tools', serviceToken: 'fixture' }, control, stream);
    await client.relayEvents('relay-1');
    expect(control).not.toHaveBeenCalled();
    expect(stream).toHaveBeenCalledTimes(1);
  });

  it('returns only the encrypted website-login action from the vault operation', async() => {
    // risk: sign-in and credential egress — the main broker client must never receive a username or password.
    const action = { version: 1, encryptedKey: 'wrapped-key', iv: 'opaque-iv', ciphertext: 'opaque-ciphertext', accountNameSafe: true };
    let requestBody: Record<string, unknown> | undefined;
    let requestHeaders: HeadersInit | undefined;
    const transport = vi.fn(async(_input: string, init?: RequestInit) => {
      requestBody = JSON.parse(String(init?.body)) as Record<string, unknown>;
      requestHeaders = init?.headers;
      return Response.json(action);
    });
    const client = new LocalVaultBrokerClient(
      'https://127.0.0.1:30135',
      { serviceId: 'sulla-tools', serviceToken: 'fixture' },
      transport,
      transport,
      undefined,
      async() => ({ serviceId: 'sulla-desktop-approval', serviceToken: 'approval-fixture' }),
    );
    const publicKey = { kty: 'RSA', alg: 'RSA-OAEP-256', n: 'public-modulus', e: 'AQAB', key_ops: ['encrypt'] };

    const result = await client.prepareWebsiteLoginFill('account-17', publicKey, 'https://login.example.test', 'Personal mail');

    expect(transport).toHaveBeenCalledTimes(1);
    expect(transport.mock.calls[0][0]).toBe('https://127.0.0.1:30135/v1/broker/website-login/fill-action');
    expect(requestHeaders).toMatchObject({ authorization: 'Bearer approval-fixture', 'x-sulla-service-id': 'sulla-desktop-approval' });
    expect(requestBody).toEqual({ accountId: 'account-17', publicKey, tabOrigin: 'https://login.example.test', displayNameCandidate: 'Personal mail' });
    expect(result).toEqual(action);
    expect(Object.keys(result).sort()).toEqual(['accountNameSafe', 'ciphertext', 'encryptedKey', 'iv', 'version']);
  });

  it('refuses website-login fill from the agent/tools broker identity', async() => {
    // risk: permissions/RBAC — agent-facing tools must not unwrap renderer payloads with an agent-owned key.
    const transport = vi.fn(async() => Response.json({}));
    const client = new LocalVaultBrokerClient(
      'https://127.0.0.1:30135',
      { serviceId: 'sulla-tools', serviceToken: 'fixture' },
      transport,
    );

    await expect(client.prepareWebsiteLoginFill('account-17', { kty: 'RSA' }, 'https://login.example.test')).rejects.toMatchObject({
      code: 'vault_unavailable',
      status: 503,
    });
    expect(transport).not.toHaveBeenCalled();
  });
});

describe('VaultBrokerServiceProvider principal cache', () => {
  it('expires the principal cache after 60 seconds', async() => {
    // risk: permissions — a recreated vault must not inherit a stale principal indefinitely.
    vi.useFakeTimers();
    try {
      const provider = new VaultBrokerServiceProvider({ SULLA_VAULT_BROKER_TOKEN: 'fixture', SULLA_VAULT_BROKER_SERVICE_ID: 'sulla-tools' }, () => false);
      const broker = { status: vi.fn().mockResolvedValueOnce({ unlocked: true, principalId: '123e4567-e89b-42d3-a456-426614174000' }).mockResolvedValueOnce({ unlocked: true, principalId: '123e4567-e89b-42d3-a456-426614174001' }) };
      provider.configureCredentialBroker(broker as never);
      expect(await provider.getLocalVaultPrincipalId()).toBe('123e4567-e89b-42d3-a456-426614174000');
      await vi.advanceTimersByTimeAsync(60_000);
      expect(await provider.getLocalVaultPrincipalId()).toBe('123e4567-e89b-42d3-a456-426614174001');
      expect(broker.status).toHaveBeenCalledTimes(2);
    } finally { vi.useRealTimers(); }
  });

  it('invalidates a cached principal when a transport observes a locked response', async() => {
    // risk: permissions — a 423 must invalidate identity even after the cache has loaded.
    const provider = new VaultBrokerServiceProvider({ SULLA_VAULT_BROKER_TOKEN: 'fixture', SULLA_VAULT_BROKER_SERVICE_ID: 'sulla-tools' }, () => false);
    const transport = vi.fn()
      .mockResolvedValueOnce(Response.json({ unlocked: true, principalId: '123e4567-e89b-42d3-a456-426614174000' }))
      .mockResolvedValueOnce(Response.json({ error: 'vault_locked', message: 'locked' }, { status: 423 }))
      .mockResolvedValueOnce(Response.json({ unlocked: true, principalId: '123e4567-e89b-42d3-a456-426614174001' }));
    const broker = new LocalVaultBrokerClient('https://127.0.0.1:30135', { serviceId: 'sulla-tools', serviceToken: 'fixture' }, transport, transport, () => provider.invalidatePrincipalCache());
    provider.configureCredentialBroker(broker);
    expect(await provider.getLocalVaultPrincipalId()).toBe('123e4567-e89b-42d3-a456-426614174000');
    await expect(broker.status()).rejects.toMatchObject({ status: 423 });
    expect(await provider.getLocalVaultPrincipalId()).toBe('123e4567-e89b-42d3-a456-426614174001');
  });

  it('reuses a cached principal within the TTL and re-checks status after a 423 invalidation', async() => {
    // risk: permissions — a vault that locked after we cached identity must be rechecked, not served from cache.
    const provider = new VaultBrokerServiceProvider({ SULLA_VAULT_BROKER_TOKEN: 'fixture', SULLA_VAULT_BROKER_SERVICE_ID: 'sulla-tools' }, () => false);
    const broker = { status: vi.fn()
      .mockResolvedValueOnce({ unlocked: true, principalId: '123e4567-e89b-42d3-a456-426614174000' })
      .mockResolvedValueOnce({ unlocked: false })
      .mockResolvedValueOnce({ unlocked: true, principalId: '123e4567-e89b-42d3-a456-426614174001' }) };
    provider.configureCredentialBroker(broker as never);

    expect(await provider.getLocalVaultPrincipalId()).toBe('123e4567-e89b-42d3-a456-426614174000');
    expect(await provider.getLocalVaultPrincipalId()).toBe('123e4567-e89b-42d3-a456-426614174000');
    expect(broker.status).toHaveBeenCalledTimes(1);

    // The client's 423 hook invalidates the cache; the next call re-fetches status and sees the lock.
    provider.invalidatePrincipalCache();
    await expect(provider.getLocalVaultPrincipalId()).rejects.toMatchObject({ code: 'vault_locked', status: 423 });
    expect(broker.status).toHaveBeenCalledTimes(2);

    // Once unlocked again, the next call caches the new principal.
    expect(await provider.getLocalVaultPrincipalId()).toBe('123e4567-e89b-42d3-a456-426614174001');
    expect(broker.status).toHaveBeenCalledTimes(3);
  });

  it('re-checks status after TTL expiry and rejects with vault_locked when the vault is now locked', async() => {
    // risk: permissions — a cached principal must not outlive its TTL once the vault locks.
    vi.useFakeTimers();
    try {
      const provider = new VaultBrokerServiceProvider({ SULLA_VAULT_BROKER_TOKEN: 'fixture', SULLA_VAULT_BROKER_SERVICE_ID: 'sulla-tools' }, () => false);
      const broker = { status: vi.fn()
        .mockResolvedValueOnce({ unlocked: true, principalId: '123e4567-e89b-42d3-a456-426614174000' })
        .mockResolvedValueOnce({ unlocked: false }) };
      provider.configureCredentialBroker(broker as never);

      expect(await provider.getLocalVaultPrincipalId()).toBe('123e4567-e89b-42d3-a456-426614174000');
      await vi.advanceTimersByTimeAsync(60_000);
      await expect(provider.getLocalVaultPrincipalId()).rejects.toMatchObject({ code: 'vault_locked', status: 423 });
      expect(broker.status).toHaveBeenCalledTimes(2);
    } finally { vi.useRealTimers(); }
  });

  // risk: cancellation isolation — one birth abort must not cancel another caller's shared principal lookup.
  it('detaches an aborted caller while another caller receives the shared principal lookup', async() => {
    const provider = new VaultBrokerServiceProvider({ SULLA_VAULT_BROKER_TOKEN: 'fixture', SULLA_VAULT_BROKER_SERVICE_ID: 'sulla-tools' }, () => false);
    let finishStatus!: (status: { unlocked: boolean; principalId: string }) => void;
    const broker = { status: vi.fn((_signal?: AbortSignal) => new Promise<{ unlocked: boolean; principalId: string }>(resolve => { finishStatus = resolve })) };
    provider.configureCredentialBroker(broker as never);
    const abortA = new AbortController();
    const first = provider.getLocalVaultPrincipalId(abortA.signal);
    const second = provider.getLocalVaultPrincipalId();
    abortA.abort();

    await expect(first).rejects.toMatchObject({ name: 'AbortError' });
    finishStatus({ unlocked: true, principalId: '123e4567-e89b-42d3-a456-426614174000' });
    await expect(second).resolves.toBe('123e4567-e89b-42d3-a456-426614174000');
    expect(broker.status).toHaveBeenCalledOnce();
    expect(broker.status.mock.calls[0][0]).toBeInstanceOf(AbortSignal);
    expect(broker.status.mock.calls[0][0]).not.toBe(abortA.signal);
  });

  // risk: request cancellation — an aborted caller must receive AbortError without cancelling the shared vault read.
  it('surfaces an individual caller abort while leaving the shared principal lookup available', async() => {
    const provider = new VaultBrokerServiceProvider({ SULLA_VAULT_BROKER_TOKEN: 'fixture', SULLA_VAULT_BROKER_SERVICE_ID: 'sulla-tools' }, () => false);
    let finishStatus!: (status: { unlocked: boolean; principalId: string }) => void;
    const broker = { status: vi.fn(() => new Promise<{ unlocked: boolean; principalId: string }>(resolve => { finishStatus = resolve })) };
    provider.configureCredentialBroker(broker as never);
    const abortB = new AbortController();
    const cancelled = provider.getLocalVaultPrincipalId(abortB.signal);
    const detached = provider.getLocalVaultPrincipalId();
    abortB.abort();

    await expect(cancelled).rejects.toMatchObject({ name: 'AbortError' });
    finishStatus({ unlocked: true, principalId: '123e4567-e89b-42d3-a456-426614174001' });
    await expect(detached).resolves.toBe('123e4567-e89b-42d3-a456-426614174001');
    expect(broker.status).toHaveBeenCalledOnce();
  });

  // risk: permission/cache integrity — a hung shared status request must time out, free its slot, and never overwrite or invalidate a replacement cache entry.
  it.each(['late success', 'late 401', 'late 423'] as const)(
    'bounds the shared lookup and ignores %s after another caller caches a principal', async(lateResult) => {
      vi.useFakeTimers();
      try {
        const provider = new VaultBrokerServiceProvider(
          { SULLA_VAULT_BROKER_TOKEN: 'fixture', SULLA_VAULT_BROKER_SERVICE_ID: 'sulla-tools' }, () => false, 25,
        );
        let finishOld!: (status: { unlocked: boolean; principalId: string }) => void;
        let failOld!: (error: Error) => void;
        const broker = { status: vi.fn()
          .mockImplementationOnce(() => new Promise<{ unlocked: boolean; principalId: string }>((resolve, reject) => {
            finishOld = resolve;
            failOld = reject;
          }))
          .mockResolvedValueOnce({ unlocked: true, principalId: '123e4567-e89b-42d3-a456-426614174002' }) };
        provider.configureCredentialBroker(broker as never);
        const callerAbort = new AbortController();
        const callerA = provider.getLocalVaultPrincipalId(callerAbort.signal);
        const callerB = provider.getLocalVaultPrincipalId();
        const callerBResult = callerB.then(value => ({ value }), error => ({ error }));
        callerAbort.abort();
        await expect(callerA).rejects.toMatchObject({ name: 'AbortError' });
        await vi.advanceTimersByTimeAsync(25);
        await expect(callerBResult).resolves.toMatchObject({ error: { status: 503, code: 'vault_unavailable' } });

        await expect(provider.getLocalVaultPrincipalId()).resolves.toBe('123e4567-e89b-42d3-a456-426614174002');
        if (lateResult === 'late success') {
          finishOld({ unlocked: true, principalId: '123e4567-e89b-42d3-a456-426614174003' });
        } else {
          failOld(Object.assign(new Error('late vault status failure'), {
            status: lateResult === 'late 401' ? 401 : 423,
            code: lateResult === 'late 401' ? 'invalid_caller_identity' : 'vault_locked',
          }));
        }
        await Promise.resolve();
        await Promise.resolve();
        await expect(provider.getLocalVaultPrincipalId()).resolves.toBe('123e4567-e89b-42d3-a456-426614174002');
        expect(broker.status).toHaveBeenCalledTimes(2);
      } finally { vi.useRealTimers(); }
    },
  );

  // risk: permission/cache integrity — identity loading can outlive the deadline; it must not dispatch status after cancellation or evict the next successful cache.
  it('does not dispatch status when the shared deadline expires during identity loading', async() => {
    vi.useFakeTimers();
    try {
      const provider = new VaultBrokerServiceProvider(
        { SULLA_VAULT_BROKER_TOKEN: 'fixture', SULLA_VAULT_BROKER_SERVICE_ID: 'sulla-tools' }, () => false, 25,
      );
      let finishIdentity!: (identity: { serviceId: string; serviceToken: string }) => void;
      const identity = vi.fn()
        .mockImplementationOnce(() => new Promise<{ serviceId: string; serviceToken: string }>(resolve => { finishIdentity = resolve }))
        .mockResolvedValueOnce({ serviceId: 'sulla-tools', serviceToken: 'fixture' });
      const transport = vi.fn(async() => Response.json({
        unlocked: true, principalId: '123e4567-e89b-42d3-a456-426614174004',
      }));
      const broker = new LocalVaultBrokerClient('https://127.0.0.1:30135', identity, transport, transport, () => provider.invalidatePrincipalCache());
      provider.configureCredentialBroker(broker);
      const expired = provider.getLocalVaultPrincipalId();
      const expiredResult = expired.then(value => ({ value }), error => ({ error }));
      await vi.advanceTimersByTimeAsync(25);
      await expect(expiredResult).resolves.toMatchObject({ error: { status: 503, code: 'vault_unavailable' } });
      finishIdentity({ serviceId: 'sulla-tools', serviceToken: 'fixture' });
      await Promise.resolve();
      await Promise.resolve();
      expect(transport).not.toHaveBeenCalled();

      await expect(provider.getLocalVaultPrincipalId()).resolves.toBe('123e4567-e89b-42d3-a456-426614174004');
      expect(transport).toHaveBeenCalledOnce();
    } finally { vi.useRealTimers(); }
  });
});
