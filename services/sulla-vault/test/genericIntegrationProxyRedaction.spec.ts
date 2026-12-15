// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import { describe, expect, it } from 'vitest';

import type { BrokerExecuteRequest, BrokerExecuteResponse } from '../src/contracts.js';
import { BrokerExecutionService } from '../src/localAuthority/BrokerExecutionService.js';

const request = (authenticatedRoute?: 'generic-integration-proxy'): BrokerExecuteRequest => ({
  operation: 'integration.proxy',
  method: 'POST',
  url: 'https://synthetic.invalid/echo',
  ref: { integrationId: 'synthetic', accountId: 'owner' },
  claims: { sub: '11111111-1111-4111-8111-111111111111', agent_id: 'synthetic-agent', pod_id: 'synthetic-pod' },
  injections: [{ target: 'header', name: 'authorization', field: 'api_token', scheme: 'Bearer' }],
  responseType: 'json',
  ...(authenticatedRoute ? { authenticatedRoute } : {}),
});

const serviceFor = (input: BrokerExecuteRequest, upstream: BrokerExecuteResponse) => {
  const prepared = {
    target: new URL(input.url), headers: {}, body: undefined, generation: 1,
    maxRequestBytes: 1_000, injectedCredentialValues: ['synthetic-secret', 'Bearer synthetic-secret'],
    item: { id: 'synthetic-item' }, plaintext: {},
  };
  const host = {
    requireKeys: () => ({ userId: input.claims.sub }),
    parts: {
      brokerRequests: {
        validateBrokerRequestIdentity: () => undefined,
        prepareBrokerRequest: async() => prepared,
      },
      upstream: { send: async() => upstream },
      brokerAudit: { audit: async() => undefined, auditBrokerDenial: async() => undefined },
      sullaCloud: { agentMailboxes: () => ({ execute: async() => upstream }) },
    },
  };
  return new BrokerExecutionService(host as never);
};

describe('authenticated generic integration proxy response custody', () => {
  // Story: Jonathon can use a Vault-authenticated generic proxy without an echoed injected credential reaching the caller
  // Asked: 2026-12-14 · Source: ACCEPTANCE-vault-hands-over-values.md V3/V5/V6/V7
  // Catches: injected values surviving in nested JSON keys or values returned by the authenticated proxy
  it('scrubs injected credential echoes from nested JSON keys and values', async() => {
    const input = request('generic-integration-proxy');
    const upstream = {
      status: 200,
      headers: { 'content-type': 'application/json' },
      body: {
        nested: [{ token: 'synthetic-secret', note: 'prefix Bearer synthetic-secret suffix' }],
        'synthetic-secret': { safe: true },
      },
    };

    const result = await serviceFor(input, upstream).execute(input, 'synthetic-service', 'synthetic-token');
    expect(JSON.stringify(result.body)).not.toContain('synthetic-secret');
    expect(result.body).toEqual({
      nested: [{ token: '[REDACTED]', note: 'prefix [REDACTED] suffix' }],
      '[REDACTED]': { safe: true },
    });
  });

  // Story: Jonathon can use the integration proxy without an upstream failure echoing an injected credential
  // Asked: 2026-12-14 · Source: ACCEPTANCE-vault-hands-over-values.md V2/V4
  // Catches: an upstream error body bypassing the generic proxy's credential scrubber
  it('scrubs an injected marker from an upstream error response', async() => {
    const input = request('generic-integration-proxy');
    const upstream = {
      status: 401,
      headers: { 'content-type': 'application/json' },
      body: { error: 'upstream rejected Bearer synthetic-secret', marker: 'synthetic-secret' },
    };

    const result = await serviceFor(input, upstream).execute(input, 'synthetic-service', 'synthetic-token');

    expect(result.status).toBe(401);
    expect(JSON.stringify(result.body)).not.toContain('synthetic-secret');
    expect(result.body).toEqual({ error: 'upstream rejected [REDACTED]', marker: '[REDACTED]' });
  });

  // Story: Jonathon's existing lower-policy credential routes retain their response bytes and behavior
  // Asked: 2026-12-14 · Source: ACCEPTANCE-vault-hands-over-values.md V3/V5/V6/V7
  // Catches: the new generic-proxy scrubber rewriting unrelated buffered binary responses
  it('leaves an unrelated binary response unchanged', async() => {
    const input = { ...request(), responseType: 'base64' as const };
    const upstream = { status: 200, headers: {}, body: Buffer.from([0, 255, 17, 42]).toString('base64') };
    const result = await serviceFor(input, upstream).execute(input, 'synthetic-service', 'synthetic-token');
    expect(result).toBe(upstream);
    expect(result.body).toBe('AP8RKg==');
  });
});
