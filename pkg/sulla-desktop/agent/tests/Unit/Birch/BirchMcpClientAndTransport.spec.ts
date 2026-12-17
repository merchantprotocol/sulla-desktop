// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { describe, expect, it, vi } from 'vitest';

vi.mock('electron', () => ({
  app:           { getPath: () => '/tmp', getVersion: () => '0.0.0-test', isPackaged: false },
  safeStorage:   { isEncryptionAvailable: () => false },
  shell:         { openExternal: vi.fn(async() => undefined) },
  BrowserWindow: vi.fn(),
}));

import {
  BirchAccountResolver,
  BirchAuthError,
  BirchAuthTransport,
  BirchClientRegistry,
  BirchErrorSanitizer,
  BirchMcpClient,
  BirchSessionExpiredError,
  BirchSessionStore,
  BirchUpstreamError,
  BirchValidationError,
  type BirchBrokerPort,
  type BirchIntegrationAccountPort,
  type BirchOAuthRefreshPort,
} from '../../../integrations/birch';
import type { IntegrationAccount } from '../../../services/IntegrationService';
import type { ToolExecutionContext } from '../../../tools/executionContext';
import { VaultBrokerError, type BrokerExecuteRequest } from '../../../../vault-broker';

const SYNTHETIC_SECRET_TOKEN = 'birch_tok_SYNTHETIC_NEVER_EXPOSE_999';

function makeContext(accountId?: string): ToolExecutionContext {
  return {
    v:          1,
    iss:        'sulla-desktop',
    aud:        'sulla-tools',
    sub:        'synthetic-user-id',
    agent_id:   'birch-test-agent',
    pod_id:     'pod-test-1',
    scopes:     ['birch:*'],
    iat:        1_700_000_000,
    exp:        1_700_003_600,
    jti:        'synthetic-jti',
    request_id: 'synthetic-req-1',
    ...(accountId
      ? { credential_scope: { integration_id: 'birch', account_id: accountId } }
      : {}),
  };
}

function makeJsonResponse(body: unknown, status = 200, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      'content-type': 'application/json',
      ...headers,
    },
  });
}

function makeSseResponse(events: string[], status = 200, headers: Record<string, string> = {}): Response {
  const payload = events.join('');
  return new Response(payload, {
    status,
    headers: {
      'content-type': 'text/event-stream',
      ...headers,
    },
  });
}

class SyntheticAccountsPort implements BirchIntegrationAccountPort {
  accounts: IntegrationAccount[];
  activeAccountId: string;
  readonly setActiveAccount = vi.fn(() => {
    throw new Error('Birch client must never mutate active account');
  });

  constructor(accounts: IntegrationAccount[], activeAccountId = accounts.find(a => a.active)?.account_id ?? '') {
    this.accounts = accounts;
    this.activeAccountId = activeAccountId;
  }

  async getAccounts(): Promise<IntegrationAccount[]> {
    return this.accounts.map(a => ({ ...a }));
  }

  async getActiveAccountId(): Promise<string> {
    return this.activeAccountId;
  }
}

class SyntheticBrokerPort implements BirchBrokerPort {
  readonly requests: BrokerExecuteRequest[] = [];
  private readonly responder: (request: BrokerExecuteRequest, signal?: AbortSignal) => Promise<Response>;

  constructor(responder: (request: BrokerExecuteRequest, signal?: AbortSignal) => Promise<Response>) {
    this.responder = responder;
  }

  requestFor(ctx: ToolExecutionContext, request: Omit<BrokerExecuteRequest, 'claims'>): BrokerExecuteRequest {
    return {
      claims: {
        sub:              ctx.sub,
        agent_id:         ctx.agent_id ?? 'birch-test-agent',
        pod_id:           ctx.pod_id ?? 'pod-test-1',
        credential_scope: ctx.credential_scope,
      },
      ...request,
    };
  }

  async executeStream(request: BrokerExecuteRequest, signal?: AbortSignal): Promise<Response> {
    this.requests.push(request);
    return this.responder(request, signal);
  }
}

class SyntheticOAuthRefreshPort implements BirchOAuthRefreshPort {
  readonly ensureVaultTokenFresh = vi.fn(async(_integrationId: string, _accountId: string) => undefined);
  readonly forceVaultRefresh = vi.fn(async(_integrationId: string, _accountId: string) => true);
}

function makeAccount(accountId: string, label: string, connected = true, active = false): IntegrationAccount {
  return {
    integration_id: 'birch',
    account_id:     accountId,
    label,
    connected,
    active,
  };
}

