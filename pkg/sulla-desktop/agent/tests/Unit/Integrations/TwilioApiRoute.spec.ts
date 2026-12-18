// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import '../../Support/TestHomeEnv';
import { EventEmitter } from 'node:events';

import { describe, expect, it, vi } from 'vitest';

vi.mock('electron', () => {
  const app = { getPath: () => '/tmp', getVersion: () => '0.0.0-test', isPackaged: false };
  return { default: { app }, app, ipcMain: { handle: vi.fn(), on: vi.fn() }, safeStorage: {} };
});

vi.mock('@pkg/agent/services/WebSocketClientService', () => ({
  getWebSocketClientService: () => ({ connect: () => {}, onMessage: () => () => {}, send: async() => true }),
}));

import { TwilioApiRoute } from '../../../../main/TwilioApiRoute';
import { ChatCompletionsServer } from '../../../../main/chatCompletionsServer';
import { TwilioClient, type TwilioCaller } from '../../../integrations/twilio/TwilioClient';
import { TwilioError } from '../../../integrations/twilio/TwilioError';
import { LocalVaultBrokerClient } from '../../../../vault-broker';

import type {
  BrokerExecuteRequest,
  BrokerExecuteResponse,
  BrokerIntegrationMetadataResponse,
} from '../../../../../../services/sulla-vault/src/contracts';
import type { ToolExecutionContext } from '../../../tools/executionContext';
import type { Request, Response as ExpressResponse } from 'express';

const ALPHA_SID = 'AC11111111111111111111111111111111';
const BETA_SID = 'AC22222222222222222222222222222222';
const ALPHA_KEY_SID = `${ 'SK' }${ '1'.repeat(32) }`;
const ALPHA_FROM = '+15551110001';
const BETA_FROM = '+15552220002';

const TRUSTED_CONTEXT: ToolExecutionContext = {
  v:                1,
  iss:              'sulla-desktop',
  aud:              'sulla-tools',
  iat:              1_700_000_000,
  sub:              '01234567-89ab-4000-a000-0123456789ab',
  agent_id:         'synthetic-agent',
  pod_id:           'desktop-main',
  thread_id:        'synthetic-thread',
  job_id:           'synthetic-job',
  request_id:       'synthetic-request',
  jti:              'synthetic-jti',
  exp:              Number.MAX_SAFE_INTEGER,
  scopes:           ['twilio/*'],
  credential_scope: { integration_id: 'twilio' },
};

function makeMetadataResponse(accountFilter?: string): BrokerIntegrationMetadataResponse {
  const accounts: BrokerIntegrationMetadataResponse['accounts'] = [
    {
      accountId:          'alpha',
      label:              'Alpha Workspace',
      connected:          true,
      credentialRequired: true,
      active:             true,
      revision:           1,
      properties:         {
        account_sid:         ALPHA_SID,
        api_key_sid:         ALPHA_KEY_SID,
        friendly_name:       'Alpha Workspace',
        default_from_number: ALPHA_FROM,
        region:              'us1',
        has_api_key:         'true',
        has_auth_token:      'false',
        usable:              'true',
      },
    },
    {
      accountId:          'beta',
      label:              'Beta Workspace',
      connected:          true,
      credentialRequired: true,
      active:             false,
      revision:           1,
      properties:         {
        account_sid:         BETA_SID,
        friendly_name:       'Beta Workspace',
        default_from_number: BETA_FROM,
        region:              'us1',
        has_api_key:         'false',
        has_auth_token:      'true',
        usable:              'true',
      },
    },
  ];
  return {
    integrationId:   'twilio',
    activeAccountId: 'alpha',
    accounts:        accountFilter ? accounts.filter(a => a.accountId === accountFilter) : accounts,
  };
}

