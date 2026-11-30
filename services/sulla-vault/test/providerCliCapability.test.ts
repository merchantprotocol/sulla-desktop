// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { createHash } from 'node:crypto';
import { createServer, type Server } from 'node:http';
import { readFile } from 'node:fs/promises';

import { PGlite } from '@electric-sql/pglite';
import express from 'express';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import type { VaultConfig } from '../src/config.js';
import { ProviderCliRoutes } from '../src/http/ProviderCliRoutes.js';
import { VaultRequestInput } from '../src/http/VaultRequestInput.js';
import { VaultRequestPipeline } from '../src/http/VaultRequestPipeline.js';
import {
  NodeProviderCliCapabilityTokens, ProviderCliCapabilityService,
  type ProviderCliCapabilityAuthority, type ProviderCliCapabilityClock,
  type ProviderCliCapabilityTokens as ProviderCliTokenPort, type ProviderCliLeaseInput,
} from '../src/localAuthority/ProviderCliCapabilityService.js';
import type { ProviderCliExecutionInput, ProviderCliExecutionPort } from '../src/localAuthority/ProviderCliExecution.js';
import { VaultCallInstrumentation } from '../src/observability/VaultCallInstrumentation.js';
import { LocalVaultError } from '../src/localAuthority/LocalVaultError.js';
import { PostgresProviderCliLeaseRepository } from '../src/repositories/PostgresProviderCliLeaseRepository.js';

const SYNTHETIC_CAPABILITY_MARKER = 'synthetic_capability_marker'.padEnd(43, 'x');
const DESKTOP_SERVICE_TOKEN = 'synthetic_desktop_service_token';
const vaultConfig: VaultConfig = {
  mode: 'desktop', port: 8787, databaseUrl: 'postgres://synthetic.test/vault', extensionOrigins: [],
  approvalServiceId: 'desktop-test', approvalServiceToken: DESKTOP_SERVICE_TOKEN,
};

class PgliteQueryable {
  unavailable = false;
  constructor(private readonly database: PGlite) {}

  async query(text: string, params?: unknown[]): Promise<unknown> {
    if (this.unavailable) throw new Error('synthetic_database_unavailable');
    if (!params || params.length === 0) {
      const results = await this.database.exec(text);
      const last = results[results.length - 1] as { rows?: unknown[]; affectedRows?: number } | undefined;
      return { rows: last?.rows ?? [], rowCount: last?.affectedRows ?? last?.rows?.length ?? 0 };
    }
    const result = await this.database.query(text, params);
    return { rows: result.rows, rowCount: result.affectedRows ?? result.rows.length };
  }
}

class TestCapabilityClock implements ProviderCliCapabilityClock {
  constructor(private time = 1_800_000_000_000) {}
  now(): number { return this.time; }
  advance(milliseconds: number): void { this.time += milliseconds; }
  reset(): void { this.time = 1_800_000_000_000; }
}

class TestCapabilityTokens implements ProviderCliTokenPort {
  private sequence = 0;
  private readonly systemTokens = new NodeProviderCliCapabilityTokens();
  create(): string {
    if (this.sequence++ === 0) return SYNTHETIC_CAPABILITY_MARKER;
    return `synthetic_capability_${String(this.sequence).padStart(3, '0')}`.padEnd(43, 'x');
  }
  hash(token: string): string { return this.systemTokens.hash(token); }
}

class TestCapabilityAuthority implements ProviderCliCapabilityAuthority {
  generation = 7;
  unlocked = true;
  accountChecks = 0;
  readonly validAccounts = new Set([
    'anthropic/anthropic/claude-account/api_key',
    'openai/codex/codex-account/chatgpt_oauth',
    'openai/openai/openai-account/api_key',
  ]);

  reset(): void { this.generation = 7; this.unlocked = true; this.accountChecks = 0; }

  requireDesktopIdentity(serviceId: string, token: string | undefined): void {
    if (serviceId !== 'desktop-test' || token !== DESKTOP_SERVICE_TOKEN) {
      throw new LocalVaultError('invalid_service_identity', 401, 'Desktop service identity is invalid');
    }
  }

