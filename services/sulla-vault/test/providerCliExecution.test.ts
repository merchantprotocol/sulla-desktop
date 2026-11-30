// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { describe, expect, it, vi } from 'vitest';

import type { BrokerExecuteRequest } from '../src/contracts.js';
import type { CallTimeline } from '../src/observability/CallTimeline.js';
import { BrokerExecutionService } from '../src/localAuthority/BrokerExecutionService.js';
import type { BrokerStreamSink, PreparedBrokerRequest } from '../src/localAuthority/LocalAuthorityTypes.js';
import type { LocalAuthorityHost } from '../src/localAuthority/LocalAuthorityHost.js';
import type { ProviderCliLeaseGrant, ProviderCliOperation } from '../src/localAuthority/ProviderCliCapabilityService.js';
import type { ProviderCliExecutionInput } from '../src/localAuthority/ProviderCliExecution.js';

class SyntheticProviderStream {
  readonly requests: BrokerExecuteRequest[] = [];

  async sendStream(
    _prepared: PreparedBrokerRequest,
    request: BrokerExecuteRequest,
    sink: BrokerStreamSink,
    _timeline?: CallTimeline,
  ): Promise<void> {
    this.requests.push(request);
    sink.start(200, { 'content-type': 'text/event-stream; charset=utf-8' });
    sink.write(Buffer.from('data: synthetic-upstream\n\n'));
    sink.end();
  }
}

class CapturingBrokerHost {
  readonly upstream = new SyntheticProviderStream();
  readonly brokerRequests: BrokerExecuteRequest[] = [];
  readonly parts = {
    brokerRequests: {
      validateBrokerRequestIdentity: vi.fn(),
      prepareBrokerRequest: async(input: BrokerExecuteRequest): Promise<PreparedBrokerRequest> => {
        this.brokerRequests.push(input);
        const target = Object.assign(new URL(input.url), { pinnedAddress: '127.0.0.1', pinnedFamily: 4 as const });
        return { target, headers: input.headers ?? {}, body: input.body, secrets: [], generation: 7, maxRequestBytes: 32 * 1024 * 1024 };
      },
    },
    streams: this.upstream,
    brokerAudit: { audit: vi.fn(), auditBrokerDenial: vi.fn() },
  };
  readonly config = { brokerServiceId: 'sulla-tools', brokerServiceToken: 'synthetic-broker-service-token' };
}

class CollectingProviderResponse implements BrokerStreamSink {
  status = 0;
  readonly headers: Record<string, string> = {};
  readonly chunks: Buffer[] = [];
  ended = false;

  start(status: number, headers: Record<string, string>): void { this.status = status; Object.assign(this.headers, headers); }
  write(chunk: Buffer): boolean { this.chunks.push(chunk); return true; }
  onceDrain(callback: () => void): void { callback(); }
  end(): void { this.ended = true; }
  destroy(error: Error): void { throw error; }
  onAbort(_callback: () => void): void {}
}

class ProviderCliExecutionFixture {
  readonly host = new CapturingBrokerHost();
  readonly service = new BrokerExecutionService(this.host as unknown as LocalAuthorityHost);
  readonly sink = new CollectingProviderResponse();

  async execute(input: ProviderCliExecutionInput): Promise<void> {
    await this.service.executeProviderCli(input, this.sink);
  }

  input(grant: ProviderCliLeaseGrant, operation: ProviderCliOperation): ProviderCliExecutionInput {
    return {
      grant, operation, body: { model: 'synthetic-model', stream: true },
      headers: { 'content-type': 'application/json', accept: 'text/event-stream' },
      callId: '123e4567-e89b-42d3-a456-426614174000', signal: new AbortController().signal,
    };
  }
}

function syntheticGrant(overrides: Partial<ProviderCliLeaseGrant>): ProviderCliLeaseGrant {
  return {
    leaseId: 'lease-1', subjectId: 'synthetic-subject', agentId: 'synthetic-agent', jobId: 'synthetic-job',
    containerId: 'synthetic-container', provider: 'openai', integrationId: 'openai', accountId: 'account-a',
    authMode: 'api_key', operations: ['openai.responses'], generation: 7, issuedAt: 1, expiresAt: 10_000,
    ...overrides,
  };
}