function makeRouteFixture(executeImpl?: (req: BrokerExecuteRequest) => Promise<BrokerExecuteResponse>) {
  const executedRequests: BrokerExecuteRequest[] = [];
  const broker = new LocalVaultBrokerClient(
    'https://127.0.0.1',
    { serviceId: 'fixture', serviceToken: 'fake-token' },
    async() => Response.json({ status: 200, headers: {}, body: {} }),
  );
  const executeSpy = vi.spyOn(broker, 'execute').mockImplementation(async(request) => {
    executedRequests.push(request);
    if (executeImpl) return executeImpl(request);
    return { status: 200, headers: {}, body: { sid: ALPHA_SID, status: 'active' } };
  });
  const metadataSpy = vi.spyOn(broker, 'integrationMetadataForAgent').mockImplementation(
    async(_ctx, _integrationId, accountId) => makeMetadataResponse(accountId),
  );
  const client = new TwilioClient({
    broker,
    context: async(caller, accountId) => ({
      ...(caller.execution ?? TRUSTED_CONTEXT),
      credential_scope: { integration_id: 'twilio', ...(accountId ? { account_id: accountId } : {}) },
    }),
  });
  const callerResolver = vi.fn(
    async(_request: Request, _name: string, signal: AbortSignal, accountId?: string): Promise<TwilioCaller> => ({
      execution: {
        ...TRUSTED_CONTEXT,
        credential_scope: { integration_id: 'twilio', ...(accountId ? { account_id: accountId } : {}) },
      },
      signal,
    }),
  );
  const route = new TwilioApiRoute(() => client, callerResolver);
  return { route, client, broker, executedRequests, executeSpy, metadataSpy, callerResolver };
}

function makeRequest(accountId: string, body: unknown, headers: Record<string, string> = {}): Request {
  return {
    params: { accountId },
    body,
    headers,
  } as unknown as Request;
}

function makeResponse() {
  const response = new EventEmitter() as unknown as ExpressResponse & {
    statusCode?: number;
    jsonBody?:   unknown;
    headersMap:  Record<string, string>;
  };
  const headersMap: Record<string, string> = {};
  Object.assign(response, {
    writableEnded: false,
    headersMap,
    status:        vi.fn((code: number) => { Object.assign(response, { statusCode: code }); return response }),
    json:          vi.fn((payload: unknown) => {
      Object.assign(response, { writableEnded: true, jsonBody: payload });
      return response;
    }),
    setHeader:     vi.fn((name: string, value: string | number) => {
      headersMap[name.toLowerCase()] = String(value);
    }),
  });
  return response;
}