describe('BirchAuthTransport — Vault Broker Bearer Auth, 401 Refresh, Pinning & Resilience', () => {
  // Story: Birch transport injects access_token via Vault Broker, strips caller auth headers, pins https://mcp.bir.ch/mcp, and enforces credential scope
  // Asked: 2026-12-17 · Source: BIRCH-INTEGRATION-BRIEF.md / ACCEPTANCE-birch-integration.md (AC-5, AC-8)
  // Catches: injecting wrong Vault field (oauth_token instead of access_token), forwarding caller Authorization, allowing arbitrary URLs, or cross-account scope mismatch
  it('injects Vault field access_token as Bearer, strips caller auth headers, pins https://mcp.bir.ch/mcp, and checks credential_scope', async() => {
    const broker = new SyntheticBrokerPort(async() => makeJsonResponse({ jsonrpc: '2.0', id: 1, result: {} }));
    const oauth = new SyntheticOAuthRefreshPort();
    const transport = new BirchAuthTransport(broker, oauth, new BirchSessionStore());

    const res = await transport.send({
      accountId: 'org-alpha',
      ctx:       makeContext('org-alpha'),
      method:    'POST',
      headers:   {
        Authorization:        'Bearer caller-spoofed',
        Cookie:               'session=spoofed',
        'Proxy-Authorization': 'Basic spoofed',
        'Mcp-Session-Id':     'sess-alpha-1',
      },
      body: { jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} },
    });

    expect(res.status).toBe(200);
    expect(oauth.ensureVaultTokenFresh).toHaveBeenCalledWith('birch', 'org-alpha');
    expect(broker.requests).toHaveLength(1);
    expect(broker.requests[0]).toMatchObject({
      operation:    'birch.mcp',
      ref:          { integrationId: 'birch', accountId: 'org-alpha' },
      url:          'https://mcp.bir.ch/mcp',
      method:       'POST',
      responseType: 'stream',
      injections:   [{ field: 'access_token', target: 'header', name: 'authorization', scheme: 'Bearer' }],
    });
    expect(broker.requests[0].headers).toEqual({
      'Mcp-Session-Id': 'sess-alpha-1',
      accept:           'application/json, text/event-stream',
      'content-type':   'application/json',
    });

    // Rejects any URL other than exact https://mcp.bir.ch/mcp.
    for (const badUrl of [
      'https://evil.example.com/mcp',
      'http://mcp.bir.ch/mcp',
      'https://mcp.bir.ch/other',
      'https://mcp.bir.ch/mcp?leak=1',
    ]) {
      await expect(
        transport.send({
          accountId: 'org-alpha',
          ctx:       makeContext('org-alpha'),
          method:    'POST',
          url:       badUrl,
          body:      {},
        }),
      ).rejects.toMatchObject({ code: 'invalid_endpoint', status: 400 });
    }

    // Rejects mismatched credential_scope before touching Vault Broker.
    await expect(
      transport.send({
        accountId: 'org-alpha',
        ctx:       makeContext('org-beta'),
        method:    'POST',
        body:      {},
      }),
    ).rejects.toMatchObject({ code: 'credential_scope_mismatch', status: 403 });
  });

  // Story: Concurrent 401 responses on one Birch account coalesce into a single OAuth refresh and retry once
  // Asked: 2026-12-17 · Source: BIRCH-INTEGRATION-BRIEF.md / ACCEPTANCE-birch-integration.md (AC-5, AC-9)
  // Catches: duplicate refresh_token rotation races on concurrent 401s or missing single-retry recovery
  it('coalesces concurrent 401s on the same account onto one Vault refresh and retries once', async() => {
    let tokenVersion = 1;
    let releaseRefresh!: () => void;
    const refreshGate = new Promise<void>(resolve => {
      releaseRefresh = resolve;
    });

    const oauth = new SyntheticOAuthRefreshPort();
    oauth.forceVaultRefresh.mockImplementation(async() => {
      await refreshGate;
      tokenVersion = 2;
      return true;
    });

    const broker = new SyntheticBrokerPort(async() => {
      if (tokenVersion === 1) {
        return new Response('token expired', { status: 401 });
      }
      return makeJsonResponse({ jsonrpc: '2.0', id: 1, result: { ok: true } });
    });

    const sessionStore = new BirchSessionStore();
    const transport = new BirchAuthTransport(broker, oauth, sessionStore);

    const p1 = transport.send({ accountId: 'org-alpha', ctx: makeContext('org-alpha'), method: 'POST', body: { id: 1 } });
    const p2 = transport.send({ accountId: 'org-alpha', ctx: makeContext('org-alpha'), method: 'POST', body: { id: 2 } });

    await vi.waitFor(() => {
      expect(oauth.forceVaultRefresh).toHaveBeenCalledTimes(1);
    });
    releaseRefresh();

    const [r1, r2] = await Promise.all([p1, p2]);
    expect(r1.status).toBe(200);
    expect(r2.status).toBe(200);
    expect(oauth.forceVaultRefresh).toHaveBeenCalledTimes(1);
    expect(broker.requests).toHaveLength(4); // 2 initial 401s + 2 retries
    expect(sessionStore.getRefreshEpoch('org-alpha')).toBe(1);
  });

  // Story: A revoked Birch refresh token fails cleanly with reconnectRequired and never retries in an infinite loop
  // Asked: 2026-12-17 · Source: BIRCH-INTEGRATION-BRIEF.md / ACCEPTANCE-birch-integration.md (AC-5, AC-9)
  // Catches: infinite 401 retry loops when the refresh token is revoked or Birch keeps rejecting credentials after refresh
  it('fails cleanly with reconnectRequired on revoked refresh token or persistent 401 without looping', async() => {
    const oauthRevoked = new SyntheticOAuthRefreshPort();
    oauthRevoked.forceVaultRefresh.mockResolvedValue(false);
    const brokerRevoked = new SyntheticBrokerPort(async() => new Response('unauthorized', { status: 401 }));
    const transportRevoked = new BirchAuthTransport(brokerRevoked, oauthRevoked, new BirchSessionStore());

    await expect(
      transportRevoked.send({ accountId: 'org-alpha', ctx: makeContext('org-alpha'), method: 'POST', body: {} }),
    ).rejects.toMatchObject({
      name:              'BirchAuthError',
      code:              'reconnect_required',
      status:            401,
      reconnectRequired: true,
    });
    expect(oauthRevoked.forceVaultRefresh).toHaveBeenCalledTimes(1);
    expect(brokerRevoked.requests).toHaveLength(1);

    // Even if refresh succeeds, a second 401 terminates after exactly one retry.
    const oauthPersistent = new SyntheticOAuthRefreshPort();
    oauthPersistent.forceVaultRefresh.mockResolvedValue(true);
    const brokerPersistent = new SyntheticBrokerPort(async() => new Response('still unauthorized', { status: 401 }));
    const transportPersistent = new BirchAuthTransport(brokerPersistent, oauthPersistent, new BirchSessionStore());

    await expect(
      transportPersistent.send({ accountId: 'org-alpha', ctx: makeContext('org-alpha'), method: 'POST', body: {} }),
    ).rejects.toMatchObject({
      name:              'BirchAuthError',
      code:              'reconnect_required',
      status:            401,
      reconnectRequired: true,
    });
    expect(oauthPersistent.forceVaultRefresh).toHaveBeenCalledTimes(1);
    expect(brokerPersistent.requests).toHaveLength(2);
  });

  // Story: Birch transport normalizes stateless GET 404 to 405 and surfaces sanitized 429, 5xx, Vault, and timeout errors without retrying mutating POSTs
  // Asked: 2026-12-17 · Source: BIRCH-INTEGRATION-BRIEF.md / ACCEPTANCE-birch-integration.md (AC-8, AC-9)
  // Catches: GET 404 failing instead of normalizing to 405, retrying mutating POSTs on 429/5xx, or leaking tokens in upstream error messages
  it('normalizes GET 404 to 405 and maps 429, 503, VaultBrokerError, and timeouts to sanitized errors without retrying POST', async() => {
    const oauth = new SyntheticOAuthRefreshPort();

    // 1. Stateless GET 404 -> 405
    const broker404 = new SyntheticBrokerPort(async() => new Response('not found', { status: 404 }));
    const transport404 = new BirchAuthTransport(broker404, oauth, new BirchSessionStore());
    const normalized = await transport404.send({ accountId: 'org-alpha', ctx: makeContext('org-alpha'), method: 'GET' });
    expect(normalized.status).toBe(405);

    // 2. HTTP 429 with Retry-After and leaked token in body -> rate_limited, sanitized, single attempt
    const broker429 = new SyntheticBrokerPort(async() => new Response(
      `Slow down Authorization: Bearer ${ SYNTHETIC_SECRET_TOKEN }`,
      { status: 429, headers: { 'retry-after': '30' } },
    ));
    const transport429 = new BirchAuthTransport(broker429, oauth, new BirchSessionStore());
    let err429: unknown;
    try {
      await transport429.send({ accountId: 'org-alpha', ctx: makeContext('org-alpha'), method: 'POST', body: { mutate: true } });
    } catch (e) {
      err429 = e;
    }
    expect(err429).toBeInstanceOf(BirchUpstreamError);
    expect(err429).toMatchObject({ code: 'rate_limited', status: 429, retryAfter: '30' });
    expect((err429 as BirchUpstreamError).message).not.toContain(SYNTHETIC_SECRET_TOKEN);
    expect(broker429.requests).toHaveLength(1);

    // 3. HTTP 503 -> upstream_server_error, single attempt
    const broker503 = new SyntheticBrokerPort(async() => new Response('service unavailable', { status: 503 }));
    const transport503 = new BirchAuthTransport(broker503, oauth, new BirchSessionStore());
    await expect(
      transport503.send({ accountId: 'org-alpha', ctx: makeContext('org-alpha'), method: 'POST', body: { mutate: true } }),
    ).rejects.toMatchObject({ code: 'upstream_server_error', status: 503 });
    expect(broker503.requests).toHaveLength(1);

    // 4. VaultBrokerError credential_field_missing -> BirchAuthError with reconnectRequired: true
    const brokerMissing = new SyntheticBrokerPort(async() => {
      throw new VaultBrokerError('credential_field_missing', 'Requested credential field is unavailable', 404);
    });
    const transportMissing = new BirchAuthTransport(brokerMissing, oauth, new BirchSessionStore());
    await expect(
      transportMissing.send({ accountId: 'org-alpha', ctx: makeContext('org-alpha'), method: 'POST', body: {} }),
    ).rejects.toMatchObject({ name: 'BirchAuthError', code: 'credential_field_missing', reconnectRequired: true });

    // 5. Request timeout via short deterministic timeoutMs -> request_timeout (504)
    const brokerHang = new SyntheticBrokerPort(async(_req, signal) => new Promise<Response>((_resolve, reject) => {
      signal?.addEventListener('abort', () => reject(signal.reason ?? new Error('aborted')), { once: true });
    }));
    const transportTimeout = new BirchAuthTransport(brokerHang, oauth, new BirchSessionStore(), new BirchErrorSanitizer(), {
      timeoutMs: 25,
    });
    await expect(
      transportTimeout.send({ accountId: 'org-alpha', ctx: makeContext('org-alpha'), method: 'POST', body: {} }),
    ).rejects.toMatchObject({ code: 'request_timeout', status: 504 });
  });
});

