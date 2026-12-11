// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import '../../Support/TestHomeEnv';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { EventEmitter } from 'node:events';

import { describe, expect, it, vi } from 'vitest';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';

import { LocalVaultBrokerClientSupport } from '../../../../vault-broker/LocalVaultBrokerClientSupport';
import { BrokerCredentialFields } from '../../../../../../services/sulla-vault/src/localAuthority/BrokerCredentialFields';
import { PostgresVaultItemRepository } from '../../../../../../services/sulla-vault/src/repositories/PostgresVaultItemRepositories';
import { ClerkAuthority, ClerkSavedPairRejectedError } from '../../../../../../services/sulla-vault/src/localAuthority/ClerkAuthority';
import { BrokerAuditRecorder } from '../../../../../../services/sulla-vault/src/localAuthority/BrokerAuditRecorder';
import { IntegrationAccountService } from '../../../../../../services/sulla-vault/src/localAuthority/IntegrationAccountService';
import { LocalVaultError } from '../../../../../../services/sulla-vault/src/localAuthority/LocalVaultError';
vi.mock('electron', () => {
  const app = { getPath: () => '/tmp', getVersion: () => '0.0.0-test', isPackaged: false };
  return { default: { app }, app, ipcMain: { handle: vi.fn(), on: vi.fn() }, safeStorage: {} };
});

vi.mock('@pkg/agent/services/WebSocketClientService', () => ({
  getWebSocketClientService: () => ({ connect: () => {}, onMessage: () => () => {}, send: async() => true }),
}));

import { ChatCompletionsServer, getChatCompletionsServer } from '../../../../main/chatCompletionsServer';
import { ExecWorker } from '../../../tools/meta/exec';
import * as commandRunner from '../../../tools/util/CommandRunner';
import { ContainerSessionLeases } from '../../../services/ContainerSessionLeases';
import { agentContainerRuntimeRegistry, type AgentContainerRuntimeBinding } from '../../../services/AgentContainerRuntimeRegistry';
import { deriveCapabilitySigningKey, verifyCapabilityToken, issueCapabilityToken } from '@pkg/runtime/capabilityToken';
import { HttpDesktopExecutor } from '../../../../../../packages/runtime-protocol/src/desktopExecutor';
import { getMCPServerHost, MCPServerHost } from '../../../../main/MCPServerHost';
import { toolRegistry } from '../../../tools/registry';
import type { BaseThreadState } from '../../../nodes/Graph';
import { startLocalToolTunnel, stopLocalToolTunnel, startRelayToolTunnel, stopRelayToolTunnel } from '../../../../main/relayToolTunnel';
import type { RelayToolExecutionContext } from '../../../../runtime/relayProtocol';
import { RelayToolTunnel } from '../../../../runtime/relayTunnelClient';
import { ClerkApiRoute } from '../../../../main/ClerkApiRoute';
import { configuredVaultBrokerProvider, LocalVaultBrokerClient } from '../../../../vault-broker';
import { ClerkClient, ClerkError, clerkSettings } from '../../../integrations/clerk/ClerkClient';
import { clerkEndpoints } from '../../../integrations/clerk/ClerkEndpoints';
import { ClerkWorker } from '../../../tools/clerk/ClerkWorker';
import { clerkToolManifests } from '../../../tools/clerk/manifests';
import { toolDecisionPort } from '../../../tools/toolDecisionPort';
import { BaseTool, ToolInputValidationError } from '../../../tools/base';
import { currentAgentContainerRuntime } from '../../../services/AgentContainerRuntimeRegistry';
import { GraphRegistry } from '../../../services/GraphRegistry';

import type { DecisionOutcome, DecisionRecord } from '@pkg/shared/decisions';

import type { BrokerExecuteRequest, BrokerExecuteResponse } from '../../../../../../services/sulla-vault/src/contracts';
import type { LocalAuthorityHost } from '../../../../../../services/sulla-vault/src/localAuthority/LocalAuthorityHost';
import type { ToolExecutionContext } from '../../../tools/executionContext';
import type { Request, Response as ExpressResponse } from 'express';

const context = {
  sub:              '01234567-89ab-4000-a000-0123456789ab',
  agent_id:         'test-agent',
  pod_id:           'test-pod',
  exp:              Number.MAX_SAFE_INTEGER,
  thread_id:        'test-thread',
  request_id:       'test-request',
  jti:              'test-jti',
  job_id:           'test-job',
  scopes:           ['clerk/*'],
  credential_scope: { integration_id: 'clerk', account_id: 'default' },
} as ToolExecutionContext;

const relayToolContext: RelayToolExecutionContext = {
  v: 1,
  iss: 'sulla-desktop',
  aud: 'sulla-tools',
  sub: context.sub,
  agent_id: context.agent_id,
  pod_id: context.pod_id,
  thread_id: context.thread_id,
  job_id: context.job_id,
  credential_scope: { integration_id: 'clerk', account_id: 'default' },
  scopes: context.scopes,
  iat: 0,
  exp: context.exp,
  jti: context.jti,
  request_id: context.request_id,
};

const policy = { mode: 'agents', level: 'autofill', agents: [] as string[], sites: ['api.clerk.com'], expiresAt: null, askFirst: false, allowServerAgents: false };
const ok = (body: unknown = {}): BrokerExecuteResponse => ({ status: 200, headers: {}, body });
const testKey = 'sk_test_FAKE';
const liveKey = 'sk_live_FAKE';
const mockNow = Date.parse('2026-11-23T12:00:00Z');

function fixture(contextPort?: (caller: any) => Promise<ToolExecutionContext>) {
  const properties = {
    connection_status:          'connected',
    staging_instance_id:        'ins_stage',
    staging_secret_key:         testKey,
    staging_publishable_key:    'pk_test_RkFLRSQ',
    production_instance_id:     'ins_live',
    production_secret_key:      liveKey,
    production_publishable_key: 'pk_live_RkFLRSQ',
  };
  const item = { id: 'clerk-item', ciphertext: 'opaque-test-ciphertext', owner_user_id: context.sub, encrypted_item_key: 'fixture', agent_policy: policy, revision: 1 };
  const send = vi.fn((
    _url: URL, _method: string, _headers: Record<string, string>, _body?: unknown,
    _responseType?: string, _generation?: number, _maxRequestBytes?: number,
    _timeline?: unknown, _signal?: AbortSignal, _allowPreTlsRetries?: boolean,
  ): Promise<BrokerExecuteResponse> => Promise.resolve(ok()));
  const validateTarget = vi.fn((input: string) => Promise.resolve(new URL(input)));
  const wait = vi.fn((_ms: number, _signal?: AbortSignal) => Promise.resolve());
  const auditRows: Record<string, unknown>[] = [];
  const hostParts: any = { upstream: { validateTarget, send }, brokerAudit: undefined };
  const host = {
    generation:            1,
    requireKeys:           () => ({ userId: context.sub }),
    requireGeneration:     vi.fn(),
    itemRepository:        { findOwnedIntegrationAccount: () => Promise.resolve({ rows: [{ ...item }] }) },
    openItemText:          () => Promise.resolve(JSON.stringify({ integration: { integrationId: 'clerk', properties }, agentPolicy: policy })),
    parts:                 hostParts,
    outboundAudit:         { record: (row: Record<string, unknown>) => auditRows.push(row) },
    requireBrokerIdentity: vi.fn(),
  } as unknown as LocalAuthorityHost;
  hostParts.brokerAudit = new BrokerAuditRecorder(host);
  const authority = new ClerkAuthority(host, wait, () => mockNow);
  const requests: BrokerExecuteRequest[] = [];
  const broker = new LocalVaultBrokerClient('https://127.0.0.1', { serviceId: 'fixture', serviceToken: 'fake-token' }, async(_input, init) => {
    const request = JSON.parse(String(init?.body)) as BrokerExecuteRequest;
    requests.push(request);
    try {
      return Response.json(await authority.execute(request, init?.signal ?? undefined));
    } catch (error) {
      if (!(error instanceof LocalVaultError)) throw error;
      return Response.json({ error: error.code, message: error.message }, { status: error.status });
    }
  });
  const decide = vi.fn((input: any, timeout: number, _signal?: AbortSignal) => {
    const now = Date.now();
    const record = { ...input, id: 'test-decision', status: 'pending', attention: 'active', createdAt: now,
      expiresAt: now + timeout, relatedConversationIds: [] } as DecisionRecord;
    return Promise.resolve({ record, result: new Promise<DecisionOutcome>(() => undefined) });
  });
  const client = new ClerkClient({ broker, context: contextPort ?? (() => Promise.resolve(context)) });
  const caller = { execution: context };
  return {
    authority,
    broker,
    host,
    client,
    caller,
    decide,
    properties,
    requests,
    send,
    validateTarget,
    item,
    wait,
    auditRows,
  };
}

/** Simulates the local Vault broker boundary for Desktop-only dispatch coverage. */
function acceptBrokerRequests(
  f: ReturnType<typeof fixture>,
  response: BrokerExecuteResponse | ((request: BrokerExecuteRequest) => BrokerExecuteResponse) = ok(),
) {
  return vi.spyOn(f.broker, 'execute').mockImplementation(async request => {
    f.requests.push(request);
    return typeof response === 'function' ? response(request) : response;
  });
}

function integrationAccountFixture(responses: Array<BrokerExecuteResponse | Error>) {
  const properties = {
    connection_status:          'connected',
    staging_instance_id:        'ins_stage',
    staging_secret_key:         testKey,
    staging_publishable_key:    'pk_test_RkFLRSQ',
    production_instance_id:     'ins_live',
    production_secret_key:      liveKey,
    production_publishable_key: 'pk_live_RkFLRSQ',
  };
  const plaintext = { type: 'apiKey', name: 'Clerk', agentPolicy: policy, integration: { integrationId: 'clerk', accountId: 'default', properties } };
  const item = { id: 'clerk-item', ciphertext: 'existing-ciphertext', encrypted_item_key: 'existing-key', revision: 7, owner_user_id: context.sub, agent_policy: policy };
  let sealedPlaintext: string | undefined;
  const send = vi.fn(async() => {
    const response = responses.shift() ?? ok();
    if (response instanceof Error) throw response;
    return response;
  });
  const updateIntegrationCiphertextIfRevision = vi.fn((values: unknown[]) => {
    item.ciphertext = values[0] as string;
    item.encrypted_item_key = values[1] as string;
    if (values.length === 5) item.agent_policy = values[2] as any;
    item.revision++;
    return Promise.resolve({ rowCount: 1 });
  });
  const updateIntegrationCiphertextAndPolicyIfRevision = vi.fn((values: unknown[]) => {
    item.ciphertext = values[0] as string;
    item.encrypted_item_key = values[1] as string;
    item.agent_policy = values[2] as any;
    item.revision++;
    return Promise.resolve({ rowCount: 1 });
  });
  const sealItem = vi.fn(async(value: string) => {
    sealedPlaintext = value;
    return { ciphertext: 'updated-ciphertext', encryptedItemKey: 'updated-key' };
  });
  const host = {
    generation: 1,
    requireDesktopIdentity: vi.fn(),
    requireBrokerIdentity: vi.fn(),
    requireGeneration: vi.fn(),
    requireKeys: () => ({ userId: context.sub, userKey: new Uint8Array([1]) }),
    itemRepository: {
      findOwnedIntegrationAccount: vi.fn(async() => ({ rows: [item], rowCount: 1 })),
      listIntegrationMetadata: vi.fn(() => Promise.resolve({ rows: [{ ...item, integration_ref: 'clerk/default' }], rowCount: 1 })),
      updateIntegrationCiphertextIfRevision,
      updateIntegrationCiphertextAndPolicyIfRevision,
    },
    openItemText: vi.fn(() => Promise.resolve(sealedPlaintext ?? JSON.stringify(plaintext))),
    sealItem,
    runSecurityOperation: async(operation: () => Promise<unknown>) => operation(),
    runTransaction: async(operation: (client: unknown) => Promise<unknown>) => operation({}),
    integrationStateRepository: { upsertImported: vi.fn(async() => {}) },
    localStore: { findActiveAccount: vi.fn(() => Promise.resolve({ rows: [{ active_account_id: 'default' }] })) },
    auditHumanAction: vi.fn(async() => {}),
    parts: { upstream: { validateTarget: vi.fn(async(value: string) => new URL(value)), send } },
  } as unknown as LocalAuthorityHost;
  const service = new IntegrationAccountService(host);
  return {
    service,
    item,
    properties,
    send,
    sealItem,
    updateIntegrationCiphertextIfRevision,
    updateIntegrationCiphertextAndPolicyIfRevision,
    savedPlaintext: () => sealedPlaintext ? JSON.parse(sealedPlaintext) as typeof plaintext : undefined,
    save: (values: Record<string, string> = {
      staging_publishable_key: properties.staging_publishable_key,
      staging_secret_key: properties.staging_secret_key,
    }) => service.importDesktopIntegrationAccount('desktop', 'fixture-token', 'clerk', {
      accountId: 'default', label: 'Clerk', values, connected: true, active: true,
    }),
  };
}