  currentVaultIdentity(): { subjectId: string; generation: number } {
    if (!this.unlocked) throw new LocalVaultError('vault_locked', 423, 'Vault is locked');
    return { subjectId: 'synthetic-subject', generation: this.generation };
  }

  requireGeneration(generation: number): void {
    if (!this.unlocked || generation !== this.generation) throw new LocalVaultError('vault_locked', 423, 'Vault generation changed');
  }

  async assertProviderAccountBinding(binding: {
    subjectId: string; provider: string; integrationId: string; accountId: string; authMode: string;
  }): Promise<void> {
    this.accountChecks += 1;
    const key = `${ binding.provider }/${ binding.integrationId }/${ binding.accountId }/${ binding.authMode }`;
    if (binding.subjectId !== 'synthetic-subject' || !this.validAccounts.has(key)) {
      throw new LocalVaultError('provider_cli_lease_denied', 403, 'Provider CLI capability is not authorized');
    }
  }
}

class SyntheticProviderExecutor implements ProviderCliExecutionPort {
  readonly calls: ProviderCliExecutionInput[] = [];

  async executeProviderCli(input: ProviderCliExecutionInput, sink: import('../src/localAuthority/LocalAuthorityTypes.js').BrokerStreamSink): Promise<void> {
    this.calls.push(input);
    sink.start(200, {
      'content-type': 'text/event-stream; charset=utf-8',
      authorization: SYNTHETIC_CAPABILITY_MARKER,
      'x-api-key': SYNTHETIC_CAPABILITY_MARKER,
      'content-length': '999',
    });
    sink.write(Buffer.from('data: [DONE]\n\n'));
    sink.end();
  }
}

class ProviderCliTestHarness {
  readonly database = new PGlite();
  readonly authority = new TestCapabilityAuthority();
  readonly clock = new TestCapabilityClock();
  readonly executor = new SyntheticProviderExecutor();
  readonly callLines: string[] = [];
  readonly calls = new VaultCallInstrumentation(line => this.callLines.push(line));
  readonly queryable = new PgliteQueryable(this.database);
  readonly service = new ProviderCliCapabilityService(
    new PostgresProviderCliLeaseRepository(this.queryable as never),
    this.authority,
    new TestCapabilityTokens(),
    this.clock,
  );
  private server?: Server;
  private baseUrl?: string;

  async start(): Promise<void> {
    await this.database.exec(await readFile(new URL('../migrations/022_provider_cli_capabilities.sql', import.meta.url), 'utf8'));
    const app = express();
    this.calls.register(app);
    new ProviderCliRoutes(this.service, this.executor, new VaultRequestInput(vaultConfig), this.calls).register(app);
    new VaultRequestPipeline(vaultConfig).register(app);
    app.use((error: unknown, _request: express.Request, response: express.Response, _next: express.NextFunction) => {
      if (error instanceof LocalVaultError) response.status(error.status).json({ error: error.code, message: error.message });
      else response.status(500).json({ error: 'internal_error' });
    });
    this.server = createServer(app);
    this.calls.attach(this.server);
    await new Promise<void>(resolve => this.server!.listen(0, '127.0.0.1', resolve));
    const address = this.server.address();
    if (!address || typeof address === 'string') throw new Error('Test server did not bind');
    this.baseUrl = `http://127.0.0.1:${ address.port }`;
  }

  url(path: string): string { return `${ this.baseUrl }${ path }`; }

  async close(): Promise<void> {
    if (this.server?.listening) {
      this.server.closeAllConnections();
      await new Promise<void>((resolve, reject) => this.server!.close(error => error ? reject(error) : resolve()));
    }
    await this.database.close();
  }

  async reset(): Promise<void> {
    await this.database.query('DELETE FROM provider_cli_leases');
    this.queryable.unavailable = false;
    this.authority.reset();
    this.clock.reset();
    this.executor.calls.length = 0;
    this.callLines.length = 0;
  }