describe('TwilioApiRoute (/v1/tools/:accountId/twilio/:endpoint/call and /v1/proxy/:accountId/twilio)', () => {
  // Story: Named Twilio API routes inject accountId from the route parameter, unwrap optional params envelopes, and resolve callers with twilio_<name>
  // Asked: 2026-12-17 · Source: /mnt/sulla-files/Projects/sulla-desktop/ACCEPTANCE-twilio-cli-tools.md (Criteria 3, 5, 8)
  // Catches: ignoring route accountId, failing on twilio_-prefixed endpoint names, or silently accepting mismatched body accountId
  it('routes named tools with accountId injected from the route param and rejects mismatched body accountId or invalid route accountId', async() => {
    const f = makeRouteFixture(async() => ({ status: 200, headers: {}, body: { incoming_phone_numbers: [{ sid: 'PN11111111111111111111111111111111' }] } }));

    // 1. Named call with twilio_ prefix and { params: ... } wrapper targets beta account.
    const res = makeResponse();
    await f.route.handle(makeRequest('beta', { params: { pageSize: 5 } }), res, 'twilio_list_numbers');
    expect(f.callerResolver).toHaveBeenCalledWith(expect.anything(), 'twilio_list_numbers', expect.any(AbortSignal), 'beta');
    expect(res.json).toHaveBeenCalledWith({
      success: true,
      result:  { incoming_phone_numbers: [{ sid: 'PN11111111111111111111111111111111' }] },
    });
    expect(f.executedRequests).toHaveLength(1);
    expect(f.executedRequests[0].ref).toEqual({ integrationId: 'twilio', accountId: 'beta' });
    expect(f.executedRequests[0].url).toContain(`/2010-04-01/Accounts/${ BETA_SID }/IncomingPhoneNumbers.json`);

    // 2. Body accountId mismatching route accountId is refused with 400 before execution.
    const mismatchRes = makeResponse();
    await f.route.handle(makeRequest('beta', { accountId: 'alpha' }), mismatchRes, 'get_account');
    expect(mismatchRes.status).toHaveBeenCalledWith(400);
    expect(mismatchRes.jsonBody).toMatchObject({ success: false, error: expect.stringContaining('must match the route accountId') });
    expect(f.executedRequests).toHaveLength(1);

    // 3. Invalid route accountId fails closed with 400 before caller resolution.
    const resolverCallsBefore = f.callerResolver.mock.calls.length;
    const badAccountRes = makeResponse();
    await f.route.handle(makeRequest('../escape', {}), badAccountRes, 'get_account');
    expect(badAccountRes.status).toHaveBeenCalledWith(400);
    expect(f.callerResolver.mock.calls.length).toBe(resolverCallsBefore);

    // 4. Unknown Twilio tool returns 404 without calling broker.
    const unknownToolRes = makeResponse();
    await f.route.handle(makeRequest('alpha', {}), unknownToolRes, 'nonexistent_action');
    expect(unknownToolRes.status).toHaveBeenCalledWith(404);
    expect(unknownToolRes.jsonBody).toMatchObject({ success: false, error: 'Unknown Twilio tool.' });
    expect(f.executedRequests).toHaveLength(1);

    // 5. Non-object tool args (array/primitive) return 400.
    const nonObjectRes = makeResponse();
    await f.route.handle(makeRequest('alpha', { params: ['not-an-object'] }), nonObjectRes, 'list_numbers');
    expect(nonObjectRes.status).toHaveBeenCalledWith(400);
    expect(nonObjectRes.jsonBody).toMatchObject({ success: false, error: expect.stringContaining('JSON object') });
  });

  // Story: Twilio raw_request and /v1/proxy/:accountId/twilio reject wrapped { params: ... } envelopes with 400 and map 204/200 responses cleanly
  // Asked: 2026-12-17 · Source: /mnt/sulla-files/Projects/sulla-desktop/ACCEPTANCE-twilio-cli-tools.md (Criteria 3, 4, 8)
  // Catches: unwrapping { params } on raw_request or /v1/proxy, allowing body accountId smuggling on proxy, or crashing on 204 No Content
  it('refuses wrapped { params } envelopes with 400 on both raw_request and /v1/proxy and handles flat proxy calls including 204', async() => {
    const f = makeRouteFixture(async(req) => (
      req.method === 'DELETE'
        ? { status: 204, headers: {}, body: undefined }
        : { status: 200, headers: {}, body: { sid: ALPHA_SID } }
    ));

    // Both tool raw_request and direct proxy refuse { params: ... } with 400 before executing.
    for (const endpoint of [undefined, 'twilio_raw_request'] as const) {
      const wrappedRes = makeResponse();
      await f.route.handle(
        makeRequest('alpha', { params: { path: `/2010-04-01/Accounts/${ ALPHA_SID }.json` } }),
        wrappedRes,
        endpoint,
      );
      expect(wrappedRes.status).toHaveBeenCalledWith(400);
      expect(f.executedRequests).toHaveLength(0);
    }

    // Direct proxy refuses accountId inside body (must come strictly from route param).
    const smuggledProxyRes = makeResponse();
    await f.route.handle(
      makeRequest('alpha', { path: `/2010-04-01/Accounts/${ ALPHA_SID }.json`, accountId: 'beta' }),
      smuggledProxyRes,
    );
    expect(smuggledProxyRes.status).toHaveBeenCalledWith(400);
    expect(f.executedRequests).toHaveLength(0);

    // Direct proxy DELETE without confirm: true is refused with 400 before broker execute.
    const unconfirmedDeleteRes = makeResponse();
    await f.route.handle(
      makeRequest('alpha', {
        method:  'DELETE',
        path:    `/2010-04-01/Accounts/${ ALPHA_SID }/IncomingPhoneNumbers/PN11111111111111111111111111111111.json`,
        confirm: 'true',
      }),
      unconfirmedDeleteRes,
    );
    expect(unconfirmedDeleteRes.status).toHaveBeenCalledWith(400);
    expect(f.executedRequests).toHaveLength(0);

    // Flat GET through /v1/proxy/:accountId/twilio succeeds with route accountId.
    const flatGetRes = makeResponse();
    await f.route.handle(
      makeRequest('alpha', { method: 'GET', path: `/2010-04-01/Accounts/${ ALPHA_SID }.json` }),
      flatGetRes,
    );
    expect(flatGetRes.status).toHaveBeenCalledWith(200);
    expect(flatGetRes.jsonBody).toEqual({ success: true, status: 200, result: { sid: ALPHA_SID } });

    // Confirmed DELETE returning upstream 204 maps HTTP status to 200 while reporting status: 204 and result: null.
    const confirmedDeleteRes = makeResponse();
    await f.route.handle(
      makeRequest('alpha', {
        method:  'DELETE',
        path:    `/2010-04-01/Accounts/${ ALPHA_SID }/IncomingPhoneNumbers/PN11111111111111111111111111111111.json`,
        confirm: true,
      }),
      confirmedDeleteRes,
    );
    expect(confirmedDeleteRes.status).toHaveBeenCalledWith(200);
    expect(confirmedDeleteRes.jsonBody).toEqual({ success: true, status: 204, result: null });

    // Flat PATCH with bodyEncoding: 'json' and safe custom headers forwards cleanly through /v1/proxy/:accountId/twilio.
    const patchJsonRes = makeResponse();
    await f.route.handle(
      makeRequest('alpha', {
        method:       'PATCH',
        host:         'conversations.ie1.twilio.com',
        path:         '/v1/Conversations/CH11111111111111111111111111111111',
        bodyEncoding: 'json',
        body:         { friendly_name: 'Renamed', attributes: { tier: 'gold' } },
        headers:      { 'Idempotency-Key': 'idem-proxy-patch-1' },
      }),
      patchJsonRes,
    );
    expect(patchJsonRes.status).toHaveBeenCalledWith(200);
    expect(f.executedRequests).toHaveLength(3);
    expect(f.executedRequests[2]).toMatchObject({
      method:       'PATCH',
      url:          'https://conversations.ie1.twilio.com/v1/Conversations/CH11111111111111111111111111111111',
      bodyEncoding: 'json',
      body:         { friendly_name: 'Renamed', attributes: { tier: 'gold' } },
      headers:      { 'Idempotency-Key': 'idem-proxy-patch-1' },
    });
  });

  // Story: Unknown Twilio accountId fails with 404 without silently falling back to another Vault account, and TwilioError status + Retry-After map directly to HTTP responses
  // Asked: 2026-12-17 · Source: /mnt/sulla-files/Projects/sulla-desktop/ACCEPTANCE-twilio-cli-tools.md (Criteria 5, 6, 8, Break-it Charter)
  // Catches: silent fallback to active account on unknown accountId or losing TwilioError HTTP status and Retry-After header
  it('returns 404 on unknown accountId without silent fallback and maps TwilioError status and Retry-After headers', async() => {
    const f = makeRouteFixture();

    // Unknown accountId returns 404 and never executes upstream against alpha or beta.
    const unknownAccRes = makeResponse();
    await f.route.handle(makeRequest('unknown-workspace', {}), unknownAccRes, 'get_account');
    expect(unknownAccRes.status).toHaveBeenCalledWith(404);
    expect(unknownAccRes.jsonBody).toMatchObject({ success: false, error: expect.stringContaining('unknown-workspace') });
    expect(f.executedRequests).toHaveLength(0);

    // TwilioError(429, ..., '45') from caller or client sets Retry-After header and returns HTTP 429.
    const rateLimitedRoute = new TwilioApiRoute(
      () => ({
        named: async() => { throw new TwilioError(429, 'Twilio rate-limited this request.', '45') },
      } as unknown as TwilioClient),
      f.callerResolver,
    );
    const limitedRes = makeResponse();
    await rateLimitedRoute.handle(makeRequest('alpha', {}), limitedRes, 'list_numbers');
    expect(limitedRes.status).toHaveBeenCalledWith(429);
    expect(limitedRes.headersMap['retry-after']).toBe('45');
    expect(limitedRes.jsonBody).toEqual({ success: false, error: 'Twilio rate-limited this request.' });

    // Caller authorization TwilioError(403) maps to HTTP 403 without calling client.
    const deniedClient = vi.fn();
    const deniedRoute = new TwilioApiRoute(
      deniedClient as unknown as () => TwilioClient,
      async() => { throw new TwilioError(403, 'Twilio requires a verified agent tool session.') },
    );
    const deniedRes = makeResponse();
    await deniedRoute.handle(makeRequest('alpha', {}), deniedRes, 'list_numbers');
    expect(deniedRes.status).toHaveBeenCalledWith(403);
    expect(deniedRes.jsonBody).toEqual({ success: false, error: 'Twilio requires a verified agent tool session.' });
    expect(deniedClient).not.toHaveBeenCalled();
  });

  // Story: Client disconnect on TwilioApiRoute propagates AbortSignal immediately and suppresses response writes after abort
  // Asked: 2026-12-17 · Source: /mnt/sulla-files/Projects/sulla-desktop/ACCEPTANCE-twilio-cli-tools.md (Criterion 8)
  // Catches: continuing Twilio execution after the HTTP caller disconnects or leaking response close listeners
  it('propagates client disconnect abort signal to caller resolution and skips client dispatch when aborted', async() => {
    const clientFactory = vi.fn();
    let capturedSignal: AbortSignal | undefined;
    const response = makeResponse();
    const route = new TwilioApiRoute(
      clientFactory as unknown as () => TwilioClient,
      async(_request, _name, signal) => {
        capturedSignal = signal;
        response.emit('close');
        return { execution: TRUSTED_CONTEXT, signal };
      },
    );

    await route.handle(makeRequest('alpha', {}), response, 'list_numbers');

    expect(capturedSignal?.aborted).toBe(true);
    expect(clientFactory).not.toHaveBeenCalled();
    expect(response.status).not.toHaveBeenCalled();
    expect(response.json).not.toHaveBeenCalled();
    expect(response.listenerCount('close')).toBe(0);
  });

  // Story: ChatCompletionsServer routes slug 'twilio' strictly to TwilioApiRoute so the generic proxy never handles Twilio traffic
  // Asked: 2026-12-17 · Source: /mnt/sulla-files/Projects/sulla-desktop/ACCEPTANCE-twilio-cli-tools.md (Criteria 3, 8)
  // Catches: falling through to generic integration proxy or ConfigApiClient on /v1/proxy/:accountId/twilio or /v1/tools/:accountId/twilio/:endpoint/call
  it('routes slug "twilio" strictly to TwilioApiRoute in ChatCompletionsServer so generic proxy never executes', async() => {
    const server = new ChatCompletionsServer();
    const handleSpy = vi.spyOn(TwilioApiRoute.prototype, 'handle').mockImplementation(async(_req, res, endpoint) => {
      res.status(200).json({ success: true, routedBy: 'TwilioApiRoute', endpoint: endpoint ?? 'proxy' });
    });

    const proxyHandler = server['app'].router.stack.find((layer: { route?: { path?: string } }) =>
      layer.route?.path === '/v1/proxy/:accountId/:slug')?.route?.stack[0]?.handle;
    const toolsHandler = server['app'].router.stack.find((layer: { route?: { path?: string } }) =>
      layer.route?.path === '/v1/tools/:accountId/:slug/:endpoint/call')?.route?.stack[0]?.handle;
    if (!proxyHandler || !toolsHandler) throw new Error('ChatCompletionsServer routes are not registered');

    try {
      const proxyRes = makeResponse();
      await proxyHandler({
        params:  { accountId: 'alpha', slug: 'twilio' },
        body:    { method: 'GET', path: `/2010-04-01/Accounts/${ ALPHA_SID }.json` },
        headers: { authorization: 'Bearer synthetic-session' },
      } as unknown as Request, proxyRes, () => {});
      expect(proxyRes.jsonBody).toEqual({ success: true, routedBy: 'TwilioApiRoute', endpoint: 'proxy' });

      const toolsRes = makeResponse();
      await toolsHandler({
        params:  { accountId: 'alpha', slug: 'twilio', endpoint: 'list_numbers' },
        body:    {},
        headers: { authorization: 'Bearer synthetic-session' },
      } as unknown as Request, toolsRes, () => {});
      expect(toolsRes.jsonBody).toEqual({ success: true, routedBy: 'TwilioApiRoute', endpoint: 'list_numbers' });

      expect(handleSpy).toHaveBeenCalledTimes(2);
    } finally {
      handleSpy.mockRestore();
    }
  });
});