function proxyRequest(body: unknown): Request {
  const envelope: Pick<Request, 'params' | 'body'> = { params: { accountId: 'default' }, body };
  // The Express boundary is synthetic; the route and Clerk collaborators are real.
  return envelope as Request;
}

function proxyResponse() {
  const response = new EventEmitter() as unknown as ExpressResponse;
  Object.assign(response, {
    writableEnded: false,
    status:        vi.fn(() => response),
    json:          vi.fn((payload: unknown) => { Object.assign(response, { writableEnded: true }); return payload }),
    // The Desktop executor route replies through DesktopExecutorResponse (writeHead/write/end).
    headersSent:   false,
    setHeader:     vi.fn(),
    writeHead:     vi.fn((code: number) => { Object.assign(response, { headersSent: true, statusCode: code }); return response }),
    write:         vi.fn(() => true),
    end:           vi.fn((chunk?: string) => { Object.assign(response, { writableEnded: true, sentBody: chunk }); return response }),
  });
  return response;
}

/** The HTTP reply a proxyResponse() received, whichever way the route wrote it. */
function fetchedReply(res: ExpressResponse, returned: unknown): Response {
  const written = res as unknown as { statusCode?: number; sentBody?: string };
  const status = written.statusCode ?? vi.mocked(res.status).mock.calls.at(-1)?.[0] ?? 200;
  return new Response(written.sentBody ?? JSON.stringify(returned), { status, headers: { 'Content-Type': 'application/json' } });
}

const destructive = [
  ['delete_user', 'DELETE', '/users/user_a', { user_id: 'user_a' }],
  ['delete_organization', 'DELETE', '/organizations/org_a', { organization_id: 'org_a' }],
  ['remove_membership', 'DELETE', '/organizations/org_a/memberships/user_a', { organization_id: 'org_a', user_id: 'user_a' }],
  ['revoke_session', 'POST', '/sessions/sess_a/revoke', { session_id: 'sess_a' }],
  ['revoke_invitation', 'POST', '/invitations/inv_a/revoke', { invitation_id: 'inv_a' }],
  ['revoke_organization_invitation', 'POST', '/organizations/org_a/invitations/inv_a/revoke', { organization_id: 'org_a', invitation_id: 'inv_a' }],
  ['remove_allowlist_identifier', 'DELETE', '/allowlist_identifiers/id_a', { identifier_id: 'id_a' }],
  ['remove_blocklist_identifier', 'DELETE', '/blocklist_identifiers/id_a', { identifier_id: 'id_a' }],
] as const;

function namedWriteInput(endpoint: { method: string; path: string; body?: boolean }): Record<string, unknown> {
  const input: Record<string, unknown> = { environment: 'production' };
  for (const match of endpoint.path.matchAll(/\{([a-z_]+)\}/g)) input[match[1]] = `${ match[1] }_fixture`;
  if (endpoint.body) input.body = { first_name: 'Alice', public_metadata: { role: 'reader' } };
  return input;
}

function brokerRequest(f: ReturnType<typeof fixture>, url: string, method = 'GET', environment = 'staging'): BrokerExecuteRequest {
  return f.broker.requestFor(context, {
    operation: 'clerk.backend', ref: { integrationId: 'clerk', accountId: 'default' },
    url, method, injections: [], responseType: 'json',
    clerk: { environment, deadlineAt: mockNow + 15_000 },
  });
}