describe('BirchMcpClient — Multi-Org Isolation, Direct Read+Write, Session Recovery & Break-It', () => {
  // Story: Multiple Birch organizations operate concurrently with explicit account_id without mutating active account or leaking sessions/tools
  // Asked: 2026-12-17 · Source: BIRCH-INTEGRATION-BRIEF.md / ACCEPTANCE-birch-integration.md (AC-3, AC-5, AC-7)
  // Catches: cross-organization Mcp-Session-Id leakage, shared tool cache across accounts, active-account mutation, or teardown clearing the wrong org
  it('isolates sessions, cached tools, and concurrent calls across multiple Birch accounts without mutating the active account', async() => {
    const accountsPort = new SyntheticAccountsPort([
      makeAccount('org-alpha', 'Alpha Media', true, true),
      makeAccount('org-beta', 'Beta Brands', true, false),
    ], 'org-alpha');

    const observedSessionByAccount = new Map<string, string[]>();
    const broker = new SyntheticBrokerPort(async(request) => {
      const accountId = request.ref.accountId ?? 'unknown';
      const body = request.body as { id?: number; method?: string; params?: Record<string, unknown> };
      const sentSession = request.headers?.['Mcp-Session-Id'];
      if (sentSession) {
        const list = observedSessionByAccount.get(accountId) ?? [];
        list.push(sentSession);
        observedSessionByAccount.set(accountId, list);
      }

      if (body.method === 'initialize') {
        return makeJsonResponse(
          { jsonrpc: '2.0', id: body.id, result: { protocolVersion: '2025-03-26', capabilities: {} } },
          200,
          { 'mcp-session-id': `sess-${ accountId }` },
        );
      }
      if (body.method === 'notifications/initialized') {
        return new Response(null, { status: 202 });
      }
      if (body.method === 'tools/list') {
        const toolName = accountId === 'org-alpha' ? 'alpha_get_campaigns' : 'beta_launch_rule';
        return makeSseResponse([
          `: keep-alive\n\n`,
          `data: ${ JSON.stringify({
            jsonrpc: '2.0',
            id:      body.id,
            result:  {
              tools: [{ name: toolName, description: `Tool for ${ accountId }`, inputSchema: { type: 'object' } }],
            },
          }) }\n\n`,
        ]);
      }
      if (body.method === 'tools/call') {
        return makeJsonResponse({
          jsonrpc: '2.0',
          id:      body.id,
          result:  {
            content: [{ type: 'text', text: `executed on ${ accountId }` }],
            isError: false,
          },
        });
      }
      throw new Error(`Unexpected method: ${ String(body.method) }`);
    });

    const sessionStore = new BirchSessionStore();
    const oauth = new SyntheticOAuthRefreshPort();
    const client = new BirchMcpClient({
      accountResolver: new BirchAccountResolver(accountsPort),
      sessionStore,
      transport:       new BirchAuthTransport(broker, oauth, sessionStore),
    });

    const listing = await client.listAccounts();
    expect(listing.active_account_id).toBe('org-alpha');
    expect(listing.accounts.map(a => a.account_id)).toEqual(['org-alpha', 'org-beta']);

    // Run concurrent calls targeting both orgs (including whitespace-padded account_id for org-beta).
    const [alphaStatus, betaTools, betaCall] = await Promise.all([
      client.getStatus(undefined, makeContext('org-alpha')),
      client.listTools('  org-beta  ', undefined, makeContext('org-beta')),
      client.callTool('org-beta', 'beta_launch_rule', { rule_id: 'r-1' }, makeContext('org-beta')),
    ]);

    expect(alphaStatus).toMatchObject({ account_id: 'org-alpha', healthy: true, session_active: true, tool_count: 1 });
    expect(betaTools).toMatchObject({ account_id: 'org-beta', total_count: 1, cached: false });
    expect(betaTools.tools[0].name).toBe('beta_launch_rule');
    expect(betaCall).toMatchObject({ account_id: 'org-beta', tool: 'beta_launch_rule', isError: false });

    // Cached tools stay isolated per account.
    const alphaToolsCached = await client.listTools('org-alpha', undefined, makeContext('org-alpha'));
    const betaToolsCached = await client.listTools('org-beta', undefined, makeContext('org-beta'));
    expect(alphaToolsCached.cached).toBe(true);
    expect(alphaToolsCached.tools.map(t => t.name)).toEqual(['alpha_get_campaigns']);
    expect(betaToolsCached.cached).toBe(true);
    expect(betaToolsCached.tools.map(t => t.name)).toEqual(['beta_launch_rule']);

    // Every request for each account carried ONLY that account's Mcp-Session-Id.
    expect(observedSessionByAccount.get('org-alpha')?.every(s => s === 'sess-org-alpha')).toBe(true);
    expect(observedSessionByAccount.get('org-beta')?.every(s => s === 'sess-org-beta')).toBe(true);
    expect(accountsPort.setActiveAccount).not.toHaveBeenCalled();

    // Tearing down org-alpha must clear org-alpha while leaving org-beta's session and cache intact.
    await client.teardownAccount('org-alpha');
    expect(sessionStore.hasActiveSession('org-alpha')).toBe(false);
    expect(sessionStore.getCachedTools('org-alpha')).toBeNull();
    expect(sessionStore.hasActiveSession('org-beta')).toBe(true);
    expect(sessionStore.getCachedTools('org-beta')).toHaveLength(1);
  });

  // Story: Agents can execute both read and live write Birch MCP tools directly without artificial draft-only blocks, and receive sanitized errors on failure
  // Asked: 2026-12-17 · Source: BIRCH-INTEGRATION-BRIEF.md / ACCEPTANCE-birch-integration.md (AC-6, AC-8)
  // Catches: forced draft-only argument overrides, blocked write calls, missing pagination/query filtering, or unsanitized tool error payloads
  it('passes read and live write tool calls directly with exact arguments, paginates/filters listTools, and sanitizes tool errors', async() => {
    const accountsPort = new SyntheticAccountsPort([makeAccount('org-alpha', 'Alpha Media', true, true)], 'org-alpha');
    const capturedToolCalls: Array<{ name: string; arguments: Record<string, unknown> }> = [];

    const broker = new SyntheticBrokerPort(async(request) => {
      const body = request.body as { id?: number; method?: string; params?: Record<string, unknown> };
      if (body.method === 'initialize') {
        return makeJsonResponse({ jsonrpc: '2.0', id: body.id, result: { protocolVersion: '2025-03-26' } }, 200, {
          'mcp-session-id': 'sess-rw-1',
        });
      }
      if (body.method === 'notifications/initialized') {
        return new Response(null, { status: 202 });
      }
      if (body.method === 'tools/list') {
        if (!body.params?.cursor) {
          return makeJsonResponse({
            jsonrpc: '2.0',
            id:      body.id,
            result:  {
              tools:      [{ name: 'list_campaigns', description: 'Read active Meta/Google campaigns', inputSchema: { type: 'object' } }],
              nextCursor: 'page-2',
            },
          });
        }
        return makeJsonResponse({
          jsonrpc: '2.0',
          id:      body.id,
          result:  {
            tools: [{ name: 'update_campaign_budget', description: 'Live write budget update', inputSchema: { type: 'object' } }],
          },
        });
      }
      if (body.method === 'tools/call') {
        const params = body.params as { name: string; arguments: Record<string, unknown> };
        capturedToolCalls.push(params);
        if (params.name === 'failing_write_tool') {
          return makeJsonResponse({
            jsonrpc: '2.0',
            id:      body.id,
            result:  {
              isError: true,
              content: [{ type: 'text', text: `Upstream rejected write; Authorization: Bearer ${ SYNTHETIC_SECRET_TOKEN }` }],
            },
          });
        }
        if (params.name === 'unknown_birch_tool') {
          return makeJsonResponse({
            jsonrpc: '2.0',
            id:      body.id,
            error:   { code: -32602, message: `Unknown tool: unknown_birch_tool (Bearer ${ SYNTHETIC_SECRET_TOKEN })` },
          });
        }
        return makeJsonResponse({
          jsonrpc: '2.0',
          id:      body.id,
          result:  {
            content:           [{ type: 'text', text: 'ok' }],
            structuredContent: { applied: true, echo: params.arguments },
            isError:           false,
          },
        });
      }
      throw new Error(`Unexpected method: ${ String(body.method) }`);
    });

    const sessionStore = new BirchSessionStore();
    const client = new BirchMcpClient({
      accountResolver: new BirchAccountResolver(accountsPort),
      sessionStore,
      transport:       new BirchAuthTransport(broker, new SyntheticOAuthRefreshPort(), sessionStore),
    });

    // Pagination + query filtering preserves total_count.
    const filtered = await client.listTools('org-alpha', { query: 'budget' }, makeContext('org-alpha'));
    expect(filtered.total_count).toBe(2);
    expect(filtered.tools.map(t => t.name)).toEqual(['update_campaign_budget']);
    expect(filtered.cached).toBe(false);

    // Refresh flag forces a fresh tools/list fetch instead of serving cache.
    const refreshed = await client.listTools('org-alpha', { refresh: true }, makeContext('org-alpha'));
    expect(refreshed.cached).toBe(false);
    expect(refreshed.total_count).toBe(2);

    // Direct live write call passes through with exact arguments (no draft override, unicode/emoji intact).
    const writeArgs = {
      campaign_id: 'cmp_42',
      daily_budget: 2500,
      status:       'ACTIVE',
      label:        'Q4 Scale 🚀',
    };
    const writeResult = await client.callTool('org-alpha', 'update_campaign_budget', writeArgs, makeContext('org-alpha'));
    expect(writeResult.isError).toBe(false);
    expect(writeResult.structuredContent).toEqual({ applied: true, echo: writeArgs });
    expect(capturedToolCalls[0]).toEqual({ name: 'update_campaign_budget', arguments: writeArgs });

    // Read call with undefined arguments defaults cleanly to {}.
    await client.callTool('org-alpha', 'list_campaigns', undefined, makeContext('org-alpha'));
    expect(capturedToolCalls[1]).toEqual({ name: 'list_campaigns', arguments: {} });

    // MCP isError: true surfaces as BirchUpstreamError('mcp_tool_error') with secrets scrubbed.
    let toolErr: unknown;
    try {
      await client.callTool('org-alpha', 'failing_write_tool', { id: '1' }, makeContext('org-alpha'));
    } catch (e) {
      toolErr = e;
    }
    expect(toolErr).toBeInstanceOf(BirchUpstreamError);
    expect(toolErr).toMatchObject({ code: 'mcp_tool_error' });
    expect((toolErr as BirchUpstreamError).message).not.toContain(SYNTHETIC_SECRET_TOKEN);

    // Unknown tool JSON-RPC error surfaces as BirchUpstreamError('mcp_jsonrpc_error') with secrets scrubbed.
    let rpcErr: unknown;
    try {
      await client.callTool('org-alpha', 'unknown_birch_tool', {}, makeContext('org-alpha'));
    } catch (e) {
      rpcErr = e;
    }
    expect(rpcErr).toBeInstanceOf(BirchUpstreamError);
    expect(rpcErr).toMatchObject({ code: 'mcp_jsonrpc_error' });
    expect((rpcErr as BirchUpstreamError).message).not.toContain(SYNTHETIC_SECRET_TOKEN);
  });

  // Story: Expired Birch Mcp-Session-Id (404 or 410) automatically re-initializes once and retries, failing cleanly if the new session also expires
  // Asked: 2026-12-17 · Source: BIRCH-INTEGRATION-BRIEF.md / ACCEPTANCE-birch-integration.md (AC-5, AC-9)
  // Catches: broken 404/410 expired-session recovery or infinite re-initialize loops when sessions keep expiring
  it.each([404, 410])('recovers once from expired Mcp-Session-Id HTTP %i and stops after one retry if expiration persists', async(expiredStatus) => {
    const accountsPort = new SyntheticAccountsPort([makeAccount('org-alpha', 'Alpha', true, true)], 'org-alpha');
    let initCount = 0;
    let expireAlways = false;

    const broker = new SyntheticBrokerPort(async(request) => {
      const body = request.body as { id?: number; method?: string };
      const sessionHeader = request.headers?.['Mcp-Session-Id'];

      if (body.method === 'initialize') {
        initCount += 1;
        return makeJsonResponse({ jsonrpc: '2.0', id: body.id, result: { protocolVersion: '2025-03-26' } }, 200, {
          'mcp-session-id': `sess-v${ initCount }`,
        });
      }
      if (body.method === 'notifications/initialized') {
        return new Response(null, { status: 202 });
      }
      if (body.method === 'tools/call') {
        if (expireAlways || sessionHeader === 'sess-v1') {
          return new Response('session expired', { status: expiredStatus });
        }
        return makeJsonResponse({
          jsonrpc: '2.0',
          id:      body.id,
          result:  { content: [{ type: 'text', text: `recovered on ${ sessionHeader }` }], isError: false },
        });
      }
      throw new Error(`Unexpected method: ${ String(body.method) }`);
    });

    const sessionStore = new BirchSessionStore();
    const client = new BirchMcpClient({
      accountResolver: new BirchAccountResolver(accountsPort),
      sessionStore,
      transport:       new BirchAuthTransport(broker, new SyntheticOAuthRefreshPort(), sessionStore),
    });

    // First call hits sess-v1 -> expiredStatus -> re-initializes to sess-v2 -> succeeds!
    const recovered = await client.callTool('org-alpha', 'list_campaigns', {}, makeContext('org-alpha'));
    expect(recovered.content).toEqual([{ type: 'text', text: 'recovered on sess-v2' }]);
    expect(initCount).toBe(2);

    // If the server persistently expires sessions, client throws BirchSessionExpiredError after 1 retry (no infinite loop).
    expireAlways = true;
    await expect(
      client.callTool('org-alpha', 'list_campaigns', {}, makeContext('org-alpha')),
    ).rejects.toBeInstanceOf(BirchSessionExpiredError);
    expect(initCount).toBe(3);
  });

  // Story: Disconnecting a Birch account while initialize is in flight never leaves a zombie cached session
  // Asked: 2026-12-17 · Source: BIRCH-INTEGRATION-BRIEF.md / ACCEPTANCE-birch-integration.md (AC-7)
  // Catches: race condition where an in-flight initialize writes a stale session after teardownAccount ran
  it('aborts session caching if teardownAccount runs while initialize is in flight', async() => {
    const accountsPort = new SyntheticAccountsPort([makeAccount('org-alpha', 'Alpha', true, true)], 'org-alpha');
    let releaseInit!: () => void;
    const initGate = new Promise<void>(resolve => {
      releaseInit = resolve;
    });

    const broker = new SyntheticBrokerPort(async(request) => {
      const body = request.body as { id?: number; method?: string };
      if (body.method === 'initialize') {
        await initGate;
        return makeJsonResponse({ jsonrpc: '2.0', id: body.id, result: { protocolVersion: '2025-03-26' } }, 200, {
          'mcp-session-id': 'sess-zombie',
        });
      }
      if (body.method === 'notifications/initialized') {
        return new Response(null, { status: 202 });
      }
      throw new Error(`Unexpected method: ${ String(body.method) }`);
    });

    const sessionStore = new BirchSessionStore();
    const client = new BirchMcpClient({
      accountResolver: new BirchAccountResolver(accountsPort),
      sessionStore,
      transport:       new BirchAuthTransport(broker, new SyntheticOAuthRefreshPort(), sessionStore),
    });

    const callPromise = client.callTool('org-alpha', 'list_campaigns', {}, makeContext('org-alpha'));
    await vi.waitFor(() => {
      expect(broker.requests).toHaveLength(1);
    });

    await client.teardownAccount('org-alpha');
    releaseInit();

    await expect(callPromise).rejects.toMatchObject({
      name:              'BirchAuthError',
      code:              'account_disconnected',
      reconnectRequired: true,
    });
    expect(sessionStore.hasActiveSession('org-alpha')).toBe(false);
  });

  // Story: Invalid tool names, non-object arguments, whitespace/nonexistent account IDs, zero connected accounts, and disconnected accounts fail with clear structured errors
  // Asked: 2026-12-17 · Source: BIRCH-INTEGRATION-BRIEF.md / ACCEPTANCE-birch-integration.md (AC-7, AC-9)
  // Catches: unhandled exceptions or silent fallbacks on invalid inputs, nonexistent accounts, or disconnected/zero-account states
  it('validates inputs and account states cleanly across break-it edge cases', async() => {
    const accountsPort = new SyntheticAccountsPort([
      makeAccount('org-alpha', 'Alpha', true, true),
      makeAccount('org-disconnected', 'Old Org', false, false),
    ], 'org-alpha');
    const broker = new SyntheticBrokerPort(async() => {
      throw new Error('Transport should not be invoked for validation or account resolution failures');
    });
    const sessionStore = new BirchSessionStore();
    const client = new BirchMcpClient({
      accountResolver: new BirchAccountResolver(accountsPort),
      sessionStore,
      transport:       new BirchAuthTransport(broker, new SyntheticOAuthRefreshPort(), sessionStore),
    });

    // Empty / whitespace tool names
    await expect(client.callTool('org-alpha', '', {}, makeContext('org-alpha'))).rejects.toMatchObject({
      name: 'BirchValidationError',
      code: 'invalid_tool_name',
    });
    await expect(client.callTool('org-alpha', '   ', {}, makeContext('org-alpha'))).rejects.toMatchObject({
      name: 'BirchValidationError',
      code: 'invalid_tool_name',
    });

    // Non-object arguments (null, array, string, number, Date)
    for (const badArgs of [null, ['a'], 'not-an-object', 42, new Date()]) {
      await expect(client.callTool('org-alpha', 'list_campaigns', badArgs, makeContext('org-alpha'))).rejects.toMatchObject({
        name: 'BirchValidationError',
        code: 'invalid_arguments',
      });
    }

    // Whitespace-only account_id
    await expect(client.listTools('   ', undefined, makeContext())).rejects.toBeInstanceOf(BirchValidationError);

    // Nonexistent account_id reports available_account_ids
    await expect(client.listTools('org-does-not-exist', undefined, makeContext())).rejects.toMatchObject({
      name:    'BirchValidationError',
      code:    'unknown_account',
      details: {
        requested_account_id:  'org-does-not-exist',
        available_account_ids: ['org-alpha', 'org-disconnected'],
      },
    });

    // Explicitly targeting a disconnected account returns account_disconnected with reconnectRequired
    await expect(client.listTools('org-disconnected', undefined, makeContext('org-disconnected'))).rejects.toThrow(BirchAuthError);
    await expect(client.listTools('org-disconnected', undefined, makeContext('org-disconnected'))).rejects.toMatchObject({
      name:              'BirchAuthError',
      code:              'account_disconnected',
      reconnectRequired: true,
    });

    // Zero connected accounts
    accountsPort.accounts = [];
    accountsPort.activeAccountId = '';
    await expect(client.getStatus(undefined, makeContext())).rejects.toMatchObject({
      name:              'BirchAuthError',
      code:              'no_connected_accounts',
      reconnectRequired: true,
    });

    // Active account disconnected while another account is connected
    accountsPort.accounts = [
      makeAccount('org-alpha', 'Alpha', false, true),
      makeAccount('org-beta', 'Beta', true, false),
    ];
    accountsPort.activeAccountId = 'org-alpha';
    await expect(client.getStatus(undefined, makeContext())).rejects.toMatchObject({
      name:              'BirchAuthError',
      code:              'account_disconnected',
      reconnectRequired: true,
    });

    expect(broker.requests).toHaveLength(0);
  });

  // Story: BirchClientRegistry manages a single lazy BirchMcpClient instance and routes account teardowns to it
  // Asked: 2026-12-17 · Source: BIRCH-INTEGRATION-BRIEF.md / ACCEPTANCE-birch-integration.md (AC-7)
  // Catches: BirchClientRegistry recreating clients per call (losing sessions) or failing to forward teardownAccount
  it('lazily creates one BirchMcpClient per registry, forwards teardownAccount, and resets cleanly', async() => {
    const tornDown: string[] = [];
    const fakeClient = {
      teardownAccount: vi.fn(async(accountId: string) => {
        tornDown.push(accountId);
      }),
    } as unknown as BirchMcpClient;

    const factory = vi.fn(() => fakeClient);
    const registry = new BirchClientRegistry(factory);

    // Teardown before client instantiation is a safe no-op.
    await registry.teardownAccount('org-before');
    expect(factory).not.toHaveBeenCalled();

    const c1 = registry.getClient();
    const c2 = registry.getClient();
    expect(c1).toBe(c2);
    expect(factory).toHaveBeenCalledTimes(1);

    await registry.teardownAccount('org-alpha');
    expect(tornDown).toEqual(['org-alpha']);

    registry.reset();
    registry.getClient();
    expect(factory).toHaveBeenCalledTimes(2);
  });
});