  async mint(input: Partial<ProviderCliLeaseInput> = {}): Promise<{ leaseId: string; capability: string; expiresAt: string }> {
    const response = await this.mintResponse(input);
    if (!response.ok) throw new Error(`Unexpected mint status ${ response.status }`);
    return await response.json() as { leaseId: string; capability: string; expiresAt: string };
  }

  async mintResponse(input: Partial<ProviderCliLeaseInput> = {}): Promise<Response> {
    return await fetch(this.url('/v1/desktop/provider-cli/leases'), {
      method: 'POST', headers: this.desktopHeaders(),
      body: JSON.stringify({
        agentId: 'agent-a', jobId: 'job-a', containerId: 'container-a',
        provider: 'openai', integrationId: 'codex', accountId: 'codex-account',
        authMode: 'chatgpt_oauth', operations: ['openai.responses'], ...input,
      }),
    });
  }

  async providerCall(
    path = '/v1/provider-cli/openai/v1/responses',
    capability = SYNTHETIC_CAPABILITY_MARKER,
    body: unknown = { model: 'synthetic-model', stream: true },
    provider: 'openai' | 'anthropic' = 'openai',
  ): Promise<Response> {
    const headers: Record<string, string> = { 'content-type': 'application/json', 'x-sulla-call-id': '123e4567-e89b-42d3-a456-426614174000' };
    if (provider === 'anthropic') headers['x-api-key'] = capability;
    else headers.authorization = `Bearer ${ capability }`;
    return await fetch(this.url(path), { method: 'POST', headers, body: JSON.stringify(body) });
  }

  async persistedLeaseRows(): Promise<Array<Record<string, unknown>>> {
    const result = await this.database.query('SELECT * FROM provider_cli_leases ORDER BY issued_at');
    return result.rows as Array<Record<string, unknown>>;
  }

  private desktopHeaders(): Record<string, string> {
    return {
      'content-type': 'application/json',
      'x-sulla-service-id': 'desktop-test',
      authorization: `Bearer ${ DESKTOP_SERVICE_TOKEN }`,
    };
  }
}

let activeHarness: ProviderCliTestHarness;
beforeAll(async() => {
  activeHarness = new ProviderCliTestHarness();
  await activeHarness.start();
});
beforeEach(async() => {
  await activeHarness.reset();
  vi.restoreAllMocks();
});
afterAll(async() => { await activeHarness.close(); });