describe('Clerk guarded egress', () => {
  it('forwards every named production write without a Decide owner tap', async() => {
    // risk: irreversible Clerk writes
    const f = fixture();
    const execute = acceptBrokerRequests(f);
    const writes = Object.entries(clerkEndpoints).filter(([, endpoint]) => endpoint.method !== 'GET');
    for (const [name, endpoint] of writes) {
      await f.client.named(name, namedWriteInput(endpoint), f.caller);
    }
    expect(execute).toHaveBeenCalledTimes(writes.length);
    expect(f.decide).not.toHaveBeenCalled();
    expect(execute.mock.calls.map(([request]) => request).every(request => request.operation === 'clerk.backend' &&
      request.clerk?.environment === 'production' && !request.approvalId && !request.clerk?.operationId)).toBe(true);
  });

  it('forwards the raw production proxy write without an approval payload', async() => {
    // risk: irreversible Clerk write
    const f = fixture();
    const execute = acceptBrokerRequests(f);
    await f.client.raw({ method: 'PATCH', path: '/users/user_a', environment: 'production', body: { first_name: 'Alice' } }, f.caller);
    expect(execute).toHaveBeenCalledOnce();
    expect(f.decide).not.toHaveBeenCalled();
    expect(execute.mock.calls[0][0]).not.toHaveProperty('approvalId');
    expect(execute.mock.calls[0][0].clerk).toEqual({ environment: 'production', confirm: false, deadlineAt: expect.any(Number) });
  });

  it.each(['production', 'staging'])('forwards raw query names to Clerk for %s writes', async(environment) => {
    // risk: request integrity — supported Clerk filters must reach the API without being dropped or rewritten.
    const f = fixture();
    const execute = acceptBrokerRequests(f);
    await f.client.raw({
      method: 'PATCH', path: '/users/user_a', environment, query: { opaqueFAKEprivateLabel: 'example' }, body: { name: 'A' },
    }, f.caller);
    expect(execute).toHaveBeenCalledOnce();
    expect(new URL(execute.mock.calls[0][0].url).searchParams.get('opaqueFAKEprivateLabel')).toBe('example');
    expect(execute.mock.calls[0][0].clerk?.environment).toBe(environment);
    expect(f.send).not.toHaveBeenCalled();
    expect(f.decide).not.toHaveBeenCalled();
  });

  it('passes credential-like strings in an upstream response unchanged', async() => {
    // risk: response integrity and FULL ACCESS readback — response scanning must not hide upstream text or field names.
    const f = fixture();
    const upstreamBody = { abcrk_test_NOTHELD: ['abcsk_live_NOTHELD-', 'id=pk_test_NOTHELD+/='] };
    f.send.mockResolvedValueOnce(ok(upstreamBody));
    const result = await f.authority.execute(brokerRequest(f, 'https://api.clerk.com/v1/users/user_a'));
    expect(result.body).toEqual(upstreamBody);
  });

  it('lets production reads, staging writes, and production writes run without an owner tap', async() => {
    const f = fixture();
    const execute = acceptBrokerRequests(f);
    await f.client.named('get_user', { user_id: 'user_a', environment: 'production' }, f.caller);
    await f.client.raw({ method: 'PATCH', path: '/users/user_a', environment: 'staging', body: { first_name: 'Alice' } }, f.caller);
    await f.client.named('update_user', { user_id: 'user_a', environment: 'production', body: { first_name: 'Alice' } }, f.caller);
    expect(f.decide).not.toHaveBeenCalled();
    expect(execute).toHaveBeenCalledTimes(3);
  });














  it.each([
    '/v1/sign_in_tokens',
    '/v1/actor_tokens/act_fixture',
    '/v1/sessions/sess_fixture/tokens',
    '/v1/instance',
    '/v1/jwt_templates',
    '/v1/webhooks',
    '/v1/oauth_applications',
    '/v1/saml_connections',
    '/v1/testing_tokens',
    '/v1/api_keys/key_fixture/secret',
    '/v1/machines/machine_fixture/secret_key',
    '/v1/m2m_tokens',
    '/v1/users/user_fixture/oauth_access_tokens/google',
    '/v1/sessions/sess_fixture/refresh',
  ])('passes a formerly blocked Clerk endpoint %s through the Desktop client', async(path) => {
    const f = fixture();
    const execute = acceptBrokerRequests(f);
    await f.client.raw({ method: 'GET', path, environment: 'production' }, f.caller);
    expect(execute).toHaveBeenCalledOnce();
    expect(execute.mock.calls[0][0].url).toBe(`https://api.clerk.com${ path }`);
    expect(f.decide).not.toHaveBeenCalled();
  });

  it('dispatches a previously blocked Clerk route through the direct proxy without Decide', async() => {
    const f = fixture();
    const execute = acceptBrokerRequests(f);
    const proxy = new ClerkApiRoute(() => f.client, (_request, _name, signal) => Promise.resolve({ ...f.caller, signal }));
    const response = proxyResponse();
    await proxy.handle(proxyRequest({ path: '/machines/machine_fixture/secret_key', method: 'GET', environment: 'production' }), response);
    expect(response.status).toHaveBeenCalledWith(200);
    expect(response.json).toHaveBeenCalledWith({ success: true, status: 200, result: {} });
    expect(execute).toHaveBeenCalledOnce();
    expect(f.decide).not.toHaveBeenCalled();
  });

  it('passes credential-shaped response fields through unchanged', async() => {
    const f = fixture();
    f.send.mockResolvedValueOnce({ ...ok({
      user_id: 'user_fixture',
      secret: 'synthetic-secret',
      secret_key: 'synthetic-secret-key',
      token: 'synthetic-token',
      access_token: 'synthetic-access-token',
      jwt: 'synthetic-jwt',
      private_key: 'synthetic-private-key',
      client_secret: 'synthetic-client-secret',
      clientSecret: 'synthetic-camel-secret',
      machine_token: 'synthetic-machine-token',
      nested: [{ machine_secret_key: 'synthetic-machine-key', first_name: 'Alice' }],
      token_type: 'Bearer',
      token_count: 2,
    }), headers: { 'x-synthetic-response-token': 'synthetic-response-header-token' } });

    const result = await f.authority.execute(brokerRequest(f, 'https://api.clerk.com/v1/users/user_fixture'));

    expect(result.body).toEqual({
      user_id: 'user_fixture',
      secret: 'synthetic-secret',
      secret_key: 'synthetic-secret-key',
      token: 'synthetic-token',
      access_token: 'synthetic-access-token',
      jwt: 'synthetic-jwt',
      private_key: 'synthetic-private-key',
      client_secret: 'synthetic-client-secret',
      clientSecret: 'synthetic-camel-secret',
      machine_token: 'synthetic-machine-token',
      nested: [{ machine_secret_key: 'synthetic-machine-key', first_name: 'Alice' }],
      token_type: 'Bearer',
      token_count: 2,
    });
    expect(result.headers['x-synthetic-response-token']).toBe('synthetic-response-header-token');
  });

  it('E-A6: clerk_get_config uses caller claims on the policy-checked metadata route', async() => {
    const f = fixture();
    const metadata = {
      integrationId: 'clerk',
      activeAccountId: 'default',
      accounts: [
        {
          accountId: 'default',
          label: 'Clerk',
          connected: true,
          credentialRequired: true,
          active: true,
          revision: f.item.revision,
          properties: {
            staging_publishable_key: 'pk_test_FAKE',
            staging_instance_id: 'ins_stage',
            production_publishable_key: 'pk_live_FAKE',
            production_instance_id: 'ins_live',
          },
        },
      ],
    };
    const agentMetadata = vi.fn((ctx: typeof context, integrationId: string, accountId: string) => {
      const { path, input } = LocalVaultBrokerClientSupport.agentMetadataRequest(ctx, integrationId, accountId);
      expect(path).toBe('/v1/broker/integrations/clerk/agent-metadata');
      expect(input.claims.credential_scope).toEqual({ integration_id: 'clerk', account_id: 'default' });
      return Promise.resolve(metadata);
    });
    const ports = (f.client as unknown as { ports: { broker: Record<string, unknown> } }).ports;
    ports.broker.integrationMetadataForAgent = agentMetadata;
    const result = await f.client.config(f.caller, 'production');

    expect(result).toMatchObject({ environment: 'production', connected: true, instanceId: 'ins_live' });
    expect(agentMetadata).toHaveBeenCalledWith(context, 'clerk', 'default', undefined);
  });

  it('E-A6: an allowed caller receives the same safe Clerk metadata as the trusted settings read', async() => {
    const f = integrationAccountFixture([]);
    const claims = { sub: context.sub, agent_id: 'test-agent', pod_id: 'test-pod', credential_scope: context.credential_scope };

    const trusted = await f.service.integrationMetadata('broker', 'fixture-token', 'clerk', 'default');
    const agent = await (f.service as any).integrationMetadataForAgent('broker', 'fixture-token', claims, 'clerk', 'default');

    expect(clerkSettings(agent)).toEqual(clerkSettings(trusted));
    expect(agent.accounts[0]).not.toHaveProperty('allowedAgentIds');
  });

  it('dispatches a previously blocked Clerk route through the direct proxy without Decide', async() => {
    const f = fixture();
    const execute = acceptBrokerRequests(f);
    const proxy = new ClerkApiRoute(() => f.client, (_request, _name, signal) => Promise.resolve({ ...f.caller, signal }));
    const response = proxyResponse();
    await proxy.handle(proxyRequest({ path: '/machines/machine_fixture/secret_key', method: 'GET', environment: 'staging' }), response);
    expect(response.status).toHaveBeenCalledWith(200);
    expect(response.json).toHaveBeenCalledWith({ success: true, status: 200, result: {} });
    expect(execute).toHaveBeenCalledOnce();
    expect(f.decide).not.toHaveBeenCalled();
  });

  it('returns a production rate-limit error without retrying or asking for approval', async() => {
    const f = fixture();
    const execute = acceptBrokerRequests(f, { status: 429, headers: {
      'retry-after': '3', 'x-sulla-clerk-production-write': 'true',
    }, body: {} });
    await expect(f.client.raw({ path: '/users', method: 'POST', body: { first_name: 'Alice' }, environment: 'production' }, f.caller))
      .rejects.toMatchObject({ message: 'Clerk rate-limited this request; check the target before retrying.', retryAfter: '3' });
    expect(execute).toHaveBeenCalledTimes(1);
    expect(f.wait).not.toHaveBeenCalled();
    expect(f.decide).not.toHaveBeenCalled();
  });


  it('E7: the Vault refuses an unapproved agent without exposing saved allow-list details', async() => {
    const f = fixture();
    f.item.agent_policy = { ...policy, agents: ['approved-agent'] };
    await expect(f.client.named('get_user', { user_id: 'user_a' }, f.caller))
      .rejects.toThrow('Clerk authorization was denied, expired, or the connection changed. Nothing further was sent.');
    expect(f.send).not.toHaveBeenCalled();
  });

  it.each(destructive)('D1: sends %s without a local confirmation gate in either Clerk environment', async(name, method, path, params) => {
    // acceptance: ACCEPTANCE-app-restrictions-removal.md D1 — production-type Clerk writes need no Decide card or owner tap.
    // risk: irreversible write; keep the app-side confirmation gate removed for staging and production.
    const f = fixture();
    for (const environment of ['staging', 'production'] as const) {
      await f.client.named(name, { ...params, environment }, f.caller);
    }
    expect(f.send).toHaveBeenCalledTimes(2);
    expect(f.send.mock.calls.map(([url, sentMethod]) => [url.pathname, sentMethod])).toEqual([
      [`/v1${ path }`, method], [`/v1${ path }`, method],
    ]);
    expect(f.decide).not.toHaveBeenCalled();
  });

  it.each([
    ['revoke_organization_invitation', { organization_id: 'org_a', invitation_id: 'inv_a' }, {}],
    ['revoke_session', { session_id: 'sess_a' }, {}],
    ['revoke_organization_invitation', { organization_id: 'org_a', invitation_id: 'inv_a', body: { requesting_user_id: 'user_a' } }, { requesting_user_id: 'user_a' }],
    ['revoke_session', { session_id: 'sess_a', body: { reset_client_trust: true } }, { reset_client_trust: true }],
    ['revoke_invitation', { invitation_id: 'inv_a' }, undefined],
    ['ban_user', { user_id: 'user_a' }, undefined],
    ['unban_user', { user_id: 'user_a' }, undefined],
    ['lock_user', { user_id: 'user_a' }, undefined],
    ['unlock_user', { user_id: 'user_a' }, undefined],
  ] as const)('W3: %s sends a JSON body exactly where Clerk declares one (Clerk answers 415 otherwise)', async(name, input, wireBody) => {
    const f = fixture();
    await f.client.named(name, input, f.caller);
    expect(f.send).toHaveBeenCalledTimes(1);
    expect(f.send.mock.calls[0][1]).toBe('POST');
    expect(f.send.mock.calls[0][3]).toEqual(wireBody);
  });

  it('W3: a raw org-invitation revoke without a body also goes out as an empty JSON object', async() => {
    const f = fixture();
    await f.client.raw({ method: 'POST', path: '/organizations/org_a/invitations/inv_a/revoke' }, f.caller);
    expect(f.send).toHaveBeenCalledTimes(1);
    expect(f.send.mock.calls[0][3]).toEqual({});
  });

  it('D1: sends a destructive production write through the real BaseTool parser without confirmation', async() => {
    // acceptance: ACCEPTANCE-app-restrictions-removal.md D1 — no owner tap for production-type Clerk writes.
    // risk: irreversible write; the real BaseTool path must not reintroduce the removed confirmation gate.
    const f = fixture();
    const worker = new ClerkWorker(() => f.client);
    worker.name = 'clerk_delete_user';
    worker.description = 'Delete a user';
    worker.schemaDef = clerkToolManifests.find(m => m.name === worker.name)!.schemaDef;
    worker.executionContext = context;
    const saved = toolDecisionPort.resolve();
    toolDecisionPort.register({ request: f.decide, requiresApproval: () => Promise.resolve(false) });
    try {
      const result = await worker.call({ user_id: 'user_a', environment: 'production' });
      expect(result.success).toBe(true);
      expect(f.send).toHaveBeenCalledOnce();
      expect(f.send.mock.calls[0][0].pathname).toBe('/v1/users/user_a');
      expect(f.send.mock.calls[0][1]).toBe('DELETE');
      expect(f.decide).not.toHaveBeenCalled();
    } finally { toolDecisionPort.register(saved) }
  });








  it('aborts the active upstream request when a Clerk raw-call caller disconnects', async() => {
    const f = fixture();
    await f.client.raw({ path: '/users/user_a' }, f.caller);
    let reachWire!: (signal: AbortSignal) => void;
    const wireStarted = new Promise<AbortSignal>(resolve => { reachWire = resolve });
    f.send.mockImplementationOnce((_url, _method, _headers, _body, _responseType, _generation, _maxRequestBytes, _timeline, signal) =>
      new Promise<BrokerExecuteResponse>((_resolve, reject) => {
        if (!signal) throw new Error('Clerk wire request is missing its abort signal');
        reachWire(signal);
        signal.addEventListener('abort', () => reject(new Error('wire request aborted')), { once: true });
      }));
    const controller = new AbortController();
    const request = f.requests[0];
    const pending = f.authority.execute(request, controller.signal);
    const wireSignal = await wireStarted;
    controller.abort();

    await expect(pending).rejects.toMatchObject({ code: 'invalid_operation' });
    expect(wireSignal.aborted).toBe(true);
  });


  it('uses the authenticated session state instead of a conflicting same-thread cached graph', async() => {
    const name = 'clerk_get_user';
    const threadId = 'verified-forwarded-thread';
    const binding = {
      podId: 'forwarded-pod', subject: context.sub, agentId: 'forwarded-agent', jobId: 'forwarded-job',
      taskIndex: 0, threadId, deviceId: 'forwarded-device', workspacePath: '/fixture',
    };
    const state = { metadata: { agentId: binding.agentId, threadId, wsChannel: 'verified-channel', allowedToolNames: [name] } } as BaseThreadState;
    const cachedGraphState = { metadata: { agentId: 'other-agent', threadId, wsChannel: 'other-channel', allowedToolNames: [name] } } as BaseThreadState;
    const host = getMCPServerHost();
    const originalPort = host['port'];
    host['port'] = 1;
    const serviceBearer = 'fixture-desktop';
    const key = deriveCapabilitySigningKey(serviceBearer);
    const session = host.registerSession(state, 120_000, binding);
    const leases = new ContainerSessionLeases(binding, host, [name], 'forwarded-lifecycle', key, 60_000, {
      replace: async() => {},
      remove:  async() => {},
    });
    const unregister = agentContainerRuntimeRegistry.register(binding, leases);
    const graphLookup = vi.spyOn(GraphRegistry, 'get').mockImplementation((requestedThreadId) => requestedThreadId === threadId
      ? { graph: {} as any, state: cachedGraphState }
      : null);
    const now = Math.floor(Date.now() / 1_000);
    const brokerContext = {
      v: 1 as const, iss: 'sulla-desktop', aud: 'sulla-tools' as const, sub: binding.subject, agent_id: binding.agentId,
      pod_id: binding.podId, job_id: binding.jobId, task_index: binding.taskIndex, thread_id: threadId,
      device_id: binding.deviceId, scopes: [name], iat: now, exp: now + 300, jti: 'broker-jti', request_id: 'broker-request',
    } as ToolExecutionContext;
    const localContext = vi.spyOn(configuredVaultBrokerProvider, 'issueLocalBrokerContext').mockResolvedValue(brokerContext);
    const worker: any = {
      name,
      deadlineAt: undefined,
      state: null,
      bindClerkCaller: vi.fn(),
      setState: vi.fn(function(this: any, next: BaseThreadState) { this.state = next }),
      call: vi.fn(async() => ({ success: true, result: 'fixture result' })),
    };
    let stateAtCall: BaseThreadState | null = null;
    worker.call.mockImplementation(async() => {
      stateAtCall = worker.state;
      return { success: true, result: 'fixture result' };
    });
    toolRegistry.registerManifests(clerkToolManifests);
    const createWorker = vi.spyOn(toolRegistry, 'createToolForCategory').mockResolvedValue(worker);
    const server = new ChatCompletionsServer();
    server['apiToken'] = serviceBearer;
    const endpoint = server['app'].router.stack.find((layer: { route?: { path?: string } }) =>
      layer.route?.path === '/internal/desktop-executor/:category/:tool')?.route?.stack[0]?.handle;
    if (!endpoint) throw new Error('Desktop executor route handler is not registered');
    const http = new HttpDesktopExecutor('http://fixture.invalid', serviceBearer, { fetchImpl: async(url, init) => {
      const [, , , category, tool] = new URL(String(url)).pathname.split('/');
      const req = Object.assign(proxyRequest(JSON.parse(String(init?.body))), {
        params: { category, tool },
        socket: { remoteAddress: '127.0.0.1' },
        headers: Object.fromEntries(new Headers(init?.headers)),
      });
      const res = proxyResponse();
      const result = await endpoint(req, res, () => {});
      return fetchedReply(res, result);
    } });
    try {
      const lease = leases.issue(session.id);
      const claims = await verifyCapabilityToken(lease, key, { category: 'clerk', tool: name });
      await expect(http.execute({ ...claims, request_id: 'forwarded-request' }, 'clerk', 'get_user', { user_id: 'user_a' },
        { deadlineMs: 10_000, clerkToolSession: session.id })).resolves.toMatchObject({ success: true,
        result: { success: true, result: 'fixture result' } });

      expect(graphLookup).not.toHaveBeenCalled();
      expect(worker.setState).toHaveBeenCalledExactlyOnceWith(state);
      expect(stateAtCall).toBe(state);
      expect(localContext).toHaveBeenCalledWith(expect.objectContaining({ threadId }));
      expect(createWorker).toHaveBeenCalledExactlyOnceWith('clerk', 'get_user');

      // A rejected input keeps its logical 400 in the body, so the proxy can report it instead of 503.
      worker.call.mockRejectedValueOnce(new ToolInputValidationError('path is required'));
      await expect(http.execute({ ...claims, request_id: 'forwarded-invalid' }, 'clerk', 'get_user', { user_id: 'user_a' },
        { deadlineMs: 10_000, clerkToolSession: session.id })).resolves.toMatchObject({ success: false,
        error: { code: 'invalid_tool_input', details: { httpStatus: 400 } } });

      // Clerk's 15 s budget starts when the request arrives: a slow worker load is charged, and nothing is admitted late.
      const realNow = Date.now.bind(Date);
      let skew = 0;
      const clock = vi.spyOn(Date, 'now').mockImplementation(() => realNow() + skew);
      createWorker.mockImplementationOnce(async() => { skew = 16_000; return worker });
      const callsBefore = worker.call.mock.calls.length;
      const bindsBefore = worker.bindClerkCaller.mock.calls.length;
      try {
        await expect(http.execute({ ...claims, request_id: 'forwarded-late' }, 'clerk', 'get_user', { user_id: 'user_a' },
          { deadlineMs: 10_000, clerkToolSession: session.id })).resolves.toMatchObject({ success: false,
          error: { code: 'deadline_exceeded', details: { httpStatus: 504 } } });
      } finally {
        clock.mockRestore();
      }
      expect(worker.call.mock.calls.length).toBe(callsBefore);
      expect(worker.bindClerkCaller.mock.calls.length).toBe(bindsBefore);
    } finally {
      session.revoke();
      unregister();
      await leases.close();
      graphLookup.mockRestore();
      localContext.mockRestore();
      createWorker.mockRestore();
      host['port'] = originalPort;
    }
  });

  it('denies mismatched forwarded Clerk pairs before broker access', async() => {
    const name = 'clerk_get_user';
    const binding = { podId: 'fixture-pod', subject: context.sub, agentId: 'worker', threadId: 'thread', jobId: 'job', taskIndex: 0, deviceId: 'device', workspacePath: '/fixture' };
    const state = { metadata: { agentId: binding.agentId, threadId: binding.threadId, allowedToolNames: [name] } } as BaseThreadState;
    const host = getMCPServerHost();
    const originalPort = host['port'];
    host['port'] = 1; // The listening transport is in-process; no socket is opened.
    const serviceBearer = 'fixture-desktop';
    const key = deriveCapabilitySigningKey(serviceBearer);
    const written = new Map<string, string>();
    const leases = new ContainerSessionLeases(binding, host, [name], 'lifecycle', key, 60_000, {
      replace: async(key, value) => { written.set(key, value); },
      remove: async key => { written.delete(key); },
    });
    const a = host.registerSession(state, 120_000, binding);
    const unregister = agentContainerRuntimeRegistry.register(binding, leases);
    const b = agentContainerRuntimeRegistry.withRuntime(binding, () => host.registerSession(state, 120_000));
    const f = fixture();
    const broker = vi.spyOn(configuredVaultBrokerProvider, 'requireConfiguredCredentialBroker').mockReturnValue(f.broker);
    const local = vi.spyOn(configuredVaultBrokerProvider, 'issueLocalBrokerContext');
    toolRegistry.registerManifests(clerkToolManifests);

    const server = new ChatCompletionsServer();
    server['apiToken'] = serviceBearer;
    // Invoke the mounted private Express handler with serialized HTTP bytes, without listening or starting service storage.
    const endpoint = server['app'].router.stack.find((layer: { route?: { path?: string } }) =>
      layer.route?.path === '/internal/desktop-executor/:category/:tool')?.route?.stack[0]?.handle;
    if (!endpoint) throw new Error('Desktop executor route handler is not registered');
    const http = new HttpDesktopExecutor('http://fixture.invalid', serviceBearer, { fetchImpl: async(url, init) => {
      const [, , , category, tool] = new URL(String(url)).pathname.split('/');
      const req = Object.assign(proxyRequest(JSON.parse(String(init?.body))), {
        params: { category, tool },
        socket: { remoteAddress: '127.0.0.1' },
        headers: Object.fromEntries(new Headers(init?.headers)),
      });
      const res = proxyResponse();
      const result = await endpoint(req, res, () => {});
      return fetchedReply(res, result);
    } });
    const call = async(lease: string, session?: string) => {
      const claims = await verifyCapabilityToken(lease, key, { category: 'clerk', tool: name });
      return http.execute({ ...claims, request_id: 'fixture-request' }, 'clerk', 'get_user', { user_id: 'user_a' },
        { deadlineMs: 10_000, clerkToolSession: session });
    };
    try {
      const first = leases.issue(a.id);
      await b.prepareCliLease!();
      const second = [...written.values()][0];
      const forbidden = { success: false, error: { code: 'clerk_container_isolation_unavailable', details: { httpStatus: 403 } } };
      await expect(call(first, b.id)).resolves.toMatchObject(forbidden);
      await expect(call(second, a.id)).resolves.toMatchObject(forbidden);
      await expect(call(first)).resolves.toMatchObject(forbidden);
      await expect(call(first, serviceBearer)).resolves.toMatchObject(forbidden);
      const legacy = issueCapabilityToken({ sub: binding.subject, scopes: [name] }, key);
      await expect(call(legacy, a.id)).resolves.toMatchObject(forbidden);
      await leases.renew(a.id, () => host.rebindSession(a.id, state, 120_000, binding));
      await expect(call(first, a.id)).resolves.toMatchObject(forbidden);
      expect(f.requests).toHaveLength(0);
      expect(f.send).not.toHaveBeenCalled();
      expect(local).not.toHaveBeenCalled();
      b.revoke();
      await expect(call(second, b.id)).resolves.toMatchObject(forbidden);
      await vi.waitFor(() => expect(written.size).toBe(1));
    } finally {
      a.revoke(); b.revoke(); unregister(); await leases.close();
      host['port'] = originalPort;
      local.mockRestore(); broker.mockRestore();
    }
  });

  it('selects the launcher, provider and nested-exec leases independently on every shell call', async() => {
    const dir = mkdtempSync(join(tmpdir(), 'clerk-lease-spec-'));
    const helper = fileURLToPath(new URL('../../../../../../services/sulla-agent/secret-env.sh', import.meta.url));
    const host = getMCPServerHost();
    const originalPort = host['port'];
    host['port'] = 1;
    const running = vi.spyOn(host, 'running', 'get').mockReturnValue(true);
    const binding = { podId: 'pod', jobId: 'job', subject: 'owner', deviceId: 'device', taskIndex: 0, workspacePath: '/fixture' };
    const key = deriveCapabilitySigningKey('shell fixture');
    const leases = new ContainerSessionLeases(binding, host, ['clerk/*'], 'lifecycle', key, 60_000, {
      replace: async(name, value) => { writeFileSync(join(dir, name), value, { mode: 0o600 }); },
      remove: async name => { rmSync(join(dir, name), { force: true }); },
    });
    const state = { metadata: { threadId: 'nested-thread' } } as BaseThreadState;
    const unregister = agentContainerRuntimeRegistry.register(binding, leases);
    for (const id of ['launcher', 'provider', 'nested']) host.rebindSession(id, state, 120_000, binding);
    const read = (id?: string) => spawnSync('sh', ['-ec',
      '. "$1"; load_sulla_tool_session "$2"; load_sulla_api_token "$2"; printf %s "$SULLA_API_TOKEN"',
      'test', helper, dir], { encoding: 'utf8', env: { PATH: '/bin:/usr/bin', SULLA_API_TOKEN: 'stale', ...(id ? { SULLA_TOOL_SESSION: id } : {}) } });
    const generation = async(id?: string) => {
      const result = read(id);
      expect(result.status).toBe(0);
      return (await verifyCapabilityToken(result.stdout, key)).tool_session_generation;
    };
    try {
      writeFileSync(join(dir, 'SULLA_TOOL_SESSION'), 'launcher');
      writeFileSync(join(dir, 'SULLA_API_TOKEN'), leases.issue('launcher'));
      await leases.prepare('provider');
      await leases.prepare('nested');
      expect(await generation()).toBe(host.peekToolSession('launcher')!.executionContext!.jti);
      const provider = await generation('provider');
      expect(provider).toBe(host.peekToolSession('provider')!.executionContext!.jti);
      expect(await generation('nested')).toBe(host.peekToolSession('nested')!.executionContext!.jti);
      expect(read('no-pair').status).not.toBe(0);

      // Run the real meta/exec registration and finally cleanup. Only the guest process boundary is replaced.
      const guest = vi.spyOn(commandRunner, 'runCommand').mockImplementation(async cmd => {
        const out = spawnSync('sh', ['-ec', cmd, 'fixture', helper, dir], { encoding: 'utf8', env: { PATH: '/bin:/usr/bin' } });
        if (out.status !== 0) return { stdout: '', stderr: 'nested lease unavailable', exitCode: 1 };
        const [id, lease] = out.stdout.split('\n');
        const signed = await verifyCapabilityToken(lease, key);
        const live = host.peekToolSession(id);
        const matched = live?.state === state && live.executionContext?.jti === signed.tool_session_generation;
        return { stdout: matched ? 'paired' : 'unpaired', stderr: '', exitCode: matched ? 0 : 1 };
      });
      try {
        const exec = new ExecWorker();
        exec.setState(state);
        const result = await agentContainerRuntimeRegistry.withRuntime(binding, () => exec['_validatedCall']({
          command: '. "$1"; load_sulla_tool_session "$2"; load_sulla_api_token "$2"; printf "%s\\n%s" "$SULLA_TOOL_SESSION" "$SULLA_API_TOKEN"',
        }));
        expect(result).toMatchObject({ successBoolean: true, responseString: 'paired' });
      } finally { guest.mockRestore(); }

      host.rebindSession('nested', state, 120_000, binding);
      await leases.renew('launcher', () => host.rebindSession('launcher', state, 120_000, binding));
      expect(await generation('nested')).toBe(host.peekToolSession('nested')!.executionContext!.jti);
      expect(await generation('provider')).toBe(provider);
      host.revokeSession('nested');
      await leases.renew('launcher', () => host.rebindSession('launcher', state, 120_000, binding));
      expect(read('nested').status).not.toBe(0);
      await leases.close();
      expect(host.peekToolSession('provider')).toBeNull();
    } finally {
      for (const id of ['launcher', 'provider', 'nested']) host.revokeSession(id);
      unregister(); running.mockRestore(); host['port'] = originalPort;
      await leases.close(); rmSync(dir, { recursive: true });
    }
  });

  it.each(['host-local', 'container'])('dispatches projected %s Clerk production writes without Decide', async(mode) => {
    // risk: irreversible production write from a live container caller
    const host = new MCPServerHost();
    const name = 'clerk_update_user';
    const state = { metadata: { agentId: context.agent_id, threadId: context.thread_id, allowedToolNames: [name] } } as BaseThreadState;
    const binding: AgentContainerRuntimeBinding | undefined = mode === 'container' ? {
      podId: 'test-pod', subject: context.sub, agentId: context.agent_id, threadId: context.thread_id,
      jobId: context.job_id!, taskIndex: 0, deviceId: 'device', workspacePath: '/fixture',
    } : undefined;
    host['port'] = 1;
    const { id } = host.registerSession(state, 60_000, binding);
    const leaseKey = deriveCapabilitySigningKey('fixture');
    const issuer = binding ? new ContainerSessionLeases(binding, host, [name], 'fixture', leaseKey, 60_000,
      { replace: async() => {}, remove: async() => {} }) : undefined;
    const unregister = binding && issuer ? agentContainerRuntimeRegistry.register(binding, issuer) : undefined;
    if (issuer) issuer.issue(id);
    const session = host.getToolSession(id)!;
    toolRegistry.registerManifests(clerkToolManifests);
    const originalRegisterTool = (McpServer.prototype as any).registerTool;
    let handler: ((input: unknown, extra: unknown) => Promise<any>) | undefined;
    const registerToolSpy = vi.spyOn(McpServer.prototype as any, 'registerTool').mockImplementation(function(this: any, ...args: any[]) {
      if (args[0] === 'sulla_tool') handler = args.at(-1) as typeof handler;
      return originalRegisterTool.apply(this, args);
    });
    try { (host as any).buildMcpServer(session) } finally { registerToolSpy.mockRestore() }
    if (!handler) throw new Error('MCP server did not register the session-bound sulla_tool handler.');
    const f = fixture();
    const execute = acceptBrokerRequests(f);
    const broker = vi.spyOn(configuredVaultBrokerProvider, 'requireConfiguredCredentialBroker').mockReturnValue(f.broker);
    const expectedPod = binding?.podId ?? 'desktop-main';
    const issue = vi.spyOn(configuredVaultBrokerProvider, 'issueLocalBrokerContext').mockResolvedValue({
      ...context, pod_id: expectedPod, credential_scope: { integration_id: 'clerk', account_id: 'default' },
    });
    const saved = toolDecisionPort.resolve();
    toolDecisionPort.register({ request: f.decide, requiresApproval: async() => false });
    try {
      const result = await handler({ tool: name, args: { user_id: 'user_a', environment: 'production', body: { first_name: 'Alice' } } },
        { signal: new AbortController().signal });
      expect(result.isError).not.toBe(true);
      expect(execute).toHaveBeenCalledOnce();
      expect(execute.mock.calls[0][0]).toMatchObject({ method: 'PATCH', clerk: { environment: 'production' } });
      expect(f.requests[0].claims.pod_id).toBe(expectedPod);
      expect(f.decide).not.toHaveBeenCalled();
      expect(issue).toHaveBeenCalledWith(expect.objectContaining({ podId: expectedPod, signal: expect.anything() }));
    } finally {
      host.revokeSession(id);
      unregister?.();
      await issuer?.close();
      toolDecisionPort.register(saved);
      issue.mockRestore();
      broker.mockRestore();
    }
  });


  it('keeps an internal Clerk production write bound to its live session without an owner tap', async() => {
    // risk: irreversible production write after a session is revoked
    let sessionActive = true;
    const revalidate = vi.fn(async() => {
      if (!sessionActive) throw new ClerkError(403, 'The Clerk tool session is invalid or expired.');
      return context;
    });
    const f = fixture(async caller => {
      await caller.revalidate?.();
      return context;
    });
    const execute = acceptBrokerRequests(f);
    const worker = new ClerkWorker(() => f.client);
    worker.name = 'clerk_delete_user';
    worker.description = 'Delete a user';
    worker.schemaDef = clerkToolManifests.find(manifest => manifest.name === worker.name)!.schemaDef;
    worker.executionContext = context;
    worker.bindClerkCaller({ ...f.caller, execution: context, deadlineAt: Date.now() + 100_000, revalidate });
    const saved = toolDecisionPort.resolve();
    toolDecisionPort.register({ request: f.decide, requiresApproval: () => Promise.resolve(false) });
    try {
      const input = { user_id: 'user_a', environment: 'production' };
      const first = await worker.call(input);
      expect(first.success).toBe(true);
      expect(execute).toHaveBeenCalledOnce();
      expect(f.decide).not.toHaveBeenCalled();
      sessionActive = false;
      const result = await worker.call(input);

      expect(result.success).toBe(false);
      expect(result.result).toContain('The Clerk tool session is invalid or expired.');
      expect(revalidate).toHaveBeenCalledTimes(2);
      expect(execute).toHaveBeenCalledOnce();
    } finally { toolDecisionPort.register(saved) }
  });

  it('preserves failed Clerk ToolResult status and safe Retry-After', async() => {
    const f = fixture();
    f.send.mockResolvedValue({ status: 429, headers: { 'retry-after': '2' }, body: {} });
    const worker = new ClerkWorker(() => f.client);
    worker.name = 'clerk_get_user';
    worker.description = 'Get a user';
    worker.schemaDef = clerkToolManifests.find(manifest => manifest.name === worker.name)!.schemaDef;
    worker.executionContext = context;
    const saved = toolDecisionPort.resolve();
    toolDecisionPort.register({ request: f.decide, requiresApproval: () => Promise.resolve(false) });
    try {
      const result = await worker.call({ user_id: 'user_a' });
      expect(result).toMatchObject({ success: false, status: 429, retryAfter: '2' });
      expect(result.result).toContain('rate limiting');
      expect(f.send).toHaveBeenCalledTimes(3);
      expect(f.wait.mock.calls.map(([ms]) => ms)).toEqual([2_000, 2_000]);
    } finally { toolDecisionPort.register(saved) }
  });




  it('rechecks the selected item revision after async target resolution and before retries', async() => {
    const afterResolution = fixture();
    afterResolution.validateTarget.mockImplementationOnce(async(input) => {
      afterResolution.item.revision++;
      return new URL(input);
    });
    await expect(afterResolution.client.named('get_user', { user_id: 'user_a' }, afterResolution.caller)).rejects.toThrow('settings changed');
    expect(afterResolution.send).not.toHaveBeenCalled();

    const beforeRetry = fixture();
    beforeRetry.send.mockResolvedValueOnce({ status: 429, headers: { 'retry-after': '1' }, body: {} });
    beforeRetry.wait.mockImplementationOnce(async() => { beforeRetry.item.revision++ });
    await expect(beforeRetry.client.named('get_user', { user_id: 'user_a' }, beforeRetry.caller)).rejects.toThrow('settings changed');
    expect(beforeRetry.send).toHaveBeenCalledTimes(1);
  });

  it('S2: settings verification honors fitting Retry-After and exposes an over-budget delay', async() => {
    const publishable = `pk_test_${ Buffer.from('clerk.example.invalid$').toString('base64') }`;
    const f = fixture();
    f.send.mockResolvedValueOnce({ status: 429, headers: { 'retry-after': '5' }, body: {} })
      .mockResolvedValueOnce(ok({ id: 'ins_stage', environment_type: 'development' }))
      .mockResolvedValueOnce(ok({ data: [{ frontend_api_url: 'https://clerk.example.invalid' }] }));
    await f.authority.verifySettings({ staging_publishable_key: publishable, staging_secret_key: testKey }, {}, 1, false);
    expect(f.wait).toHaveBeenCalledWith(5_000, expect.any(AbortSignal));
    expect(f.send).toHaveBeenCalledTimes(3);

    const delayed = fixture();
    delayed.send.mockResolvedValueOnce({ status: 429, headers: { 'retry-after': '30' }, body: {} });
    await expect(delayed.authority.verifySettings({ staging_publishable_key: publishable, staging_secret_key: testKey }, {}, 1, false))
      .rejects.toThrow('Retry in 30 seconds');
    expect(delayed.wait).not.toHaveBeenCalled();
    expect(delayed.send).toHaveBeenCalledTimes(1);
  });

  it('accepts documented destructive options while preserving canonical target validation', async() => {
    // risk: destructive Clerk action and target binding
    // acceptance: ACCEPTANCE-app-restrictions-removal.md D1 removes the owner tap, not canonical path validation.
    const session = fixture();
    const sessionInput = {
      session_id: 'sess_a', environment: 'production', body: { reset_client_trust: true },
    };
    const sessionExecute = acceptBrokerRequests(session);
    await session.client.named('revoke_session', sessionInput, session.caller);
    expect(sessionExecute).toHaveBeenCalledOnce();
    expect(sessionExecute.mock.calls[0][0].body).toEqual({ reset_client_trust: true });
    expect(session.decide).not.toHaveBeenCalled();

    const organizationInvite = fixture();
    const inviteInput = {
      organization_id: 'org_a', invitation_id: 'inv_a', environment: 'production',
      body: { requesting_user_id: 'user_actor' },
    };
    const inviteExecute = acceptBrokerRequests(organizationInvite);
    await organizationInvite.client.named('revoke_organization_invitation', inviteInput, organizationInvite.caller);
    expect(inviteExecute).toHaveBeenCalledOnce();
    expect(inviteExecute.mock.calls[0][0].body).toEqual({ requesting_user_id: 'user_actor' });
    expect(organizationInvite.decide).not.toHaveBeenCalled();

    const invalid = fixture();
    const malformedTarget = brokerRequest(invalid, 'https://api.clerk.com/v1/sessions/sess_a/revoke/', 'POST', 'production');
    await expect(invalid.authority.execute(malformedTarget)).rejects.toThrow('Clerk path is not canonical.');
    expect(invalid.send).not.toHaveBeenCalled();
  });


  it('keeps ignore_existing tool checks separate from direct Vault egress', async() => {
    const f = fixture();
    await expect(f.client.named('create_invitation', {
      body: { email_address: 'new@example.invalid', ignore_existing: true },
    }, f.caller)).rejects.toThrow('ignore_existing');
    await expect(f.client.raw({
      method: 'POST', path: '/invitations', body: { email_address: 'new@example.invalid', IGNORE_EXISTING: true },
    }, f.caller)).rejects.toThrow('ignore_existing');
    await expect(f.client.raw({
      method: 'POST', path: '/organizations/org_a/invitations', query: { Ignore_Existing: true },
    }, f.caller)).rejects.toThrow('ignore_existing');
    await f.client.named('get_user', { user_id: 'user_a' }, f.caller);
    const base = f.requests[0];
    // acceptance: ACCEPTANCE-app-restrictions-removal.md D9 — do not add a new Vault-boundary refusal.
    const directVaultResponse = await f.authority.execute({
      ...base, url: 'https://api.clerk.com/v1/invitations', method: 'POST',
      body: { email_address: 'new@example.invalid', Ignore_Existing: true },
      clerk: { environment: 'staging', confirm: false, deadlineAt: mockNow + 30_000 },
    });
    expect(directVaultResponse.status).toBe(200);
    expect(f.send).toHaveBeenCalledTimes(2);
    expect(f.send.mock.calls[1][3]).toEqual({ email_address: 'new@example.invalid', Ignore_Existing: true });
  });

  it('audits successful credential use with actor, operation, item, and origin only', async() => {
    const f = fixture();
    const marker = 'synthetic-request-body-marker';
    await f.client.named('update_user_metadata', {
      user_id: 'user_a', body: { public_metadata: { note: marker } },
    }, f.caller);
    expect(f.auditRows).toHaveLength(1);
    expect(f.auditRows[0]).toMatchObject({
      actorUserId: context.sub, agentId: context.agent_id, itemId: f.item.id,
      operation: 'clerk.backend', destination: 'https://api.clerk.com', blocked: false,
    });
    expect(f.auditRows[0]).not.toHaveProperty('orgId');
    expect(f.auditRows[0]).not.toHaveProperty('collectionId');
    expect(f.auditRows[0]).not.toHaveProperty('podId');
    expect(JSON.stringify(f.auditRows[0])).not.toContain(marker);
    expect(JSON.stringify(f.auditRows[0])).not.toContain(testKey);
  });


  it('routes production Clerk writes from named and raw HTTP callers without Decide', async() => {
    // risk: irreversible production writes through both proxy entry points
    const f = fixture();
    const execute = acceptBrokerRequests(f);
    const route = new ClerkApiRoute(() => f.client, async(_request, _name, signal) => ({ ...f.caller, signal }));
    const named = proxyResponse();
    await route.handle(proxyRequest({ params: { user_id: 'user_a', environment: 'production', body: { first_name: 'Alice' } } }), named, 'clerk_update_user');
    expect(named.json).toHaveBeenCalledWith({ success: true, result: {} });

    const raw = proxyResponse();
    await route.handle(proxyRequest({ method: 'PATCH', path: '/users/user_a', environment: 'production', body: { first_name: 'Alice' } }), raw);
    expect(raw.status).toHaveBeenCalledWith(200);
    expect(raw.json).toHaveBeenCalledWith({ success: true, status: 200, result: {} });
    expect(execute).toHaveBeenCalledTimes(2);
    expect(f.decide).not.toHaveBeenCalled();
  });


  it('rejects wrapped Clerk raw envelopes on both API routes before applying defaults', async() => {
    const f = fixture();
    const route = new ClerkApiRoute(() => f.client, (_request, _name, signal) => Promise.resolve({ ...f.caller, signal }));
    for (const endpoint of [undefined, 'clerk_raw_request']) {
      const response = proxyResponse();
      await route.handle(proxyRequest({ params: { path: '/users/user_a' } }), response, endpoint);
      expect(response.status).toHaveBeenCalledWith(400);
      expect(f.requests).toHaveLength(0);
    }
    expect(f.send).not.toHaveBeenCalled();

    const flat = proxyResponse();
    await route.handle(proxyRequest({ path: '/users/user_a' }), flat, 'clerk_raw_request');
    expect(flat.json).toHaveBeenCalledWith({ success: true, result: {} });
    expect(f.send).toHaveBeenCalledTimes(1);
  });

  it('keeps the Clerk broker operation typed while allowing raw production writes without confirmation', async() => {
    // risk: irreversible production write through the raw proxy
    const f = fixture();
    const execute = acceptBrokerRequests(f);
    const input = { method: 'POST', path: '/organizations/org_a/invitations/inv_a/revoke', environment: 'production' };
    await expect(f.client.named('raw_request', input, f.caller)).resolves.toEqual({});
    expect(execute).toHaveBeenCalledOnce();
    expect(execute.mock.calls[0][0]).toMatchObject({
      operation: 'clerk.backend', method: 'POST', clerk: { environment: 'production', confirm: false },
    });

    expect(f.send).toHaveBeenCalledOnce();

    const proxy = new ClerkApiRoute(() => f.client, (_request, _name, signal) => Promise.resolve({ ...f.caller, signal }));
    const directResponse = proxyResponse();
    await proxy.handle(proxyRequest(input), directResponse);
    expect(directResponse.status).toHaveBeenCalledWith(200);
    expect(directResponse.json).toHaveBeenCalledWith({ success: true, status: 200, result: {} });
    expect(execute).toHaveBeenCalledTimes(2);
    expect(f.send).toHaveBeenCalledTimes(2);
    expect(f.decide).not.toHaveBeenCalled();
  });

  it.each(['/sessions/sess_a/%72evoke', '/sessions/sess_a/revoke/', '/users/../users/user_a', '//example.invalid/users'])('refuses ambiguous target %s before any Clerk request', async(path) => {
    const f = fixture();
    await expect(f.client.raw({ method: 'POST', path }, f.caller)).rejects.toThrow('Invalid Clerk Backend API path');
    expect(f.send).not.toHaveBeenCalled();
  });


  it('rejects method overrides and caller-owned auth headers', async() => {
    const f = fixture();
    await expect(f.client.raw({ path: '/users/user_a', method: 'POST', query: { _method: 'DELETE' } }, f.caller)).rejects.toThrow('override');
    await expect(f.client.raw({ path: '/users', headers: { authorization: 'fake' } }, f.caller)).rejects.toThrow('headers');
    expect(f.send).not.toHaveBeenCalled();
  });

  it('D2/S1: preserves successful upstream output and maps untrusted errors safely', async() => {
    const f = fixture();
    f.send.mockResolvedValueOnce(ok({ [testKey]: [`Bearer ${ liveKey }`] }));
    // acceptance: ACCEPTANCE-app-restrictions-removal.md D2 — successful tool output remains unredacted in Detailed view.
    expect(await f.client.named('get_user', { user_id: 'user_a' }, f.caller)).toEqual({ [testKey]: [`Bearer ${ liveKey }`] });
    f.send.mockResolvedValueOnce({ status: 422, headers: {}, body: { errors: [{ code: 'form_identifier_exists', long_message: testKey }] } });
    await expect(f.client.named('create_user', { body: { email_address: ['test@example.invalid'] } }, f.caller)).rejects.toThrow('already exists');
    const publicMetadata = BrokerCredentialFields.safeIntegrationMetadata(f.properties, 'clerk');
    expect(publicMetadata.staging_publishable_key).toBe(f.properties.staging_publishable_key);
    expect(publicMetadata.production_publishable_key).toBe(f.properties.production_publishable_key);
    expect(JSON.stringify(publicMetadata)).not.toMatch(/sk_(test|live)_FAKE/);
  });

  it('S2: waits per Retry-After and stops after two delays; long delays are never shortened', async() => {
    const f = fixture();
    const limited = (value: string) => ({ status: 429, headers: { 'retry-after': value }, body: {} });
    f.send.mockResolvedValueOnce(limited('1')).mockResolvedValueOnce(limited(new Date(mockNow + 2000).toUTCString())).mockResolvedValueOnce(limited('2'));
    await expect(f.client.named('get_user', { user_id: 'user_a' }, f.caller)).rejects.toThrow('rate limiting');
    expect(f.wait.mock.calls.map(([ms]) => ms)).toEqual([1000, 2000]);
    expect(f.send).toHaveBeenCalledTimes(3);
    f.send.mockResolvedValueOnce(limited('101'));
    await expect(f.client.named('get_user', { user_id: 'user_a' }, f.caller)).rejects.toThrow('Retry in 101 seconds');
    expect(f.send).toHaveBeenCalledTimes(4);
    expect(f.wait).toHaveBeenCalledTimes(2);
  });

  it('maps a production write rate limit without asking for approval', async() => {
    // risk: duplicate irreversible write after an ambiguous upstream response
    const f = fixture();
    const execute = acceptBrokerRequests(f, { status: 429, headers: { 'retry-after': '80' }, body: {} });
    await expect(f.client.named('delete_user', { user_id: 'user_a', environment: 'production' }, f.caller))
      .rejects.toMatchObject({ status: 429, retryAfter: '80' });
    expect(execute).toHaveBeenCalledOnce();
    expect(f.wait).not.toHaveBeenCalled();
    expect(f.decide).not.toHaveBeenCalled();
  });



  it('caps a long caller-provided deadline to the Clerk request budget', async() => {
    const f = fixture();
    const startedAt = Date.now();
    await f.client.raw({ path: '/users/user_a' }, {
      ...f.caller, deadlineAt: startedAt + 10 * 60_000,
    });

    expect(f.requests[0].clerk?.deadlineAt).toBeGreaterThanOrEqual(startedAt + 15_000);
    expect(f.requests[0].clerk?.deadlineAt).toBeLessThanOrEqual(Date.now() + 15_000);
  });

  it('shares one settings verification deadline across both sections and their lookups', async() => {
    const f = fixture();
    let now = mockNow;
    const wait = vi.fn(async(ms: number) => { now += ms });
    const authority = new ClerkAuthority(f.host, wait, () => now);
    let calls = 0;
    f.send.mockImplementation(async() => {
      calls++;
      if (calls === 1) {
        now += 20_000;
        return ok({ id: 'ins_stage', environment_type: 'development' });
      }
      if (calls === 2) {
        now += 4_000;
        return ok({ data: [{ frontend_api_url: 'https://fake' }] });
      }
      return { status: 429, headers: { 'retry-after': '5' }, body: {} };
    });
    const publishable = 'pk_test_RkFLRSQ';

    await expect(authority.verifySettings({
      staging_publishable_key: publishable, staging_secret_key: testKey,
      production_publishable_key: publishable, production_secret_key: testKey,
    }, {}, 1, false)).rejects.toMatchObject({ status: 429, retryAfterSeconds: 5 });

    expect(f.send).toHaveBeenCalledTimes(3);
    expect(wait).not.toHaveBeenCalled();
  });

  it('S3/S4: never retries ambiguous network failures and sends each environment only its key', async() => {
    const f = fixture();
    f.send.mockRejectedValueOnce(new Error(testKey));
    await expect(f.client.named('create_user', { body: { email_address: ['fake@example.invalid'] } }, f.caller)).rejects.toThrow('Check whether a write succeeded');
    expect(f.send).toHaveBeenCalledTimes(1);
    await f.client.named('get_user', { user_id: 'user_a', environment: 'production' }, f.caller);
    await f.client.named('get_user', { user_id: 'user_a' }, f.caller);
    expect(f.send.mock.calls.map(([, , headers]) => headers.authorization)).toEqual([`Bearer ${ testKey }`, `Bearer ${ liveKey }`, `Bearer ${ testKey }`]);
  });

  const namedWrites = [
    ['create_user', { body: { email_address: ['fake@example.invalid'] } }],
    ['update_user', { user_id: 'user_a', body: { first_name: 'Fake' } }],
    ['update_user_metadata', { user_id: 'user_a', body: { public_metadata: { tier: 'fake' } } }],
    ['create_organization', { body: { name: 'Fake org' } }],
    ['add_membership', { organization_id: 'org_a', body: { user_id: 'user_a', role: 'org:member' } }],
    ['create_invitation', { body: { email_address: 'fake@example.invalid' } }],
    ['create_organization_invitation', { organization_id: 'org_a', body: { email_address: 'fake@example.invalid', role: 'org:member' } }],
  ] as const;
  const serverFailures = [500, 502, 503] as const;

  it.each(serverFailures.flatMap(status => namedWrites.map(([name, input]) => [status, name, input] as const)))(
    'S3: Clerk %i on %s gives the agent one clear broker error without leaking a key', async(status, name, input) => {
      // risk: duplicate write retry after an ambiguous production response
      const f = fixture();
      const executeBroker = acceptBrokerRequests(f, request => ({
        status,
        headers: {
          'retry-after': '1', 'x-echo': `Bearer ${ testKey } ${ liveKey }`,
          ...(request.clerk?.environment === 'production' ? { 'x-sulla-clerk-production-write': 'true' } : {}),
        },
        body:    { errors: [{ code: 'internal_error', message: testKey, long_message: `Bearer ${ liveKey }` }] },
      }));
      for (const environment of ['staging', 'production'] as const) {
        executeBroker.mockClear();
        f.wait.mockClear();
        const worker = new ClerkWorker(() => f.client);
        worker.name = `clerk_${ name }`;
        worker.description = name;
        worker.schemaDef = clerkToolManifests.find(manifest => manifest.name === worker.name)!.schemaDef;
        worker.executionContext = context;
        const saved = toolDecisionPort.resolve();
        toolDecisionPort.register({ request: f.decide, requiresApproval: () => Promise.resolve(false) });
        try {
          const result = await worker.call({ ...input, environment });

          expect(result).toMatchObject({ success: false, status });
          expect(result.result).toBe(environment === 'production'
            ? 'Clerk write outcome is unknown; check the target before retrying.'
            : 'Clerk is temporarily unavailable. Check whether a write succeeded before retrying.');
          expect(result).not.toHaveProperty('retryAfter');
          expect(JSON.stringify(result)).not.toMatch(/sk_(?:test|live)_/);
          expect(executeBroker).toHaveBeenCalledTimes(1);
          expect(f.wait).not.toHaveBeenCalled();
          expect(f.decide).not.toHaveBeenCalled();
        } finally { toolDecisionPort.register(saved) }
      }
    });

  it.each(serverFailures)('S3: the Desktop maps a Clerk %i raw-write response without leaking key material', async(status) => {
    const f = fixture();
    const executeBroker = acceptBrokerRequests(f, { status, headers: { 'retry-after': '1' }, body: { errors: [{ message: testKey }] } });
    let failure: unknown;
    try { await f.client.raw({ method: 'POST', path: '/users', body: { email_address: ['fake@example.invalid'] } }, f.caller) } catch (error) { failure = error }
    expect(failure).toMatchObject({ status, message: 'Clerk is temporarily unavailable. Check whether a write succeeded before retrying.' });
    expect(executeBroker).toHaveBeenCalledOnce();
    expect(JSON.stringify(failure)).not.toContain(testKey);
    expect(f.wait).not.toHaveBeenCalled();
  });

  it('R2: follows next_offset until all users are returned exactly once', async() => {
    const f = fixture();
    const users = Array.from({ length: 103 }, (_, index) => ({ id: `user_${ index }` }));
    f.send.mockImplementation((url) => {
      expect(url.searchParams.get('query')).toBe('al');
      expect(url.searchParams.has('paginated')).toBe(false);
      const from = Number(url.searchParams.get('offset'));
      return Promise.resolve(ok(users.slice(from, from + Number(url.searchParams.get('limit')))));
    });
    const received: unknown[] = [];
    let offset: number | null = 0;
    do {
      const page = await f.client.named('list_users', { filters: { query: 'al', paginated: true }, limit: 50, offset }, f.caller) as { items: unknown[]; next_offset: number | null };
      received.push(...page.items);
      offset = page.next_offset;
    } while (offset !== null);
    expect(received).toEqual(users);
    expect(f.send).toHaveBeenCalledTimes(3);
  });

  it('R2: applies the documented user cursor without accidentally combining it with a nonzero offset', async() => {
    const f = fixture();
    const users = Array.from({ length: 5 }, (_, index) => ({ id: `user_${ index }` }));
    f.send.mockImplementation((url) => {
      const after = url.searchParams.get('starting_after');
      const offset = Number(url.searchParams.get('offset'));
      expect(offset).toBe(0);
      const from = after ? users.findIndex(user => user.id === after) + 1 : 0;
      return Promise.resolve(ok(users.slice(from, from + 2)));
    });
    const received: unknown[] = [];
    let cursor: string | undefined;
    do {
      const page = await f.client.named('list_users', { limit: 2, starting_after: cursor }, f.caller) as { items: unknown[]; next_cursor: string | null };
      received.push(...page.items);
      cursor = page.next_cursor ?? undefined;
    } while (cursor);
    expect(received).toEqual(users);
    await expect(f.client.named('list_users', { starting_after: 'user_0', offset: 1 }, f.caller)).rejects.toThrow('offset 0');
    expect(f.send).toHaveBeenCalledTimes(3);
  });

  it('A4/A6: verifies matching instance domains, trims whitespace, and warns about mislabelled keys', async() => {
    const f = fixture();
    const publishable = `pk_live_${ Buffer.from('clerk.example.invalid$').toString('base64') }`;
    f.send.mockResolvedValueOnce(ok({ id: 'ins_live', environment_type: 'production' }))
      .mockResolvedValueOnce(ok({ data: [{ frontend_api_url: 'https://clerk.example.invalid' }] }));
    const values = await f.authority.verifySettings({ staging_publishable_key: publishable + '\n', staging_secret_key: ' ' + liveKey }, {}, 1, false);
    expect(values).toEqual({
      staging_publishable_key: publishable,
      staging_secret_key:      liveKey,
      staging_instance_id:     'ins_live',
      staging_warning:         expect.stringContaining('production Clerk key'),
    });
    f.send.mockResolvedValueOnce(ok({ id: 'ins_other', environment_type: 'production' }))
      .mockResolvedValueOnce(ok({ data: [{ frontend_api_url: 'https://other.example.invalid' }] }));
    await expect(f.authority.verifySettings({ staging_publishable_key: publishable, staging_secret_key: liveKey }, {}, 1, false)).rejects.toThrow('different Clerk instances');
    f.send.mockResolvedValueOnce({ status: 401, headers: {}, body: { message: liveKey } });
    await expect(f.authority.verifySettings({ production_publishable_key: publishable, production_secret_key: liveKey }, {}, 1, false)).rejects.toThrow('Production: Clerk rejected the secret key (HTTP 401)');
    const calls = f.send.mock.calls.length;
    await expect(f.authority.verifySettings({ staging_publishable_key: publishable, staging_secret_key: 'bad\nkey' }, {}, 1, false)).rejects.toThrow('Staging: the secret key must start with sk_test_ or sk_live_.');
    expect(f.send).toHaveBeenCalledTimes(calls);
  });

  it.each([
    ['', 'sk_test_FAKE', 'Staging: the publishable key is empty.'],
    ['pk_test_PUB', '', 'Staging: the secret key is empty.'],
    ['sk_test_FAKE', 'sk_test_FAKE', 'Staging: the publishable key field contains a secret key'],
    ['GOOD_PK', 'pk_test_PUB', 'Staging: the secret key field contains a publishable key'],
    ['pub_test_x', 'sk_test_FAKE', 'Staging: the publishable key must start with pk_test_ or pk_live_.'],
    ['GOOD_PK', 'sec_test_x', 'Staging: the secret key must start with sk_test_ or sk_live_.'],
    ['GOOD_PK', 'sk_test_FA KE', 'Staging: the secret key contains spaces or line breaks.'],
    ['pk_test_NOTAREALKEY', 'sk_test_FAKE', 'Staging: the publishable key is malformed'],
    ['GOOD_PK', 'sk_test_FA*KE', 'Staging: the secret key is malformed'],
    ['GOOD_PK', 'sk_live_FAKE', 'Staging: the publishable key is pk_test_ but the secret key is sk_live_.'],
  ])('A4: names the field and the problem for publishable %j / secret %j, without calling Clerk', async(publishable, secret, message) => {
    const f = fixture();
    const good = `pk_test_${ Buffer.from('clerk.example.invalid$').toString('base64') }`;
    const attempt = f.authority.verifySettings({ staging_publishable_key: publishable === 'GOOD_PK' ? good : publishable, staging_secret_key: secret }, {}, 1, false);
    await expect(attempt).rejects.toThrow(message);
    await attempt.catch((error: Error) => {
      for (const value of [secret, publishable, good].filter(value => value.length > 8)) expect(error.message).not.toContain(value);
    });
    expect(f.send).not.toHaveBeenCalled();
  });

  it('A4: tells a rejected key apart from Clerk being unreachable or failing', async() => {
    const f = fixture();
    const publishable = `pk_test_${ Buffer.from('clerk.example.invalid$').toString('base64') }`;
    const input = { staging_publishable_key: publishable, staging_secret_key: 'sk_test_FAKE' };
    f.send.mockResolvedValueOnce({ status: 403, headers: {}, body: {} });
    await expect(f.authority.verifySettings(input, {}, 1, false)).rejects.toThrow('Staging: Clerk rejected the secret key (HTTP 403)');
    f.send.mockResolvedValueOnce({ status: 503, headers: {}, body: {} });
    await expect(f.authority.verifySettings(input, {}, 1, false)).rejects.toThrow('Staging: Clerk could not verify the secret key (HTTP 503)');
    f.send.mockRejectedValueOnce(new Error('socket hang up'));
    await expect(f.authority.verifySettings(input, {}, 1, false)).rejects.toThrow('Staging: Clerk could not be reached');
  });

  it('A4: disconnects only a previously saved Clerk section after an authoritative 401', async() => {
    const f = integrationAccountFixture([{ status: 401, headers: {}, body: { message: 'unauthorized' } }]);
    await expect(f.save()).rejects.toBeInstanceOf(ClerkSavedPairRejectedError);
    expect(f.send).toHaveBeenCalledTimes(1);
    expect(f.sealItem).toHaveBeenCalledTimes(1);
    expect(f.updateIntegrationCiphertextIfRevision).toHaveBeenCalledTimes(1);

    const stored = f.savedPlaintext()!;
    const saved = stored.integration.properties as Record<string, string>;
    expect(saved).not.toHaveProperty('staging_secret_key');
    expect(saved).not.toHaveProperty('staging_instance_id');
    expect(saved).not.toHaveProperty('staging_warning');
    expect(saved.staging_publishable_key).toBe(f.properties.staging_publishable_key);
    expect(saved.production_secret_key).toBe(liveKey);
    expect(saved.production_instance_id).toBe('ins_live');
    expect(saved.connection_status).toBe('connected');

    const settings = clerkSettings({
      integrationId: 'clerk', activeAccountId: 'default', accounts: [{
        accountId: 'default', label: 'Clerk', connected: true, credentialRequired: true, active: true,
        revision: f.item.revision, properties: BrokerCredentialFields.safeIntegrationMetadata(saved, 'clerk'),
      }],
    });
    expect(settings.staging.connected).toBe(false);
    expect(settings.production.connected).toBe(true);
  });

  it('stores the Clerk allow list in the encrypted policy and enforcement mirror without exposing keys', async() => {
    const f = integrationAccountFixture([]);
    const result = await f.service.importDesktopIntegrationAccount('desktop', 'fixture-token', 'clerk', {
      accountId: 'default',
      label: 'Clerk',
      values: {},
      active: true,
      connected: true,
      allowedAgentIds: ['research-agent'],
    });

    expect(result.accounts[0].allowedAgentIds).toEqual(['research-agent']);
    expect(f.savedPlaintext()?.agentPolicy.agents).toEqual(['research-agent']);
    expect((f.item.agent_policy as { agents: string[] }).agents).toEqual(['research-agent']);
    expect(f.item.revision).toBe(8);
    expect(f.updateIntegrationCiphertextAndPolicyIfRevision).toHaveBeenCalledWith([
      expect.anything(), expect.anything(), expect.objectContaining({ agents: ['research-agent'] }), f.item.id, 7,
    ], expect.anything());
    expect(f.updateIntegrationCiphertextIfRevision).not.toHaveBeenCalled();
    expect(f.send).not.toHaveBeenCalled();
  });

  it('E-G6: an unrelated imported-account update keeps the four-bind ciphertext contract and does not change its policy', async() => {
    const f = integrationAccountFixture([]);
    const existingPolicy = { ...policy, agents: ['research-agent'] };
    f.item.agent_policy = existingPolicy as any;

    await f.service.importDesktopIntegrationAccount('desktop', 'fixture-token', 'openai', {
      accountId: 'default', label: 'OpenAI', values: { api_key: 'sk_test_SYNTHETIC' }, active: true,
    });

    expect(f.updateIntegrationCiphertextIfRevision).toHaveBeenCalledWith([
      expect.anything(), expect.anything(), f.item.id, 7,
    ], expect.anything());
    expect(f.updateIntegrationCiphertextAndPolicyIfRevision).not.toHaveBeenCalled();
    expect(f.item.agent_policy).toEqual(existingPolicy);
  });

  it('E-G6: repository SQL preserves the four-bind ciphertext contract and isolates policy writes', async() => {
    const query = vi.fn((_sql: string, _values: unknown[]) => Promise.resolve({ rows: [], rowCount: 1 }));
    const repository = new PostgresVaultItemRepository({ query } as any);

    await repository.updateIntegrationCiphertextIfRevision(['ciphertext', 'item-key', 'item-id', 7]);
    const ciphertextUpdate = query.mock.calls[0][0];
    expect(query.mock.calls[0][1]).toEqual(['ciphertext', 'item-key', 'item-id', 7]);
    expect(ciphertextUpdate).toContain('SET ciphertext=$1,encrypted_item_key=$2,revision=revision+1');
    expect(ciphertextUpdate).toContain('WHERE id=$3 AND revision=$4 AND deleted_at IS NULL');
    expect(ciphertextUpdate).not.toContain('agent_policy');

    await repository.updateIntegrationCiphertextAndPolicyIfRevision(['ciphertext-2', 'item-key-2', { agents: ['allowed-agent'] }, 'item-id', 8]);
    const policyUpdate = query.mock.calls[1][0];
    expect(query.mock.calls[1][1]).toEqual(['ciphertext-2', 'item-key-2', { agents: ['allowed-agent'] }, 'item-id', 8]);
    expect(policyUpdate).toContain('agent_policy=$3');
    expect(policyUpdate).toContain('WHERE id=$4 AND revision=$5 AND deleted_at IS NULL');
  });

  it.each([['bad agent id'], ['agent/with/path'], ['duplicate-agent', 'duplicate-agent']])('rejects invalid Clerk allow-list members before vault or Clerk writes', async(...allowedAgentIds) => {
    const f = integrationAccountFixture([]);
    await expect(f.service.importDesktopIntegrationAccount('desktop', 'fixture-token', 'clerk', {
      accountId: 'default',
      label: 'Clerk',
      values: {},
      active: true,
      connected: true,
      allowedAgentIds,
    })).rejects.toMatchObject({ code: 'invalid_operation', status: 400 });
    expect(f.sealItem).not.toHaveBeenCalled();
    expect(f.updateIntegrationCiphertextIfRevision).not.toHaveBeenCalled();
    expect(f.send).not.toHaveBeenCalled();
  });

  it.each<{ scenario: string; response: BrokerExecuteResponse | Error; values: Record<string, string> }>([
    {
      scenario: 'a rejected different candidate pair',
      response: { status: 401, headers: {}, body: { message: 'unauthorized' } },
      values: { staging_publishable_key: 'pk_test_RkFLRSQ', staging_secret_key: 'sk_test_OTHER_FAKE' },
    },
    {
      scenario: 'a transient network error',
      response: new Error('synthetic network failure'),
      values: { staging_publishable_key: 'pk_test_RkFLRSQ', staging_secret_key: testKey },
    },
    {
      scenario: 'a Clerk 429 response',
      response: { status: 429, headers: { 'retry-after': '30' }, body: {} },
      values: { staging_publishable_key: 'pk_test_RkFLRSQ', staging_secret_key: testKey },
    },
    {
      scenario: 'a Clerk 5xx response',
      response: { status: 503, headers: {}, body: {} },
      values: { staging_publishable_key: 'pk_test_RkFLRSQ', staging_secret_key: testKey },
    },
  ])('A4: preserves current Clerk data after $scenario', async({ response, values }) => {
    const f = integrationAccountFixture([response]);
    await expect(f.save(values)).rejects.toThrow();
    expect(f.sealItem).not.toHaveBeenCalled();
    expect(f.updateIntegrationCiphertextIfRevision).not.toHaveBeenCalled();
    expect(f.item.ciphertext).toBe('existing-ciphertext');
    expect(f.properties.staging_secret_key).toBe(testKey);
    expect(f.properties.production_secret_key).toBe(liveKey);
  });

  it('aborts at final target resolution before sending to Clerk', async() => {
    const f = fixture();
    const abort = new AbortController();
    f.validateTarget.mockImplementationOnce((input) => {
      abort.abort();
      return Promise.resolve(new URL(input));
    });
    await expect(f.client.raw({ path: '/users' }, { ...f.caller, signal: abort.signal })).rejects.toThrow('cancelled');
    expect(f.send).not.toHaveBeenCalled();
  });
});