describe('BrokerExecutionService provider CLI adapter', () => {
  it.each([
    {
      name: 'Anthropic Messages', operation: 'anthropic.messages' as const,
      grant: syntheticGrant({ provider: 'anthropic', integrationId: 'anthropic', operations: ['anthropic.messages'] }),
      url: 'https://api.anthropic.com/v1/messages',
      injections: [{ field: 'api_key', target: 'header', name: 'x-api-key', scheme: 'raw' }],
    },
    {
      name: 'OpenAI Responses', operation: 'openai.responses' as const,
      grant: syntheticGrant({}), url: 'https://api.openai.com/v1/responses',
      injections: [{ field: 'api_key', target: 'header', name: 'authorization', scheme: 'Bearer' }],
    },
  ])('streams $name through the broker request preparation seam', async({ operation, grant, url, injections }) => {
    // risk: secret exposure — provider credentials are described only as vault-side injections, never as CLI headers.
    const fixture = new ProviderCliExecutionFixture();
    await fixture.execute(fixture.input(grant, operation));
    const request = fixture.host.brokerRequests[0];
    expect(request.url).toBe(url);
    expect(request.operation).toBe('provider.cli');
    expect(request.responseType).toBe('stream');
    expect(request.claims).toMatchObject({
      sub: grant.subjectId, agent_id: grant.agentId, pod_id: grant.containerId, job_id: grant.jobId,
      credential_scope: { integration_id: grant.integrationId, account_id: grant.accountId },
    });
    expect(request.injections).toEqual(injections);
    expect(request.headers).not.toHaveProperty('authorization');
    expect(request.headers).not.toHaveProperty('x-api-key');
    expect(request.headers?.['x-sulla-call-id']).toBe('123e4567-e89b-42d3-a456-426614174000');
    expect(fixture.host.upstream.requests).toHaveLength(1);
    expect(fixture.sink.status).toBe(200);
    expect(Buffer.concat(fixture.sink.chunks).toString()).toBe('data: synthetic-upstream\n\n');
    expect(fixture.sink.ended).toBe(true);
  });

  it('maps Codex Responses only to the bound ChatGPT OAuth account', async() => {
    // risk: tenant isolation — a Codex lease must use the ChatGPT Codex origin and account-specific token routing.
    const fixture = new ProviderCliExecutionFixture();
    const grant = syntheticGrant({
      provider: 'openai', integrationId: 'codex', accountId: 'codex-account', authMode: 'chatgpt_oauth',
      operations: ['openai.responses'],
    });
    await fixture.execute(fixture.input(grant, 'openai.responses'));
    const request = fixture.host.brokerRequests[0];
    expect(request.url).toBe('https://chatgpt.com/backend-api/codex/responses');
    expect(request.ref).toEqual({ integrationId: 'codex', accountId: 'codex-account' });
    expect(request.injections).toEqual([
      { field: 'access_token', target: 'header', name: 'authorization', scheme: 'Bearer' },
      { field: 'chatgpt_account_id', target: 'header', name: 'chatgpt-account-id', scheme: 'raw' },
    ]);
  });

  it('refuses an operation-provider mismatch before broker preparation', async() => {
    // risk: authorization — a valid lease cannot be retargeted to another provider operation.
    const fixture = new ProviderCliExecutionFixture();
    const grant = syntheticGrant({ provider: 'anthropic', integrationId: 'anthropic', operations: ['anthropic.messages'] });
    await expect(fixture.execute(fixture.input(grant, 'openai.responses'))).rejects.toMatchObject({ code: 'provider_cli_lease_denied' });
    expect(fixture.host.brokerRequests).toHaveLength(0);
    expect(fixture.host.upstream.requests).toHaveLength(0);
  });
});
