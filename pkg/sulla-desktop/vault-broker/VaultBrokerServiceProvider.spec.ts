// SPDX-License-Identifier: GPL-2.0-or-later
import { describe, expect, it, vi } from 'vitest';
import { VaultBrokerServiceProvider } from './VaultBrokerServiceProvider';
import { LocalVaultBrokerClient } from './index';

describe('LocalVaultBrokerClient stream routing', () => {
  // Story: AI and tool streams stop at the local Vault trust boundary instead of following a forged provider redirect
  // Asked: 2026-12-15 · Source: epic #3921 test brief
  // Catches: the shared broker client allowing its transport to follow a cross-origin provider redirect automatically
  it('uses manual redirect handling for an ordinary provider stream', async() => {
    const stream = vi.fn(async() => new Response('provider response'));
    const client = new LocalVaultBrokerClient(
      'https://127.0.0.1:30135',
      { serviceId: 'sulla-tools', serviceToken: 'fixture' },
      vi.fn(async() => new Response('{}')),
      stream,
    );

    await client.executeStream({
      claims: { sub: 'synthetic-user', agent_id: 'synthetic-agent', pod_id: 'synthetic-pod' },
      operation: 'provider.api',
      ref: { integrationId: 'openai', accountId: 'synthetic-account' },
      url: 'https://api.openai.com/v1/responses',
      method: 'POST',
      injections: [],
      responseType: 'stream',
    });

    expect(stream).toHaveBeenCalledOnce();
    expect(stream).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ redirect: 'manual' }));
  });

  it('sends relay event responses through the stream transport', async() => {
    // risk: availability — lifetime relay sockets must not exhaust the control pool.
    const control = vi.fn(async() => new Response('{}'));
    const stream = vi.fn(async() => new Response('{}'));
    const client = new LocalVaultBrokerClient('https://127.0.0.1:30135', { serviceId: 'sulla-tools', serviceToken: 'fixture' }, control, stream);
    await client.relayEvents('relay-1');
    expect(control).not.toHaveBeenCalled();
    expect(stream).toHaveBeenCalledTimes(1);
  });

  it('decodes relay event lines larger than 4 MiB without refusing the response', async() => {
    // risk: response integrity — a large event payload must not be truncated or rejected by a Desktop response cap.
    const payload = 'x'.repeat(4 * 1024 * 1024 + 1);
    const stream = vi.fn(async() => new Response(`${ JSON.stringify({ sequence: 1, type: 'message', payload }) }\n`, {
      headers: { 'content-type': 'application/x-ndjson' },
    }));
    const client = new LocalVaultBrokerClient(
      'https://127.0.0.1:30135', { serviceId: 'sulla-tools', serviceToken: 'fixture' }, vi.fn(async() => new Response('{}')), stream,
    );
    const events: Array<{ sequence: number; type: string; payload: unknown }> = [];
    for await (const event of client.relayEventStream('relay-1')) events.push(event);

    expect(events).toEqual([{ sequence: 1, type: 'message', payload }]);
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
});