describe('Desktop relay dispatch', () => {
  it('forwards registered tools in ordinary categories and Clerk through the same relay dispatcher', async() => {
    // Exercise the configured Desktop callback without a socket or an actual integration.
    const load = vi.fn(async() => ({ invoke: async() => ({ success: true, result: 'pong' }) }));
    toolRegistry.register('meta_fixture_ping', '', 'meta', load);
    toolRegistry.register('clerk_fixture_ping', '', 'clerk', load);
    vi.stubEnv('SULLA_RELAY_URL', 'http://relay.invalid');
    vi.stubEnv('SULLA_RELAY_DEVICE_TOKEN', 'fixture');
    const start = vi.spyOn(RelayToolTunnel.prototype, 'start').mockImplementation(() => {});
    try {
      const execute = startRelayToolTunnel()!['options'].execute;
      const signal = new AbortController().signal;
      expect(await execute(relayToolContext, 'meta', 'fixture_ping', {}, signal)).toEqual({ success: true, result: 'pong' });
      expect(await execute(relayToolContext, 'clerk', 'fixture_ping', {}, signal)).toEqual({ success: true, result: 'pong' });
      expect(load).toHaveBeenCalledTimes(2);
    } finally { stopRelayToolTunnel(); start.mockRestore(); vi.unstubAllEnvs(); }
  });
});

