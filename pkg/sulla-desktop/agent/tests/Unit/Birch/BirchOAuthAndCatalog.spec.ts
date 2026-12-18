// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import yaml from 'yaml';

const mocks = vi.hoisted(() => {
  const openExternal = vi.fn(async(_url: string) => undefined);
  const callbackQueue: Array<{
    redirectUri: string;
    codePromise: Promise<{ code: string }>;
    shutdown:    ReturnType<typeof vi.fn>;
  }> = [];
  const startOAuthCallbackServer = vi.fn(async() => {
    const next = callbackQueue.shift();
    if (!next) throw new Error('No synthetic OAuth callback server configured');
    return next;
  });

  const state = {
    containerVault:          true,
    approvalClientAvailable: true,
    accounts:                [] as Array<{ integration_id: string; account_id: string; label: string; active: boolean; connected: boolean }>,
    metadataValues:          [] as Array<{ integration_id: string; account_id: string; property: string; value: string }>,
    brokerRequests:          [] as Array<Record<string, unknown>>,
    brokerResponder:         async(_req: Record<string, unknown>): Promise<{ status: number; headers: Record<string, string>; body: unknown }> => ({
      status:  200,
      headers: { 'content-type': 'application/json' },
      body:    {},
    }),
  };

  const approvalClient = {
    importIntegrationAccount: vi.fn(async(_integrationId: string, _payload: Record<string, unknown>) => undefined),
  };

  const broker = {
    requestFor: vi.fn((context: Record<string, unknown>, req: Record<string, unknown>) => ({
      claims: context,
      ...req,
    })),
    execute: vi.fn(async(req: Record<string, unknown>) => {
      state.brokerRequests.push(req);
      return state.brokerResponder(req);
    }),
  };

  const integrationService = {
    getAccounts:         vi.fn(async(_integrationId: string, _opts?: Record<string, unknown>) => state.accounts.map(a => ({ ...a }))),
    getMetadataValues:   vi.fn(async(_integrationId: string, accountId: string) => state.metadataValues.filter(v => v.account_id === accountId)),
    prepareOAuthAccount: vi.fn(async(_integrationId: string, _accountId: string, _label?: string) => undefined),
    setAccountLabel:     vi.fn(async(_integrationId: string, _accountId: string, _label: string) => undefined),
    setIntegrationValue: vi.fn(async(_input: Record<string, unknown>) => undefined),
    setConnectionStatus: vi.fn(async() => undefined),
    setMultipleValues:   vi.fn(async() => undefined),
  };

  const postgresClient = {
    query:    vi.fn(async() => []),
    queryOne: vi.fn(async() => null),
  };

  class OAuthCallbackPortInUseError extends Error {
    constructor(message: string, readonly port: number) {
      super(message);
    }
  }

  return {
    openExternal,
    callbackQueue,
    startOAuthCallbackServer,
    OAuthCallbackPortInUseError,
    state,
    approvalClient,
    broker,
    integrationService,
    postgresClient,
  };
});

vi.mock('electron', () => ({
  app:           { getPath: () => '/tmp', getVersion: () => '0.0.0-test', isPackaged: false },
  safeStorage:   { isEncryptionAvailable: () => false },
  shell:         { openExternal: mocks.openExternal },
  BrowserWindow: vi.fn(),
}));
vi.mock('@pkg/main/containedAuthWindow', () => ({
  createContainedAuthWindow: () => {
    throw new Error('Birch OAuth uses the system browser, not an embedded window');
  },
}));
vi.mock('@pkg/utils/firstRunTraceSink', () => ({
  firstRunTrace:           vi.fn(),
  initFirstRunTraceEvents: vi.fn(),
  firstRunTraceSink:       {
    register: vi.fn(),
    resolve:  () => ({ trace: vi.fn(), listenForUiEvents: vi.fn() }),
  },
}));
vi.mock('../../../services/OAuthCallbackServer', () => ({
  OAuthCallbackPortInUseError: mocks.OAuthCallbackPortInUseError,
  startOAuthCallbackServer:    mocks.startOAuthCallbackServer,
}));
vi.mock('@pkg/vault-broker', () => ({
  usesContainerVaultAuthority:   () => mocks.state.containerVault,
  configuredVaultBrokerProvider: {
    getConfiguredApprovalClient:       vi.fn(() => (mocks.state.approvalClientAvailable ? mocks.approvalClient : null)),
    issueLocalBrokerContext:           vi.fn(async(input: Record<string, unknown>) => ({ sub: 'synthetic-user', ...input })),
    requireConfiguredCredentialBroker: () => mocks.broker,
  },
}));
vi.mock('../../../database/PostgresClient', () => ({
  postgresClient: mocks.postgresClient,
}));
vi.mock('../../../services/IntegrationService', () => ({
  getIntegrationService: () => mocks.integrationService,
}));

import { integrations } from '../../../integrations/catalog';
import { getOAuthProvider } from '../../../integrations/oauth';
import { BirchTeardownRegistry, birchTeardownRegistry } from '../../../integrations/oauth/birchTeardownRegistry';
import { BirchOAuthProvider } from '../../../integrations/oauth/providers/BirchOAuth';
import { validateIntegrationManifest } from '../../../integrations/schema';
import { OAuthService } from '../../../services/OAuthService';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../../../..');