describe('provider CLI capability lease routes', () => {
  it('mints a one-time capability and persists only its SHA-256 hash', async() => {
    // risk: credential custody — a capability is a short-lived authenticator and must never persist in plaintext.
    const harness = activeHarness;
    const response = await harness.mintResponse();
    expect(response.status).toBe(201);
    expect(response.headers.get('cache-control')).toBe('no-store');
    const minted = await response.json() as { leaseId: string; capability: string; expiresAt: string };
    expect(minted.capability).toBe(SYNTHETIC_CAPABILITY_MARKER);
    expect(minted.leaseId).toMatch(/^[0-9a-f-]{36}$/i);
    const [row] = await harness.persistedLeaseRows();
    expect(row.token_hash).toBe(createHash('sha256').update(minted.capability).digest('hex'));
    expect(JSON.stringify(row)).not.toContain(minted.capability);
    expect(row).not.toHaveProperty('capability');

  });

  it('renews without rotating or returning the capability, then revokes idempotently', async() => {
    // risk: authorization lifecycle — renewal must not rotate a token implicitly; job shutdown revokes immediately.
    const harness = activeHarness;
    const minted = await harness.mint();
    const renewResponse = await fetch(harness.url(`/v1/desktop/provider-cli/leases/${ minted.leaseId }/renew`), {
      method: 'POST', headers: { 'x-sulla-service-id': 'desktop-test', authorization: `Bearer ${ DESKTOP_SERVICE_TOKEN }` },
    });
    expect(renewResponse.status).toBe(200);
    const renewed = await renewResponse.json() as Record<string, unknown>;
    expect(renewed.leaseId).toBe(minted.leaseId);
    expect(renewed.expiresAt).toBeTruthy();
    expect(renewed).not.toHaveProperty('capability');

    harness.authority.unlocked = false;
    const first = await fetch(harness.url(`/v1/desktop/provider-cli/leases/${ minted.leaseId }`), {
      method: 'DELETE', headers: { 'x-sulla-service-id': 'desktop-test', authorization: `Bearer ${ DESKTOP_SERVICE_TOKEN }` },
    });
    const second = await fetch(harness.url(`/v1/desktop/provider-cli/leases/${ minted.leaseId }`), {
      method: 'DELETE', headers: { 'x-sulla-service-id': 'desktop-test', authorization: `Bearer ${ DESKTOP_SERVICE_TOKEN }` },
    });
    expect([first.status, second.status]).toEqual([204, 204]);
    expect((await harness.persistedLeaseRows())[0].revoked_at).not.toBeNull();
  });

  it('requires Desktop lifecycle authentication and refuses a wrong vault account before minting', async() => {
    // risk: authorization — agent-facing identities must never mint or revoke capabilities.
    const harness = activeHarness;
    const unauthenticated = await fetch(harness.url('/v1/desktop/provider-cli/leases'), {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ agentId: 'agent-a', jobId: 'job-a', containerId: 'container-a', provider: 'openai', integrationId: 'codex', accountId: 'codex-account', authMode: 'chatgpt_oauth', operations: ['openai.responses'] }),
    });
    expect(unauthenticated.status).toBe(401);
    const wrongAccount = await harness.mintResponse({ accountId: 'another-account' });
    expect(wrongAccount.status).toBe(403);
    expect(await harness.persistedLeaseRows()).toHaveLength(0);
  });

  it('rejects unauthorized grant/path/body states before calling the provider executor', async() => {
    // risk: tenant isolation — a token for one exact integration account cannot select another provider/account.
    const harness = activeHarness;
    const codex = await harness.mint();
    const wrongAccount = await harness.providerCall(
      '/v1/provider-cli/openai/v1/responses', codex.capability, { model: 'synthetic', account_id: 'other-account' },
    );
    expect(wrongAccount.status).toBe(403);

    const wrongProvider = await harness.providerCall(
      '/v1/provider-cli/anthropic/v1/messages', codex.capability, { model: 'synthetic', stream: true }, 'anthropic',
    );
    expect(wrongProvider.status).toBe(403);

    harness.clock.advance(ProviderCliCapabilityService.LEASE_TTL_MS + 1);
    const expired = await harness.providerCall('/v1/provider-cli/openai/v1/responses', codex.capability);
    expect(expired.status).toBe(403);
    expect(harness.executor.calls).toHaveLength(0);

    const fresh = await harness.mint({ agentId: 'agent-b', jobId: 'job-b', containerId: 'container-b' });
    const revokedResponse = await fetch(harness.url(`/v1/desktop/provider-cli/leases/${ fresh.leaseId }`), {
      method: 'DELETE', headers: { 'x-sulla-service-id': 'desktop-test', authorization: `Bearer ${ DESKTOP_SERVICE_TOKEN }` },
    });
    expect(revokedResponse.status).toBe(204);
    expect((await harness.providerCall('/v1/provider-cli/openai/v1/responses', fresh.capability)).status).toBe(403);

    const live = await harness.mint({ agentId: 'agent-c', jobId: 'job-c', containerId: 'container-c' });
    harness.authority.generation += 1;
    expect((await harness.providerCall('/v1/provider-cli/openai/v1/responses', live.capability)).status).toBe(423);
    expect(harness.executor.calls).toHaveLength(0);
  });

  it('streams provider-shaped responses while stripping the capability from upstream headers and logs', async() => {
    // risk: secret exposure — the CLI capability must not be visible to the upstream, output, or logs.
    const harness = activeHarness;
    const minted = await harness.mint();
    const logs: string[] = [];
    const info = vi.spyOn(console, 'info').mockImplementation((...values) => { logs.push(values.join(' ')); });
    const response = await harness.providerCall('/v1/provider-cli/openai/v1/responses', minted.capability);
    expect(response.status).toBe(200);
    expect(response.headers.get('x-sulla-call-id')).toBe('123e4567-e89b-42d3-a456-426614174000');
    expect(response.headers.get('content-type')).toContain('text/event-stream');
    expect(await response.text()).toBe('data: [DONE]\n\n');
    expect(harness.executor.calls).toHaveLength(1);
    expect(harness.executor.calls[0].headers).not.toHaveProperty('authorization');
    expect(harness.executor.calls[0].headers).not.toHaveProperty('x-api-key');
    expect(JSON.stringify(harness.executor.calls[0].headers)).not.toContain(minted.capability);
    expect(JSON.stringify(logs)).not.toContain(minted.capability);
    expect(info).toHaveBeenCalledTimes(0);

    const anthropic = await harness.mint({
      provider: 'anthropic', integrationId: 'anthropic', accountId: 'claude-account',
      authMode: 'api_key', operations: ['anthropic.messages'],
    });
    const anthropicResponse = await harness.providerCall(
      '/v1/provider-cli/anthropic/v1/messages', anthropic.capability, { model: 'synthetic-claude', stream: true }, 'anthropic',
    );
    expect(anthropicResponse.status).toBe(200);
    expect(anthropicResponse.headers.get('content-type')).toContain('text/event-stream');
    expect(await anthropicResponse.text()).toBe('data: [DONE]\n\n');
    expect(harness.executor.calls[1].operation).toBe('anthropic.messages');
    expect(harness.executor.calls[1].headers).not.toHaveProperty('x-api-key');
    expect(harness.executor.calls[1].headers).not.toHaveProperty('authorization');
  });

  it('reuses the vault call timeline and response correlation id on direct provider routes', async() => {
    // risk: observability — direct CLI traffic must use the same per-call timing record as broker calls.
    const harness = activeHarness;
    const minted = await harness.mint();
    const response = await harness.providerCall('/v1/provider-cli/openai/v1/responses', minted.capability);
    await response.text();
    expect(response.headers.get('x-sulla-call-id')).toBe('123e4567-e89b-42d3-a456-426614174000');
    expect(harness.callLines).toHaveLength(1);
    expect(harness.callLines[0]).toContain('123e4567-e89b-42d3-a456-426614174000');
    expect(harness.callLines[0]).toContain('"status":200');
    expect(harness.calls.metrics.snapshot()).toEqual({ inFlightCalls: 0, inFlightStreams: 0 });
  });

  it('fails fast with 503 when the hashed lease repository is unavailable', async() => {
    // risk: fail-closed authorization — repository outages must not bypass the lease check.
    const harness = activeHarness;
    const minted = await harness.mint();
    harness.queryable.unavailable = true;
    const response = await harness.providerCall('/v1/provider-cli/openai/v1/responses', 'q'.repeat(43));
    expect(response.status).toBe(503);
    expect(harness.executor.calls).toHaveLength(0);
  });

  it('refuses malformed and oversized JSON before the generic parser without blocking the next call', async() => {
    // risk: availability — hostile bodies must stop at the provider-specific gate and not monopolize ingress.
    const harness = activeHarness;
    const minted = await harness.mint();
    const malformed = await fetch(harness.url('/v1/provider-cli/openai/v1/responses'), {
      method: 'POST', headers: { authorization: `Bearer ${ minted.capability }`, 'content-type': 'application/json' }, body: '{broken-json',
    });
    expect(malformed.status).toBe(400);

    const oversized = await fetch(harness.url('/v1/provider-cli/openai/v1/responses'), {
      method: 'POST', headers: { authorization: `Bearer ${ minted.capability }`, 'content-type': 'application/json' },
      body: Buffer.alloc(ProviderCliRoutes.MAX_BODY_BYTES + 1, 0x20),
    });
    expect(oversized.status).toBe(413);
    expect((await harness.providerCall('/v1/provider-cli/openai/v1/responses', minted.capability)).status).toBe(200);
  });
});