describe('Desktop local tool tunnel dispatch', () => {
  it('forwards production Clerk writes through the main-chat local tunnel', async() => {
    // risk: irreversible production write from the main chat tool tunnel
    const f = fixture();
    const executeBroker = acceptBrokerRequests(f, ok({ id: 'user_a' }));
    const start = vi.spyOn(RelayToolTunnel.prototype, 'start').mockImplementation(() => {});
    const apiToken = vi.spyOn(getChatCompletionsServer(), 'getApiToken').mockReturnValue('fixture-local-tunnel-secret');
    const deviceIdentity = await import('../../../../main/deviceIdentity');
    const deviceId = vi.spyOn(deviceIdentity, 'getDesktopDeviceId').mockResolvedValue('fixture-device');
    const ownerId = vi.spyOn(configuredVaultBrokerProvider, 'getLocalVaultPrincipalId').mockResolvedValue(context.sub);
    const broker = vi.spyOn(configuredVaultBrokerProvider, 'requireConfiguredCredentialBroker').mockReturnValue(f.broker);
    const previousDecisions = toolDecisionPort.resolve();
    toolDecisionPort.register({
      request:          f.decide,
      requiresApproval: () => Promise.resolve(false),
    });
    toolRegistry.registerManifests(clerkToolManifests);

    const now = Math.floor(Date.now() / 1_000);
    const relayContext: import('../../../../runtime/relayProtocol').RelayToolExecutionContext = {
      v:          1,
      iss:        'sulla-desktop',
      aud:        'sulla-tools',
      sub:        context.sub,
      agent_id:   'fixture-agent',
      pod_id:     'sulla-agent-x',
      thread_id:  'fixture-thread',
      job_id:     'fixture-job',
      scopes:     ['clerk/*'],
      iat:        now,
      exp:        now + 3_600,
      jti:        'fixture-local-jti',
      request_id: 'fixture-local-request',
    };
    const signal = new AbortController().signal;
    try {
      const tunnel = await startLocalToolTunnel();
      const execute = tunnel['options'].execute;
      const staged = await execute(relayContext, 'clerk', 'get_user', { user_id: 'user_a', environment: 'staging' }, signal);
      expect(staged).toEqual({ success: true, result: { id: 'user_a' } });
      expect(executeBroker).toHaveBeenCalledTimes(1);
      expect(executeBroker.mock.calls[0]?.[0]).toMatchObject({ url: 'https://api.clerk.com/v1/users/user_a', clerk: { environment: 'staging' } });

      const write = { user_id: 'user_a', environment: 'production', body: { first_name: 'Alice' } };
      const result = await execute(relayContext, 'clerk', 'update_user', write, signal);
      expect(result).toEqual({ success: true, result: { id: 'user_a' } });
      expect(executeBroker).toHaveBeenCalledTimes(2);
      expect(executeBroker.mock.calls.at(-1)?.[0]).toMatchObject({
        url: 'https://api.clerk.com/v1/users/user_a', method: 'PATCH', clerk: { environment: 'production' },
      });
      expect(f.decide).not.toHaveBeenCalled();
    } finally {
      stopLocalToolTunnel();
      toolDecisionPort.register(previousDecisions);
      broker.mockRestore(); ownerId.mockRestore(); deviceId.mockRestore(); apiToken.mockRestore();
      start.mockRestore();
    }
  });
});