describe('Birch Paid Ads Catalog, OAuth 2.1 PKCE+DCR, and Revocation', () => {
  beforeEach(() => {
    mocks.openExternal.mockReset().mockImplementation(async() => undefined);
    mocks.startOAuthCallbackServer.mockClear();
    mocks.callbackQueue.length = 0;
    mocks.broker.requestFor.mockClear();
    mocks.broker.execute.mockClear();
    mocks.approvalClient.importIntegrationAccount.mockReset().mockImplementation(async() => undefined);
    mocks.integrationService.getAccounts.mockClear();
    mocks.integrationService.getMetadataValues.mockClear();
    mocks.integrationService.prepareOAuthAccount.mockReset().mockImplementation(async() => undefined);
    mocks.integrationService.setAccountLabel.mockReset().mockImplementation(async() => undefined);
    mocks.integrationService.setIntegrationValue.mockReset().mockImplementation(async() => undefined);
    mocks.integrationService.setConnectionStatus.mockClear();
    mocks.integrationService.setMultipleValues.mockClear();
    mocks.postgresClient.query.mockClear();
    mocks.postgresClient.queryOne.mockClear();
    mocks.state.containerVault = true;
    mocks.state.approvalClientAvailable = true;
    mocks.state.accounts = [];
    mocks.state.metadataValues = [];
    mocks.state.brokerRequests = [];
    mocks.state.brokerResponder = async() => ({
      status:  200,
      headers: { 'content-type': 'application/json' },
      body:    {},
    });
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  // Story: Jonathon sees Birch in Integrations -> Paid Ads with OAuth Connect and zero manual API key fields
  // Asked: 2026-12-17 · Source: BIRCH-INTEGRATION-BRIEF.md / ACCEPTANCE-birch-integration.md (AC-1)
  // Catches: missing Paid Ads catalog entry, invalid integration.yaml manifest, missing bundled SVG icon, or accidental API key form fields
  it('exposes Birch in Paid Ads catalog and validates its bundled manifest and SVG assets with zero manual key fields', () => {
    const birch = integrations.birch;
    expect(birch).toBeDefined();
    expect(birch.id).toBe('birch');
    expect(birch.category).toBe('Paid Ads');
    expect(birch.comingSoon).toBe(false);
    expect(birch.authType).toBe('oauth');
    expect(birch.oauth).toBe(true);
    expect(birch.oauthProviderId).toBe('birch');
    expect(birch.oauthScopes).toEqual(['mcp_read', 'mcp_write']);
    expect(birch.properties ?? []).toEqual([]);
    expect(birch.icon).toBe('birch.svg');

    const manifestPath = path.join(REPO_ROOT, 'resources/integrations/birch/integration.yaml');
    const parsedManifest = yaml.parse(fs.readFileSync(manifestPath, 'utf8')) as unknown;
    const validation = validateIntegrationManifest(parsedManifest, 'birch');
    expect(validation.valid).toBe(true);
    expect(validation.errors).toEqual([]);
    expect(validation.data?.category).toBe('Paid Ads');
    expect(validation.data?.authType).toBe('oauth');
    expect(validation.data?.oauthProviderId).toBe('birch');
    expect(validation.data?.oauthScopes).toEqual(['mcp_read', 'mcp_write']);
    expect(validation.data?.properties).toEqual([]);

    for (const iconRelPath of [
      'pkg/sulla-desktop/assets/images/birch.svg',
      'resources/integrations/birch/birch.svg',
    ]) {
      const svgContent = fs.readFileSync(path.join(REPO_ROOT, iconRelPath), 'utf8').trim();
      expect(svgContent.startsWith('<svg')).toBe(true);
      expect(svgContent.endsWith('</svg>')).toBe(true);
    }
  });

  // Story: Jonathon signs into Birch using OAuth 2.1 PKCE (S256), public client auth, MCP resource binding, and full read+write scopes
  // Asked: 2026-12-17 · Source: BIRCH-INTEGRATION-BRIEF.md / ACCEPTANCE-birch-integration.md (AC-2)
  // Catches: broken BirchOAuthProvider registration, missing PKCE/resource/scopes, or duplicate scopes in authorize URL
  it('registers BirchOAuthProvider with PKCE S256, public client auth, MCP resource param, and deduplicated mcp_read mcp_write scopes', () => {
    const provider = getOAuthProvider('birch');
    expect(provider).toBeInstanceOf(BirchOAuthProvider);
    expect(provider?.config).toMatchObject({
      id:                   'birch',
      authorizeUrl:         'https://app.bir.ch/oauth/authorize',
      tokenUrl:             'https://app.bir.ch/oauth/token',
      revokeUrl:            'https://app.bir.ch/oauth/revoke',
      registrationEndpoint: 'https://app.bir.ch/oauth/register',
      scopes:               ['mcp_read', 'mcp_write'],
      clientAuthMethod:     'none',
      usePKCE:              true,
      extraAuthorizeParams: { resource: 'https://mcp.bir.ch/mcp' },
      extraTokenParams:     { resource: 'https://mcp.bir.ch/mcp' },
    });

    const authorizeUrl = new URL(
      provider!.buildAuthorizeUrl(
        'synthetic-client-1',
        'http://127.0.0.1:51111/oauth/callback',
        'synthetic-state-1',
        ['mcp_read', 'mcp_write'],
        'synthetic-challenge-s256',
      ),
    );
    expect(authorizeUrl.origin + authorizeUrl.pathname).toBe('https://app.bir.ch/oauth/authorize');
    expect(authorizeUrl.searchParams.get('client_id')).toBe('synthetic-client-1');
    expect(authorizeUrl.searchParams.get('redirect_uri')).toBe('http://127.0.0.1:51111/oauth/callback');
    expect(authorizeUrl.searchParams.get('scope')).toBe('mcp_read mcp_write');
    expect(authorizeUrl.searchParams.get('resource')).toBe('https://mcp.bir.ch/mcp');
    expect(authorizeUrl.searchParams.get('code_challenge')).toBe('synthetic-challenge-s256');
    expect(authorizeUrl.searchParams.get('code_challenge_method')).toBe('S256');
  });

  // Story: Jonathon can connect and reconnect Birch without redirect_uri_mismatch from a stale cached DCR client_id
  // Asked: 2026-12-17 · Source: BIRCH-INTEGRATION-BRIEF.md / ACCEPTANCE-birch-integration.md (AC-2)
  // Catches: OAuthService reusing a stale oauth_client_id bound to an old ephemeral loopback port instead of running fresh DCR per callback URI
  it('runs fresh RFC 7591 DCR per ephemeral callback port in Vault mode and exchanges code with PKCE + resource without client_secret', async() => {
    // Seed Vault metadata with a stale client_id from an earlier connection on a different port.
    mocks.state.metadataValues = [
      { integration_id: 'birch', account_id: 'org-alpha', property: 'oauth_client_id', value: 'stale-client-from-old-port' },
    ];

    const shutdown1 = vi.fn();
    const shutdown2 = vi.fn();
    mocks.callbackQueue.push(
      {
        redirectUri: 'http://127.0.0.1:51111/oauth/callback',
        codePromise: Promise.resolve({ code: 'synthetic-auth-code-1' }),
        shutdown:    shutdown1,
      },
      {
        redirectUri: 'http://127.0.0.1:52222/oauth/callback',
        codePromise: Promise.resolve({ code: 'synthetic-auth-code-2' }),
        shutdown:    shutdown2,
      },
    );

    let registrationCounter = 0;
    mocks.state.brokerResponder = async(req) => {
      if (req.operation === 'oauth.register') {
        registrationCounter += 1;
        return {
          status:  201,
          headers: { 'content-type': 'application/json' },
          body:    { updated: true, operation: 'oauth.register', client_id: `fresh-dcr-client-${ registrationCounter }` },
        };
      }
      if (req.operation === 'oauth.exchange') {
        return {
          status:  200,
          headers: { 'content-type': 'application/json' },
          body:    {
            updated:    true,
            operation:  'oauth.exchange',
            token_type: 'Bearer',
            expires_in: 3600,
            scope:      'mcp_read mcp_write',
          },
        };
      }
      throw new Error(`Unexpected broker operation: ${ String(req.operation) }`);
    };

    const service = new OAuthService();
    try {
      const firstTokens = await service.startFlow('birch', 'birch', 'ignored-stale-arg', '', 'org-alpha');
      const secondTokens = await service.startFlow('birch', 'birch', 'ignored-stale-arg', '', 'org-alpha');

      expect(firstTokens.oauth_client_id).toBe('fresh-dcr-client-1');
      expect(secondTokens.oauth_client_id).toBe('fresh-dcr-client-2');
    } finally {
      service.shutdown();
    }

    const registerCalls = mocks.state.brokerRequests.filter(r => r.operation === 'oauth.register');
    const exchangeCalls = mocks.state.brokerRequests.filter(r => r.operation === 'oauth.exchange');
    expect(registerCalls).toHaveLength(2);
    expect(exchangeCalls).toHaveLength(2);

    // Each DCR request binds its own ephemeral loopback redirect_uri and public client metadata.
    expect(registerCalls[0]).toMatchObject({
      url:        'https://app.bir.ch/oauth/register',
      method:     'POST',
      ref:        { integrationId: 'birch', accountId: 'org-alpha' },
      injections: [],
      body:       {
        redirect_uris:              ['http://127.0.0.1:51111/oauth/callback'],
        token_endpoint_auth_method: 'none',
        grant_types:                ['authorization_code', 'refresh_token'],
        response_types:             ['code'],
        scope:                      'mcp_read mcp_write',
      },
    });
    expect(registerCalls[1]).toMatchObject({
      url:  'https://app.bir.ch/oauth/register',
      body: {
        redirect_uris: ['http://127.0.0.1:52222/oauth/callback'],
      },
    });

    // Authorize URLs opened in the browser carry each fresh client_id, PKCE S256, and MCP resource.
    expect(mocks.openExternal).toHaveBeenCalledTimes(2);
    const url1 = new URL(mocks.openExternal.mock.calls[0][0]);
    const url2 = new URL(mocks.openExternal.mock.calls[1][0]);
    expect(url1.searchParams.get('client_id')).toBe('fresh-dcr-client-1');
    expect(url2.searchParams.get('client_id')).toBe('fresh-dcr-client-2');
    expect(url1.searchParams.get('resource')).toBe('https://mcp.bir.ch/mcp');
    expect(url1.searchParams.get('code_challenge_method')).toBe('S256');
    expect(url1.searchParams.get('code_challenge')).toBeTruthy();

    // Token exchanges send fresh client_id, PKCE code_verifier, resource, and zero client_secret injections.
    const exchangeBody1 = exchangeCalls[0].body as Record<string, string>;
    const exchangeBody2 = exchangeCalls[1].body as Record<string, string>;
    expect(exchangeCalls[0]).toMatchObject({
      url:        'https://app.bir.ch/oauth/token',
      injections: [],
    });
    expect(exchangeBody1.client_id).toBe('fresh-dcr-client-1');
    expect(exchangeBody1.code).toBe('synthetic-auth-code-1');
    expect(exchangeBody1.redirect_uri).toBe('http://127.0.0.1:51111/oauth/callback');
    expect(exchangeBody1.resource).toBe('https://mcp.bir.ch/mcp');
    expect(exchangeBody1.code_verifier).toBeTruthy();
    expect(exchangeBody1.client_secret).toBeUndefined();

    expect(exchangeBody2.client_id).toBe('fresh-dcr-client-2');
    expect(exchangeBody2.redirect_uri).toBe('http://127.0.0.1:52222/oauth/callback');
    expect(shutdown1).toHaveBeenCalled();
    expect(shutdown2).toHaveBeenCalled();
  });

  // Story: Jonathon can cancel an in-progress Birch OAuth sign-in without leaving a stuck flow or partial token
  // Asked: 2026-12-17 · Source: BIRCH-INTEGRATION-BRIEF.md (Break-it Charter: cancelling OAuth mid-flow)
  // Catches: cancelFlow failing to abort an active Birch authorization attempt or still running token exchange
  it('cancels an in-flight Birch OAuth flow cleanly without exchanging tokens', async() => {
    let rejectCallback!: (err: Error) => void;
    const pendingCodePromise = new Promise<{ code: string }>((_resolve, reject) => {
      rejectCallback = reject;
    });
    const shutdown = vi.fn(() => {
      rejectCallback(new Error('OAuth flow cancelled by user'));
    });

    mocks.callbackQueue.push({
      redirectUri: 'http://127.0.0.1:53333/oauth/callback',
      codePromise: pendingCodePromise,
      shutdown,
    });
    mocks.state.brokerResponder = async(req) => {
      if (req.operation === 'oauth.register') {
        return {
          status:  201,
          headers: { 'content-type': 'application/json' },
          body:    { updated: true, operation: 'oauth.register', client_id: 'cancel-test-client' },
        };
      }
      throw new Error(`Unexpected broker operation after cancel: ${ String(req.operation) }`);
    };

    const service = new OAuthService();
    try {
      const flowPromise = service.startFlow('birch', 'birch', '', '', 'org-cancel');

      // Wait until the browser authorize URL is opened, then cancel the active flow.
      await vi.waitFor(() => {
        expect(mocks.openExternal).toHaveBeenCalledOnce();
      });
      expect(service.cancelFlow('birch')).toBe(true);

      await expect(flowPromise).rejects.toThrow(/cancel/i);
      expect(mocks.state.brokerRequests.some(r => r.operation === 'oauth.exchange')).toBe(false);
      expect(service.cancelFlow('birch')).toBe(false);
    } finally {
      service.shutdown();
    }
  });

  // Story: Disconnecting a Birch account in Vault mode revokes tokens using catalog fallback, passes client_id, and tears down only that account's MCP session
  // Asked: 2026-12-17 · Source: BIRCH-INTEGRATION-BRIEF.md / ACCEPTANCE-birch-integration.md (AC-7)
  // Catches: Vault revoke failing when provider_id is absent from Vault metadata, omitting client_id for public DCR client, or failing to invoke teardown for the disconnected account
  it('revokes Birch tokens in Vault mode with catalog fallback, client_id form param, and per-account teardown callback', async() => {
    // Vault OAuthTokenStore stores token_type, expires_at, oauth_client_id — not provider_id.
    mocks.state.metadataValues = [
      { integration_id: 'birch', account_id: 'org-alpha', property: 'token_type', value: 'Bearer' },
      { integration_id: 'birch', account_id: 'org-alpha', property: 'expires_at', value: String(Date.now() + 3600_000) },
      { integration_id: 'birch', account_id: 'org-alpha', property: 'oauth_client_id', value: 'dcr-client-alpha' },
    ];
    mocks.state.brokerResponder = async() => ({
      status:  200,
      headers: { 'content-type': 'application/json' },
      body:    { revoked: true },
    });

    const tornDown: string[] = [];
    const unregister = birchTeardownRegistry.register((accountId) => {
      tornDown.push(accountId);
    });

    try {
      const service = new OAuthService();
      await service.revokeTokens('birch', 'org-alpha');

      expect(mocks.state.brokerRequests).toHaveLength(1);
      expect(mocks.state.brokerRequests[0]).toMatchObject({
        operation:  'oauth.revoke',
        ref:        { integrationId: 'birch', accountId: 'org-alpha' },
        url:        'https://app.bir.ch/oauth/revoke',
        method:     'POST',
        body:       { client_id: 'dcr-client-alpha' },
        injections: [{ field: 'access_token', target: 'form', name: 'token', scheme: 'raw' }],
      });
      expect(tornDown).toEqual(['org-alpha']);
    } finally {
      unregister();
    }
  });

  // Story: Disconnecting an already-cleared Birch account still finishes cleanly and tears down any lingering MCP session cache
  // Asked: 2026-12-17 · Source: BIRCH-INTEGRATION-BRIEF.md / ACCEPTANCE-birch-integration.md (AC-7)
  // Catches: repeated disconnect throwing credential_field_missing and skipping Birch session teardown
  it('treats credential_field_missing during Vault revoke as already cleared and still tears down the account session', async() => {
    mocks.state.metadataValues = [];
    mocks.state.brokerResponder = async() => {
      const err = new Error('Requested credential field is unavailable') as Error & { code?: string; status?: number };
      err.code = 'credential_field_missing';
      err.status = 404;
      throw err;
    };

    const tornDown: string[] = [];
    const unregister = birchTeardownRegistry.register((accountId) => {
      tornDown.push(accountId);
    });

    try {
      const service = new OAuthService();
      await expect(service.revokeTokens('birch', 'org-stale')).resolves.toBeUndefined();
      expect(tornDown).toEqual(['org-stale']);
    } finally {
      unregister();
    }
  });

  // Story: A failing teardown listener never prevents other Birch teardown listeners from clearing cached sessions
  // Asked: 2026-12-17 · Source: BIRCH-INTEGRATION-BRIEF.md / ACCEPTANCE-birch-integration.md (AC-7)
  // Catches: one broken teardown handler blocking BirchMcpClient session cleanup on disconnect
  it('isolates BirchTeardownRegistry handler errors and supports unregistration', async() => {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const registry = new BirchTeardownRegistry();
    const provider = new BirchOAuthProvider(registry);
    const called: string[] = [];

    const unsubBad = registry.register(() => {
      throw new Error('synthetic teardown failure');
    });
    const unsubGood = registry.register((accountId) => {
      called.push(accountId);
    });

    await provider.onTokensRevoked({ integrationId: 'birch', accountId: 'org-beta', providerId: 'birch' });
    expect(called).toEqual(['org-beta']);
    expect(warnSpy).toHaveBeenCalledOnce();

    unsubBad();
    unsubGood();
    await provider.onTokensRevoked({ integrationId: 'birch', accountId: 'org-beta', providerId: 'birch' });
    expect(called).toEqual(['org-beta']);
  });

  // Story: Cancelling or failing a UI-initiated public DCR OAuth flow (Birch or Robinhood) leaves zero Vault writes and never corrupts existing accounts
  // Asked: 2026-12-17 · Source: Projects/sulla-desktop/acceptance-evidence/birch/acceptance-report-2026-12-18.md (BIRCH-2)
  // Catches: pre-consent Vault writes (importIntegrationAccount, prepareOAuthAccount, or broker oauth.register) leaving orphan disconnected accounts on cancel
  it('performs zero Vault writes when a UI-initiated Birch or Robinhood public DCR flow is cancelled mid-browser', async() => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async() => new Response(
      JSON.stringify({ client_id: 'direct-public-dcr-cancel-id' }),
      { status: 201, headers: { 'content-type': 'application/json' } },
    ));

    for (const [integrationId, providerId, expectedRegUrl] of [
      ['birch', 'birch', 'https://app.bir.ch/oauth/register'],
      ['robinhood', 'robinhood', 'https://agent.robinhood.com/oauth/trading/register'],
    ] as const) {
      let rejectCallback!: (err: Error) => void;
      const codePromise = new Promise<{ code: string }>((_resolve, reject) => {
        rejectCallback = reject;
      });
      const shutdown = vi.fn(() => {
        rejectCallback(new Error('OAuth flow cancelled by user'));
      });
      mocks.callbackQueue.push({
        redirectUri: 'http://127.0.0.1:54111/oauth/callback',
        codePromise,
        shutdown,
      });

      const service = new OAuthService();
      try {
        const flowPromise = service.startFlow(integrationId, providerId, '', '', 'org-cancel', [], true, 'Cancelled Org');
        await vi.waitFor(() => {
          expect(mocks.openExternal).toHaveBeenCalled();
        });
        expect(service.cancelFlow(integrationId)).toBe(true);
        await expect(flowPromise).rejects.toThrow(/cancel/i);
      } finally {
        service.shutdown();
      }

      expect(fetchSpy).toHaveBeenCalledWith(expectedRegUrl, expect.objectContaining({ method: 'POST' }));
      expect(mocks.approvalClient.importIntegrationAccount).not.toHaveBeenCalled();
      expect(mocks.integrationService.prepareOAuthAccount).not.toHaveBeenCalled();
      expect(mocks.state.brokerRequests).toHaveLength(0);
      mocks.openExternal.mockClear();
    }
  });

  // Story: Completing a UI-initiated public DCR OAuth flow persists the account atomically in Vault only after browser consent succeeds
  // Asked: 2026-12-17 · Source: Projects/sulla-desktop/acceptance-evidence/birch/acceptance-report-2026-12-18.md (BIRCH-2)
  // Catches: writing oauth_client_id before browser consent, passing connected in importIntegrationAccount payload, or routing UI public DCR through broker oauth.register
  it('registers public DCR directly over HTTPS and persists atomically via importIntegrationAccount only after browser consent succeeds (Birch & Robinhood)', async() => {
    for (const [integrationId, providerId, expectedRegUrl] of [
      ['birch', 'birch', 'https://app.bir.ch/oauth/register'],
      ['robinhood', 'robinhood', 'https://agent.robinhood.com/oauth/trading/register'],
    ] as const) {
      const events: string[] = [];
      let resolveCallback!: (value: { code: string }) => void;
      const codePromise = new Promise<{ code: string }>((resolve) => {
        resolveCallback = resolve;
      });

      mocks.callbackQueue.push({
        redirectUri: 'http://127.0.0.1:54222/oauth/callback',
        codePromise,
        shutdown:    vi.fn(),
      });

      vi.spyOn(globalThis, 'fetch').mockImplementation(async(input) => {
        events.push(`dcr:${ String(input) }`);
        return new Response(
          JSON.stringify({ client_id: `direct-dcr-${ integrationId }` }),
          { status: 201, headers: { 'content-type': 'application/json' } },
        );
      });
      mocks.openExternal.mockImplementation(async() => {
        events.push('openExternal');
      });
      mocks.approvalClient.importIntegrationAccount.mockImplementation(async() => {
        events.push('importIntegrationAccount');
      });
      mocks.state.brokerResponder = async(req) => {
        events.push(`broker:${ String(req.operation) }`);
        return {
          status:  200,
          headers: { 'content-type': 'application/json' },
          body:    { updated: true, operation: 'oauth.exchange', token_type: 'Bearer', expires_in: 3600 },
        };
      };

      const service = new OAuthService();
      try {
        const flowPromise = service.startFlow(integrationId, providerId, '', '', 'acme-ads', [], true, 'Acme Ads');

        await vi.waitFor(() => {
          expect(events).toContain('openExternal');
        });
        // Before browser consent resolves, zero Vault writes may have occurred.
        expect(mocks.approvalClient.importIntegrationAccount).not.toHaveBeenCalled();
        expect(mocks.integrationService.prepareOAuthAccount).not.toHaveBeenCalled();

        events.push('callbackResolved');
        resolveCallback({ code: 'synthetic-consent-code' });
        const tokens = await flowPromise;
        expect(tokens.oauth_client_id).toBe(`direct-dcr-${ integrationId }`);
      } finally {
        service.shutdown();
      }

      expect(events).toEqual([
        `dcr:${ expectedRegUrl }`,
        'openExternal',
        'callbackResolved',
        'importIntegrationAccount',
        'broker:oauth.exchange',
      ]);
      expect(mocks.approvalClient.importIntegrationAccount).toHaveBeenCalledWith(integrationId, {
        accountId: 'acme-ads',
        label:     'Acme Ads',
        active:    false,
        values:    { oauth_client_id: `direct-dcr-${ integrationId }` },
      });
      const persistedPayload = mocks.approvalClient.importIntegrationAccount.mock.calls[0][1];
      expect('connected' in persistedPayload).toBe(false);
      expect(mocks.integrationService.prepareOAuthAccount).not.toHaveBeenCalled();
      expect(mocks.state.brokerRequests.some(r => r.operation === 'oauth.register')).toBe(false);

      mocks.approvalClient.importIntegrationAccount.mockClear();
      mocks.state.brokerRequests = [];
      mocks.openExternal.mockReset().mockImplementation(async() => undefined);
    }
  });

  // Story: Failed or malformed direct DCR responses throw sanitized errors without leaking raw body secrets or misclassifying as offline fetch errors
  // Asked: 2026-12-17 · Source: Projects/sulla-desktop/acceptance-evidence/birch/acceptance-report-2026-12-18.md (BIRCH-2)
  // Catches: raw DCR error bodies leaking into UI/logs, error messages containing "fetch" (causing offline misclassification), or invalid client_ids being accepted
  it('sanitizes direct DCR errors for non-2xx, invalid JSON, and missing/empty/oversized client_id without leaking body or "fetch"', async() => {
    const oversizedId = 'c'.repeat(4097);
    const cases: Array<{ name: string; response: () => Response; expectedMatch: RegExp; forbiddenSubstrings: string[] }> = [
      {
        name:                'non-2xx status',
        response:            () => new Response('raw_secret_body_leak fetch error', { status: 502 }),
        expectedMatch:       /Dynamic client registration failed \(status 502\)/,
        forbiddenSubstrings: ['raw_secret_body_leak', 'fetch'],
      },
      {
        name:                'invalid JSON',
        response:            () => new Response('<html>secret_html_leak fetch</html>', { status: 200 }),
        expectedMatch:       /Dynamic client registration returned an invalid response/,
        forbiddenSubstrings: ['secret_html_leak', 'fetch'],
      },
      {
        name:                'missing client_id',
        response:            () => new Response(JSON.stringify({ ok: true }), { status: 201 }),
        expectedMatch:       /Dynamic client registration returned an invalid client_id/,
        forbiddenSubstrings: ['fetch'],
      },
      {
        name:                'empty client_id',
        response:            () => new Response(JSON.stringify({ client_id: '' }), { status: 201 }),
        expectedMatch:       /Dynamic client registration returned an invalid client_id/,
        forbiddenSubstrings: ['fetch'],
      },
      {
        name:                'oversized client_id (>4096)',
        response:            () => new Response(JSON.stringify({ client_id: oversizedId }), { status: 201 }),
        expectedMatch:       /Dynamic client registration returned an invalid client_id/,
        forbiddenSubstrings: ['fetch', oversizedId.slice(0, 100)],
      },
    ];

    for (const testCase of cases) {
      mocks.callbackQueue.push({
        redirectUri: 'http://127.0.0.1:54333/oauth/callback',
        codePromise: new Promise(() => undefined),
        shutdown:    vi.fn(),
      });
      vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(testCase.response());

      const service = new OAuthService();
      try {
        let caught: Error | null = null;
        try {
          await service.startFlow('birch', 'birch', '', '', 'org-err', [], true, 'Error Org');
        } catch (err) {
          caught = err as Error;
        }
        expect(caught, testCase.name).toBeInstanceOf(Error);
        expect(caught!.message, testCase.name).toMatch(testCase.expectedMatch);
        for (const forbidden of testCase.forbiddenSubstrings) {
          expect(caught!.message.toLowerCase(), `${ testCase.name } must not contain ${ forbidden }`).not.toContain(forbidden.toLowerCase());
        }
      } finally {
        service.shutdown();
      }
    }

    expect(mocks.openExternal).not.toHaveBeenCalled();
    expect(mocks.approvalClient.importIntegrationAccount).not.toHaveBeenCalled();
    expect(mocks.state.brokerRequests).toHaveLength(0);
  });

  // Story: UI-initiated OAuth in Vault mode fails fast before opening the browser when the Vault approval client is unavailable
  // Asked: 2026-12-17 · Source: Projects/sulla-desktop/acceptance-evidence/birch/acceptance-report-2026-12-18.md (BIRCH-2)
  // Catches: opening the browser or running DCR when Desktop Vault approval client is null
  it('fails fast before opening browser or running DCR when getConfiguredApprovalClient returns null', async() => {
    mocks.state.approvalClientAvailable = false;
    const fetchSpy = vi.spyOn(globalThis, 'fetch');

    const service = new OAuthService();
    try {
      await expect(
        service.startFlow('birch', 'birch', '', '', 'org-no-vault', [], true, 'No Vault Org'),
      ).rejects.toThrow(/Desktop vault service is unavailable/);
    } finally {
      service.shutdown();
    }

    expect(mocks.startOAuthCallbackServer).not.toHaveBeenCalled();
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(mocks.openExternal).not.toHaveBeenCalled();
    expect(mocks.approvalClient.importIntegrationAccount).not.toHaveBeenCalled();
  });

  // Story: Non-DCR native OAuth providers check existing accounts strictly, defer prepareOAuthAccount until after consent only when missing, and never call importIntegrationAccount
  // Asked: 2026-12-17 · Source: Projects/sulla-desktop/acceptance-evidence/birch/acceptance-report-2026-12-18.md (BIRCH-2)
  // Catches: non-DCR providers calling importIntegrationAccount, creating accounts before consent, or duplicating prepareOAuthAccount for an existing account
  it('defers prepareOAuthAccount until after consent for missing non-DCR native OAuth accounts and skips it when account already exists', async() => {
    const events: string[] = [];
    mocks.state.accounts = [];
    mocks.state.brokerResponder = async(req) => {
      events.push(`broker:${ String(req.operation) }`);
      return {
        status:  200,
        headers: { 'content-type': 'application/json' },
        body:    { updated: true, operation: 'oauth.exchange', token_type: 'Bearer', expires_in: 3600 },
      };
    };
    mocks.integrationService.prepareOAuthAccount.mockImplementation(async() => {
      events.push('prepareOAuthAccount');
    });

    // 1. Missing account + cancelled -> prepareOAuthAccount is NEVER called.
    let rejectCancel!: (err: Error) => void;
    mocks.callbackQueue.push({
      redirectUri: 'http://127.0.0.1:54444/oauth/callback',
      codePromise: new Promise<{ code: string }>((_resolve, reject) => { rejectCancel = reject; }),
      shutdown:    vi.fn(() => rejectCancel(new Error('OAuth flow cancelled by user'))),
    });

    const service = new OAuthService();
    try {
      const cancelledFlow = service.startFlow('gmail', 'google', 'google-cid', 'google-csec', 'work', [], true, 'Work Gmail');
      await vi.waitFor(() => expect(mocks.openExternal).toHaveBeenCalledOnce());
      service.cancelFlow('gmail');
      await expect(cancelledFlow).rejects.toThrow(/cancel/i);
      expect(mocks.integrationService.getAccounts).toHaveBeenCalledWith('gmail', { strict: true });
      expect(mocks.integrationService.prepareOAuthAccount).not.toHaveBeenCalled();
      expect(mocks.approvalClient.importIntegrationAccount).not.toHaveBeenCalled();

      // 2. Missing account + authorized -> prepareOAuthAccount runs AFTER consent and BEFORE exchange; importIntegrationAccount never called.
      mocks.callbackQueue.push({
        redirectUri: 'http://127.0.0.1:54445/oauth/callback',
        codePromise: Promise.resolve({ code: 'google-code-1' }),
        shutdown:    vi.fn(),
      });
      await service.startFlow('gmail', 'google', 'google-cid', 'google-csec', 'work', [], true, 'Work Gmail');
      expect(mocks.integrationService.prepareOAuthAccount).toHaveBeenCalledWith('gmail', 'work', 'Work Gmail');
      expect(events).toEqual(['prepareOAuthAccount', 'broker:oauth.exchange']);
      expect(mocks.approvalClient.importIntegrationAccount).not.toHaveBeenCalled();

      // 3. Existing account (case-insensitive match) -> prepareOAuthAccount is skipped even after consent.
      mocks.integrationService.prepareOAuthAccount.mockClear();
      mocks.state.accounts = [
        { integration_id: 'gmail', account_id: 'WORK', label: 'Work Gmail', active: true, connected: false },
      ];
      mocks.callbackQueue.push({
        redirectUri: 'http://127.0.0.1:54446/oauth/callback',
        codePromise: Promise.resolve({ code: 'google-code-2' }),
        shutdown:    vi.fn(),
      });
      await service.startFlow('gmail', 'google', 'google-cid', 'google-csec', 'work', [], true, 'Work Gmail');
      expect(mocks.integrationService.prepareOAuthAccount).not.toHaveBeenCalled();
      expect(mocks.approvalClient.importIntegrationAccount).not.toHaveBeenCalled();
    } finally {
      service.shutdown();
    }
  });

  // Story: Legacy DB mode defers oauth_client_id and setAccountLabel writes until after token exchange succeeds
  // Asked: 2026-12-17 · Source: Projects/sulla-desktop/acceptance-evidence/birch/acceptance-report-2026-12-18.md (BIRCH-2)
  // Catches: legacy DB mode writing oauth_client_id during DCR before consent or writing labels on cancelled flows
  it('defers oauth_client_id and setAccountLabel in legacy DB mode until after token exchange succeeds', async() => {
    mocks.state.containerVault = false;
    const events: string[] = [];

    vi.spyOn(globalThis, 'fetch').mockImplementation(async(input) => {
      const url = String(input);
      if (url === 'https://app.bir.ch/oauth/register') {
        events.push('dcr');
        return new Response(JSON.stringify({ client_id: 'legacy-dcr-client' }), {
          status:  201,
          headers: { 'content-type': 'application/json' },
        });
      }
      if (url === 'https://app.bir.ch/oauth/token') {
        events.push('exchange');
        return new Response(JSON.stringify({ access_token: 'legacy-access', token_type: 'Bearer', expires_in: 3600 }), {
          status:  200,
          headers: { 'content-type': 'application/json' },
        });
      }
      throw new Error(`Unexpected fetch URL: ${ url }`);
    });
    mocks.integrationService.setIntegrationValue.mockImplementation(async() => {
      events.push('setIntegrationValue');
    });
    mocks.integrationService.setAccountLabel.mockImplementation(async() => {
      events.push('setAccountLabel');
    });

    // 1. Cancelled legacy DB flow writes neither oauth_client_id nor account label.
    let rejectCancel!: (err: Error) => void;
    mocks.callbackQueue.push({
      redirectUri: 'http://127.0.0.1:54555/oauth/callback',
      codePromise: new Promise<{ code: string }>((_resolve, reject) => { rejectCancel = reject; }),
      shutdown:    vi.fn(() => rejectCancel(new Error('OAuth flow cancelled by user'))),
    });

    const service = new OAuthService();
    try {
      const cancelled = service.startFlow('birch', 'birch', '', '', 'org-legacy', [], true, 'Legacy Org');
      await vi.waitFor(() => expect(mocks.openExternal).toHaveBeenCalledOnce());
      service.cancelFlow('birch');
      await expect(cancelled).rejects.toThrow(/cancel/i);
      expect(mocks.integrationService.setIntegrationValue).not.toHaveBeenCalled();
      expect(mocks.integrationService.setAccountLabel).not.toHaveBeenCalled();

      // 2. Successful legacy DB flow writes oauth_client_id and setAccountLabel only after token exchange.
      events.length = 0;
      mocks.callbackQueue.push({
        redirectUri: 'http://127.0.0.1:54556/oauth/callback',
        codePromise: Promise.resolve({ code: 'legacy-auth-code' }),
        shutdown:    vi.fn(),
      });
      await service.startFlow('birch', 'birch', '', '', 'org-legacy', [], true, 'Legacy Org');
      expect(events).toEqual(['dcr', 'exchange', 'setIntegrationValue', 'setAccountLabel']);
      expect(mocks.integrationService.setIntegrationValue).toHaveBeenCalledWith({
        integration_id: 'birch',
        account_id:     'org-legacy',
        property:       'oauth_client_id',
        value:          'legacy-dcr-client',
      });
      expect(mocks.integrationService.setAccountLabel).toHaveBeenCalledWith('birch', 'org-legacy', 'Legacy Org');
    } finally {
      service.shutdown();
    }
  });
});