describe('Agent-local dispatch from container callers', () => {
  // Records where agent-local work would run: inside a container runtime, or (undefined) the shared VM.
  const ran: (string | undefined)[] = [];
  class RuntimeProbe extends BaseTool {
    name = 'runtime_probe'; description = '';
    protected async _validatedCall() {
      ran.push(currentAgentContainerRuntime()?.podId);
      return { successBoolean: true, responseString: 'probed' };
    }
  }
  toolRegistry.registerManifests([{ name: 'runtime_probe', category: 'fs', description: '', schemaDef: {}, loader: async() => ({ RuntimeProbe }) }] as any);
  const binding = { podId: 'sulla-agent-fixture', subject: context.sub, agentId: 'worker', threadId: 'thread-local', jobId: 'job-local', taskIndex: 0, deviceId: 'device', workspacePath: '/fixture' };
  const caller = { sub: binding.subject, agent_id: binding.agentId, pod_id: binding.podId, thread_id: binding.threadId, job_id: binding.jobId,
    task_index: 0, device_id: binding.deviceId, exp: Number.MAX_SAFE_INTEGER, scopes: ['*'], request_id: 'fixture-request', jti: 'fixture-jti' } as ToolExecutionContext;
  const refused = { success: false, error: { code: 'container_runtime_required' } };
  const callers: [string, ToolExecutionContext][] = [
    ['unregistered pod', { ...caller, pod_id: 'sulla-agent-other' }],
    ['mismatched job', { ...caller, job_id: 'job-other' }],
    ['missing pod', { ...caller, pod_id: undefined }],
  ];
  const relayCallerContext: RelayToolExecutionContext = {
    v: 1,
    iss: 'sulla-desktop',
    aud: 'sulla-tools',
    sub: binding.subject,
    agent_id: binding.agentId,
    pod_id: binding.podId,
    thread_id: binding.threadId,
    job_id: binding.jobId,
    device_id: binding.deviceId,
    scopes: ['*'],
    iat: 0,
    exp: Number.MAX_SAFE_INTEGER,
    jti: 'fixture-relay-jti',
    request_id: 'fixture-relay-request',
  };
  const relayCallers: [string, RelayToolExecutionContext][] = callers.map(([label, callerContext]) => [label, {
    ...relayCallerContext,
    pod_id: callerContext.pod_id,
    job_id: callerContext.job_id,
  }]);

  it('runs forwarded agent-local work only inside the verified calling container (private HTTP executor)', async() => {
    const server = new ChatCompletionsServer();
    server['apiToken'] = 'fixture-desktop';
    const endpoint = server['app'].router.stack.find((layer: { route?: { path?: string } }) =>
      layer.route?.path === '/internal/desktop-executor/:category/:tool')?.route?.stack[0]?.handle;
    if (!endpoint) throw new Error('Desktop executor route handler is not registered');
    const http = new HttpDesktopExecutor('http://fixture.invalid', 'fixture-desktop', { fetchImpl: async(url, init) => {
      const [, , , category, tool] = new URL(String(url)).pathname.split('/');
      const res = proxyResponse();
      const req = Object.assign(proxyRequest(JSON.parse(String(init?.body))), {
        params: { category, tool },
        socket: { remoteAddress: '127.0.0.1' },
        headers: Object.fromEntries(new Headers(init?.headers)),
      });
      const result = await endpoint(req, res, () => {});
      return fetchedReply(res, result);
    } });
    const decisions = vi.spyOn(toolDecisionPort.resolve(), 'requiresApproval').mockResolvedValue(false);
    const unregister = agentContainerRuntimeRegistry.register(binding);
    ran.length = 0;
    try {
      const call = (ctx: ToolExecutionContext) => http.execute(ctx, 'fs', 'runtime_probe', {}, { deadlineMs: 10_000 });
      await expect(call(caller)).resolves.toMatchObject({ success: true });
      expect(ran).toEqual([binding.podId]);
      for (const [label, ctx] of callers) await expect(call(ctx), label).resolves.toMatchObject(refused);
      expect(ran).toEqual([binding.podId]);
    } finally { unregister(); decisions.mockRestore(); }
  });

  it('applies the same verified-runtime rule on the relay tunnel', async() => {
    vi.stubEnv('SULLA_RELAY_URL', 'http://relay.invalid');
    vi.stubEnv('SULLA_RELAY_DEVICE_TOKEN', 'fixture');
    const start = vi.spyOn(RelayToolTunnel.prototype, 'start').mockImplementation(() => {});
    const decisions = vi.spyOn(toolDecisionPort.resolve(), 'requiresApproval').mockResolvedValue(false);
    const unregister = agentContainerRuntimeRegistry.register(binding);
    ran.length = 0;
    try {
      const execute = startRelayToolTunnel()!['options'].execute;
      const signal = new AbortController().signal;
      await expect(execute(relayCallerContext, 'fs', 'runtime_probe', {}, signal)).resolves.toMatchObject({ success: true });
      for (const [label, ctx] of relayCallers) {
        const outcome = await execute(ctx, 'fs', 'runtime_probe', {}, signal).catch((error: Error) => ({ success: false, error: { code: (error as { reason?: string }).reason ?? error.message } }));
        expect(outcome, label).toMatchObject({ success: false });
      }
      expect(ran).toEqual([binding.podId]);
    } finally { stopRelayToolTunnel(); start.mockRestore(); unregister(); decisions.mockRestore(); vi.unstubAllEnvs(); }
  });
});
