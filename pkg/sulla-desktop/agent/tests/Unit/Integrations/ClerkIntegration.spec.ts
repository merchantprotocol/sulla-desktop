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

import { LocalVaultBrokerClientSupport } from '../../../../vault-broker/LocalVaultBrokerClientSupport';
import { BrokerCredentialFields } from '../../../../../../services/sulla-vault/src/localAuthority/BrokerCredentialFields';
import { BrokerExecutionService } from '../../../../../../services/sulla-vault/src/localAuthority/BrokerExecutionService';
import { BrokerRequestPreparer } from '../../../../../../services/sulla-vault/src/localAuthority/BrokerRequestPreparer';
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
import { agentContainerRuntimeRegistry } from '../../../services/AgentContainerRuntimeRegistry';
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
import { ClerkApprovalFingerprint } from '../../../integrations/clerk/ClerkApprovalFingerprint';
import { clerkEndpoints } from '../../../integrations/clerk/ClerkEndpoints';
import { ClerkWorker } from '../../../tools/clerk/ClerkWorker';
import { clerkToolManifests } from '../../../tools/clerk/manifests';
import { ToolApprovalGate } from '../../../tools/ToolApprovalGate';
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
    _responseType?: string, _secrets?: string[], _generation?: number, _redactResponseBody?: boolean,
    _maxRequestBytes?: number, _maxResponseBytes?: number, _operation?: string, _integrationId?: string,
    _timeline?: unknown, _signal?: AbortSignal, _allowPreTlsRetries?: boolean,
  ): Promise<BrokerExecuteResponse> => Promise.resolve(ok()));
  const validateTarget = vi.fn((input: string) => Promise.resolve(new URL(input)));
  const wait = vi.fn((_ms: number, _signal?: AbortSignal) => Promise.resolve());
  const pendingApprovals = new Map<string, number>();
  const pendingClerkApprovals = new Map<string, { digest: string; expiresAt: number }>();
  const approvals = new Map<string, { digest: string; expiresAt: number; clerkOperationId?: string }>();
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
    config:                { approvalServiceId: 'approval-service', approvalServiceToken: 'fixture-approval-token' },
    pendingApprovals,
    pendingClerkApprovals,
    approvals,
    requireBrokerIdentity: vi.fn(),
  } as unknown as LocalAuthorityHost;
  hostParts.brokerAudit = new BrokerAuditRecorder(host);
  const brokerExecution = new BrokerExecutionService(host, () => mockNow);
  const authority = new ClerkAuthority(host, wait, () => mockNow);
  const requests: BrokerExecuteRequest[] = [];
  const broker = new LocalVaultBrokerClient('https://127.0.0.1', { serviceId: 'fixture', serviceToken: 'fake-token' }, async(_input, init) => {
    const request = JSON.parse(String(init?.body)) as BrokerExecuteRequest;
    requests.push(request);
    try {
      return Response.json(await authority.execute(request, init?.signal ?? undefined));
    } catch (error) {
      if (!(error instanceof LocalVaultError)) throw error;
      return Response.json({
        error:   error.code,
        message: error.code === 'approval_required' ? 'Owner approval is required' : error.message,
        ...(error.code === 'approval_required' ? { operationId: error.message } : {}),
        ...(error.code === 'approval_required' && error.approvalContext ? { approvalContext: error.approvalContext } : {}),
      }, { status: error.status });
    }
  });
  let settle!: (outcome: DecisionOutcome) => void;
  const result = new Promise<DecisionOutcome>(resolve => { settle = resolve });
  const decisionRecords = new Map<string, DecisionRecord>();
  const decide = vi.fn((input: any, timeout: number, _signal?: AbortSignal) => {
    const now = Date.now();
    const record = { ...input, id: 'test-decision', status: 'pending', attention: 'active', createdAt: now,
      expiresAt: now + timeout, relatedConversationIds: [] } as DecisionRecord;
    decisionRecords.set(String(input.payload?.clerkOperationId), record);
    return Promise.resolve({ record, result });
  });
  const findApprovalForPayload = vi.fn((key: string, value: string) => Promise.resolve(
    [...decisionRecords.values()].find(record => record.payload?.[key] === value),
  ));
  const authorize = vi.fn((operationId: string) => Promise.resolve(
    brokerExecution.approve('approval-service', 'fixture-approval-token', operationId).approvalId,
  ));
  const client = new ClerkClient({ broker, decisions: { request: decide, findApprovalForPayload }, authorize, context: contextPort ?? (() => Promise.resolve(context)) });
  const caller = { execution: context, conversationId: 'test-thread', channel: 'test-chat' };
  return {
    authority,
    brokerExecution,
    broker,
    host,
    client,
    caller,
    decide,
    decisionRecords,
    authorize,
    settle: (status: DecisionOutcome['status']) => {
      const latest = [...decisionRecords.entries()].at(-1);
      if (latest) {
        const [operationId, record] = latest;
        decisionRecords.set(operationId, { ...record, status, ...(status === 'expired' ? { expiresAt: Date.now() - 1 } : {}) });
      }
      settle({ status, answers: [] });
    },
    settleOperation: (operationId: string, status: DecisionOutcome['status']) => {
      const record = decisionRecords.get(operationId);
      if (record) decisionRecords.set(operationId, { ...record, status, ...(status === 'expired' ? { expiresAt: Date.now() - 1 } : {}) });
    },
    properties,
    requests,
    send,
    validateTarget,
    item,
    wait,
    auditRows,
  };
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
  if (endpoint.method === 'DELETE' || endpoint.path.endsWith('/revoke')) input.confirm = true;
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
  it.each(Object.entries(clerkEndpoints).filter(([, endpoint]) => endpoint.method !== 'GET'))('E2: requires approval before every production named write: %s', async(name, endpoint) => {
    const f = fixture();
    const result = await f.client.named(name, namedWriteInput(endpoint), f.caller) as { status: string; operationId: string };
    expect(result.status).toBe('approval_pending');
    expect(result.operationId).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(f.decide).toHaveBeenCalledTimes(1);
    expect(f.send).not.toHaveBeenCalled();
  });

  it.each(['POST', 'PUT', 'PATCH', 'DELETE'] as const)('E2: raw production %s waits for approval before send', async(method) => {
    const f = fixture();
    const result = await f.client.raw({
      method, path: '/users/user_a', environment: 'production', confirm: true,
      ...(method === 'DELETE' ? {} : { body: { first_name: 'Alice' } }),
    }, f.caller) as { status: string; operationId: string };
    expect(result.status).toBe('approval_pending');
    expect(f.decide).toHaveBeenCalledTimes(1);
    expect(f.send).not.toHaveBeenCalled();
  });

  it('R2 G8: retains every own JSON field in the durable approval', async() => {
    const f = fixture();
    const body = JSON.parse('{"__proto__":1,"constructor":2,"prototype":3}');
    await f.client.raw({ method: 'PATCH', path: '/users/user_a', environment: 'production', body }, f.caller);
    const [record] = f.decisionRecords.values();
    for (const key of Object.keys(body)) expect(record.title).toContain(`${ key }: "[number]"`);
    expect(f.send).not.toHaveBeenCalled();
  });

  it.each(['production', 'staging'])('R2 G9: refuses unknown query names before persisting an effective live %s write', async(environment) => {
    const f = fixture();
    f.properties.staging_secret_key = liveKey;
    await expect(f.client.raw({
      method: 'PATCH', path: '/users/user_a', environment, query: { opaqueFAKEprivateLabel: 'example' }, body: { name: 'A' },
    }, f.caller)).rejects.toThrow(/query parameters are not supported/i);
    expect(f.decisionRecords.size).toBe(0);
    expect(f.send).not.toHaveBeenCalled();
  });

  it('R2 A2: distinguishes descendants under sensitive metadata without showing their values', async() => {
    const f = fixture();
    for (const key of ['policy', 'limit']) {
      await f.client.raw({
        method:      'PATCH',
        path:        '/users/user_a',
        environment: 'production',
        body:        { private_metadata: { credentials: [{ [key]: 'never-persist-this' }] } },
      }, f.caller);
    }
    const titles = [...f.decisionRecords.values()].map(record => record.title);
    expect(titles[0]).toContain('private_metadata.credentials[0].policy: "[redacted]"');
    expect(titles[1]).toContain('private_metadata.credentials[0].limit: "[redacted]"');
    expect(titles.join('')).not.toContain('never-persist-this');
    expect(f.send).not.toHaveBeenCalled();
  });

  it('R2 A3: scrubs embedded non-held Clerk credentials from labels and previews', async() => {
    const f = fixture();
    await f.client.raw({
      method:      'PATCH',
      path:        '/users/user_a',
      environment: 'production',
      body:        { abcsk_live_NOTHELD: true, first_name: 'abcsk_test_NOTHELD' },
    }, f.caller);
    const [record] = f.decisionRecords.values();
    expect(record.title).toContain('["abc[REDACTED]"]');
    expect(record.title).toContain('first_name: "[redacted]"');
    expect(JSON.stringify(record)).not.toContain('NOTHELD');
    expect(f.send).not.toHaveBeenCalled();
  });

  it('R2 A11: strips embedded non-held credentials from parsed response text and names', async() => {
    const f = fixture();
    f.send.mockResolvedValueOnce(ok({ abcrk_test_NOTHELD: ['abcsk_live_NOTHELD-', 'id=pk_test_NOTHELD+/='] }));
    const result = await f.authority.execute(brokerRequest(f, 'https://api.clerk.com/v1/users/user_a'));
    expect(result.body).toEqual({ 'abc[REDACTED]': ['abc[REDACTED]', 'id=[REDACTED]'] });
  });

  it('R2 A13: creates an invitation card with a bounded redirect URL preview', async() => {
    const f = fixture();
    const redirect = 'https://example.invalid/' + 'section-one/'.repeat(10);
    await f.client.named('create_invitation', { environment: 'production', body: { redirect_url: redirect } }, f.caller);
    const [record] = f.decisionRecords.values();
    expect(record.title).toContain('redirect_url: "[set]"');
    expect(JSON.stringify(record)).not.toContain(redirect);
    expect(f.send).not.toHaveBeenCalled();
  });

  it.each([
    ['desktop-main', undefined, 'main chat'],
    ['test-pod', undefined, 'unknown job'],
    ['desktop-main', 'delegated-7', 'job delegated-7'],
  ] as const)('R2 A7: identifies the trusted approval requester (%s, %s)', async(pod, job, label) => {
    const execution = { ...context, pod_id: pod, job_id: job };
    const f = fixture(() => Promise.resolve(execution));
    await f.client.raw({ method: 'PATCH', path: '/users/user_a', environment: 'production', body: { name: 'A' } }, {
      ...f.caller, execution, binding: { taskIndex: 0, generation: 'session-fixture' },
    });
    const [record] = f.decisionRecords.values();
    expect(record.title).toContain(`(${ label }, thread `);
    expect(f.send).not.toHaveBeenCalled();
  });

  it('E2: production reads and staging writes remain ungated', async() => {
    const f = fixture();
    await f.client.named('get_user', { user_id: 'user_a', environment: 'production' }, f.caller);
    await f.client.raw({ method: 'PATCH', path: '/users/user_a', environment: 'staging', body: { first_name: 'Alice' } }, f.caller);
    expect(f.decide).not.toHaveBeenCalled();
    expect(f.send).toHaveBeenCalledTimes(2);
  });

  it('E-A2/E-G1: the persisted approval shows every full-path field', async() => {
    const f = fixture();
    const pending = await f.client.raw({
      path: '/users/user_a',
      method: 'PATCH',
      environment: 'production',
      body: {
        first_name: 'Alice',
        public_metadata: { plan: 'pro' },
        'public_metadata.plan': 'colliding top-level field',
        emails: [],
        empty_object: {},
        deleted_at: null,
        password: 'never-show-password',
        access_token: 'never-show-token',
        verification_code: 'never-show-code',
      },
    }, f.caller) as { status: string };
    expect(pending.status).toBe('approval_pending');
    const record = [...f.decisionRecords.values()][0];
    const title = record.title;
    expect(record).toMatchObject({ status: 'pending', kind: 'approval', toolName: 'clerk' });
    expect(title).toContain('test-agent');
    expect(title).toContain('test-job');
    expect(title).toContain('test-thread');
    expect(title).toContain('production');
    expect(title).toContain('ins_live');
    expect(title).toContain('PATCH');
    expect(title).toContain('/v1/users/user_a');
    expect(title).toContain('first_name: "Alice"');
    expect(title).toContain('public_metadata.plan: "[set]"');
    expect(title).toContain('["public_metadata\\u{2e}plan"]: "[set]"');
    expect(title).toContain('emails: "[empty array]"');
    expect(title).toContain('empty_object: "[empty object]"');
    expect(title).toContain('deleted_at: null');
    expect(title).toContain('password: "[redacted]"');
    expect(title).toContain('access_token: "[redacted]"');
    expect(title).toContain('verification_code: "[redacted]"');
    expect(title).not.toContain('never-show');
  });

  it('E-A3: long escaped organization names fall back to [set] while short names stay verbatim', async() => {
    const f = fixture();
    const longName = `${ 'org '.repeat(19) }&,`;

    const longPending = await f.client.named('create_organization', {
      environment: 'production',
      body: { name: longName },
    }, f.caller) as { status: string };
    expect(longPending.status).toBe('approval_pending');
    expect([...f.decisionRecords.values()][0].title).toContain('name: "[set]"');

    const shortPending = await f.client.named('create_organization', {
      environment: 'production',
      body: { name: 'Safe Org' },
    }, f.caller) as { status: string };
    expect(shortPending.status).toBe('approval_pending');
    expect([...f.decisionRecords.values()][1].title).toContain('name: "Safe Org"');
  });

  it('E-A3/E-G2: the persisted approval safely previews values and escapes untrusted labels and values', async() => {
    const f = fixture();
    const heldCredential = testKey;
    const jwt = 'eyJheader_CANARY.eyJpayload_CANARY.eyJsignature_CANARY';
    const directionLabel = 'direction\u202e,name';
    const pending = await f.client.raw({
      path: '/users/user_a',
      method: 'PATCH',
      environment: 'production',
      body: {
        first_name: 'A, role=admin\u202e',
        email_address: ['safe@example.invalid'],
        name: `Bearer ${ heldCredential }`,
        public_metadata: { plan: 'secret-plan-canary', authorization: `Bearer ${ jwt }` },
        emails: [{ 'address,tag': 'unknown-nested-canary' }],
        custom_label: 'unknown-private-canary',
        [heldCredential]: 'unknown-label-canary',
        [directionLabel]: 'unknown-value-canary',
      },
    }, f.caller) as { status: string };
    expect(pending.status).toBe('approval_pending');
    const record = [...f.decisionRecords.values()][0];
    const title = record.title;
    expect(title).toContain('first_name: "A\\u{2c} role\\u{3d}admin\\u{202e}"');
    expect(title).toContain('email_address[0]: "safe@example.invalid"');
    expect(title).toContain('name: "[redacted]"');
    expect(title).toContain('public_metadata.plan: "[set]"');
    expect(title).toContain('public_metadata.authorization: "[redacted]"');
    expect(title).toContain('emails[0]["address\\u{2c}tag"]: "[set]"');
    expect(title).toContain('custom_label: "[set]"');
    expect(title).toContain('["[REDACTED]"]: "[set]"');
    expect(title).toContain('["direction\\u{202e}\\u{2c}name"]: "[set]"');
    expect(JSON.stringify(record)).not.toContain(heldCredential);
    expect(JSON.stringify(record)).not.toContain(jwt);
    expect(JSON.stringify(record)).not.toContain('secret-plan-canary');
    expect(JSON.stringify(record)).not.toContain('unknown-private-canary');
    expect(JSON.stringify(record)).not.toContain('unknown-nested-canary');
    expect(JSON.stringify(record)).not.toContain('unknown-label-canary');
    expect(JSON.stringify(record)).not.toContain('unknown-value-canary');
    expect(JSON.stringify(record)).not.toContain('\u202e');
  });

  it('E-A3: refuses a malformed approval summary from the vault before persisting a decision', async() => {
    const f = fixture();
    const { VaultApprovalRequiredError } = await import('../../../../vault-broker');
    const approvalContext: NonNullable<ConstructorParameters<typeof VaultApprovalRequiredError>[3]> = {
      selectedEnvironment: 'production',
      effectiveEnvironment: 'production',
      instanceId: 'ins_live',
      method: 'PATCH',
      path: '/v1/users/user_a',
      query: '',
      options: {},
      requesterAgentId: context.agent_id ?? 'test-agent',
      jobId: context.job_id ?? null,
      threadId: context.thread_id ?? null,
      action: 'clerk_raw_request',
      changes: { first_name: '"Alice, role=admin"' },
    };
    vi.spyOn(f.broker, 'execute').mockRejectedValueOnce(new VaultApprovalRequiredError(
      'synthetic-operation-id', {} as BrokerExecuteRequest, 'Vault approval is required', approvalContext,
    ));

    await expect(f.client.raw({ path: '/users/user_a', method: 'PATCH', environment: 'production', body: { first_name: 'Alice' } }, f.caller))
      .rejects.toThrow('Clerk approval summary could not be verified');
    expect(f.decide).not.toHaveBeenCalled();
    expect(f.decisionRecords.size).toBe(0);
  });

  it('E-A3: refuses an unapproved field value from the vault before persisting a decision', async() => {
    const f = fixture();
    const { VaultApprovalRequiredError } = await import('../../../../vault-broker');
    const approvalContext: NonNullable<ConstructorParameters<typeof VaultApprovalRequiredError>[3]> = {
      selectedEnvironment: 'production',
      effectiveEnvironment: 'production',
      instanceId: 'ins_live',
      method: 'PATCH',
      path: '/v1/users/user_a',
      query: '',
      options: {},
      requesterAgentId: context.agent_id ?? 'test-agent',
      jobId: context.job_id ?? null,
      threadId: context.thread_id ?? null,
      action: 'clerk_raw_request',
      changes: { private_metadata: '"secret-looking-but-unknown"' },
    };
    vi.spyOn(f.broker, 'execute').mockRejectedValueOnce(new VaultApprovalRequiredError(
      'synthetic-operation-id', {} as BrokerExecuteRequest, 'Vault approval is required', approvalContext,
    ));

    await expect(f.client.raw({ path: '/users/user_a', method: 'PATCH', environment: 'production', body: { first_name: 'Alice' } }, f.caller))
      .rejects.toThrow('Clerk approval summary could not be verified');
    expect(f.decide).not.toHaveBeenCalled();
    expect(f.decisionRecords.size).toBe(0);
  });

  it('E-A3: refuses colliding credential-redacted field paths instead of hiding a changed field', async() => {
    const f = fixture();
    await expect(f.client.raw({
      path: '/users/user_a',
      method: 'PATCH',
      environment: 'production',
      body: {
        [testKey]: 'private-value',
        '[REDACTED]': 'another-value',
      },
    }, f.caller)).rejects.toThrow('too large to show on an approval card; split the change');
    expect(f.decisionRecords.size).toBe(0);
    expect(f.send).not.toHaveBeenCalled();
  });

  it('E-A2: refuses an approval summary with more than 40 changed paths before creating a card or sending', async() => {
    const f = fixture();
    const body = Object.fromEntries(Array.from({ length: 41 }, (_value, index) => [`field_${ index }`, `value-${ index }`]));

    await expect(f.client.raw({ path: '/users/user_a', method: 'PATCH', environment: 'production', body }, f.caller))
      .rejects.toThrow('too large to show on an approval card; split the change');
    expect(f.decisionRecords.size).toBe(0);
    expect(f.send).not.toHaveBeenCalled();
  });

  it('E-A2: refuses an approval summary over 4000 characters before creating a card or sending', async() => {
    const f = fixture();
    const body = { ['field-'.repeat(700)]: 'value' };

    await expect(f.client.raw({ path: '/users/user_a', method: 'PATCH', environment: 'production', body }, f.caller))
      .rejects.toThrow('too large to show on an approval card; split the change');
    expect(f.decisionRecords.size).toBe(0);
    expect(f.send).not.toHaveBeenCalled();
  });

  it('E4: approval fingerprints distinguish an absent container binding from task zero', () => {
    const unbound = ClerkApprovalFingerprint.identity(context);
    const boundToZero = ClerkApprovalFingerprint.identity(context, { taskIndex: 0, generation: 'generation-a' });
    expect(unbound).not.toBe(boundToZero);
    expect(boundToZero).not.toBe(ClerkApprovalFingerprint.identity(context, { taskIndex: 1, generation: 'generation-a' }));
    expect(boundToZero).not.toBe(ClerkApprovalFingerprint.identity(context, { taskIndex: 0, generation: 'generation-b' }));
  });

  it('E4: the Vault approval digest binds the forwarded task and session generation', async() => {
    const f = fixture();
    const base = brokerRequest(f, 'https://api.clerk.com/v1/users/user_a', 'PATCH', 'production');
    const input: BrokerExecuteRequest = {
      ...base,
      body: { first_name: 'Alice' },
      clerk: { ...base.clerk!, binding: { taskIndex: 0, generation: 'generation-a' } },
    };
    await expect(f.authority.execute(input)).rejects.toMatchObject({ code: 'approval_required' });
    const operationId = [...f.host.pendingClerkApprovals.keys()][0];
    const approvalId = f.brokerExecution.approve('approval-service', 'fixture-approval-token', operationId).approvalId;

    await expect(f.authority.execute({
      ...input,
      approvalId,
      clerk: { ...input.clerk!, operationId, binding: { taskIndex: 0, generation: 'generation-b' } },
    })).rejects.toMatchObject({ code: 'policy_denied' });
    expect(f.send).not.toHaveBeenCalled();
  });

  it('E4: a changed requester cannot reuse an approved production write', async() => {
    const f = fixture(caller => Promise.resolve(caller.execution as ToolExecutionContext));
    const input = { user_id: 'user_a', environment: 'production', body: { first_name: 'Alice' } };
    const pending = await f.client.named('update_user', input, f.caller) as { operationId: string };
    f.settle('approved');

    const differentRequester = {
      ...f.caller,
      execution: { ...context, agent_id: 'other-agent' } as ToolExecutionContext,
    };
    await expect(f.client.named('update_user', { ...input, operationId: pending.operationId }, differentRequester))
      .rejects.toThrow('not available to this caller');
    expect(f.authorize).not.toHaveBeenCalled();
    expect(f.send).not.toHaveBeenCalled();
  });

  it.each([
    ['/v1/sign_in_tokens', 'sign_in_tokens'],
    ['/v1/actor_tokens/act_a', 'actor_tokens'],
    ['/v1/sessions/sess_a/tokens', 'sessions/*/tokens'],
    ['/v1/sessions/sess_a/tokens/tok_a', 'sessions/*/tokens'],
    ['/v1/instance', 'instance'],
    ['/v1/instance_settings', 'instance'],
    ['/v1/jwt_templates', 'jwt_templates'],
    ['/v1/webhooks', 'webhooks'],
    ['/v1/svix', 'webhooks'],
    ['/v1/oauth_applications', 'oauth_applications'],
    ['/v1/saml_connections', 'saml_connections'],
    ['/v1/testing_tokens', 'testing_tokens'],
    ['/v1//sign_in_tokens/', 'sign_in_tokens'],
    ['/v1/sign_in_tokens%2Fmint', 'sign_in_tokens'],
    ['/v1/%73ign_in_tokens', 'sign_in_tokens'],
    ['/v1/SESSIONS/sess_a/TOKENS/tok_a', 'sessions/*/tokens'],
  ])('E6: Vault refuses blocked endpoint %s before sending', async(path, name) => {
    const f = fixture();
    await expect(f.authority.execute(brokerRequest(f, `https://api.clerk.com${ path }`)))
      .rejects.toThrow(name);
    expect(f.send).not.toHaveBeenCalled();
  });

  it.each([
    '/v1/api_keys',
    '/v1/api_keys/key_fixture/secret',
    '/v1/machines',
    '/v1/machines/machine_fixture/secret_key',
    '/v1/machines/machine_fixture/secret_key/rotate',
    '/v1/m2m_tokens',
    '/v1/users/user_fixture/oauth_access_tokens/google',
    '/v1/sessions/sess_fixture/refresh',
    '/v1/sessions/sess_fixture/refresh/token',
  ])('E-A1: vault refuses credential-capable Clerk route %s for every method and environment', async(path) => {
    for (const environment of ['staging', 'production'] as const) {
      for (const method of ['GET', 'POST', 'PUT', 'PATCH', 'DELETE'] as const) {
        const f = fixture();
        await expect(f.authority.execute(brokerRequest(f, `https://api.clerk.com${ path }`, method, environment)))
          .rejects.toMatchObject({ code: 'invalid_operation' });
        expect(f.send).not.toHaveBeenCalled();
      }
    }
  });

  it('E-A1: redacts credential-shaped response fields recursively and keeps ordinary result fields', async() => {
    const f = fixture();
    f.send.mockResolvedValueOnce(ok({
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
    }));

    const result = await f.authority.execute(brokerRequest(f, 'https://api.clerk.com/v1/users/user_fixture'));

    expect(result.body).toEqual({
      user_id: 'user_fixture',
      secret: '[REDACTED]',
      secret_key: '[REDACTED]',
      token: '[REDACTED]',
      access_token: '[REDACTED]',
      jwt: '[REDACTED]',
      private_key: '[REDACTED]',
      client_secret: '[REDACTED]',
      clientSecret: '[REDACTED]',
      machine_token: '[REDACTED]',
      nested: [{ machine_secret_key: '[REDACTED]', first_name: 'Alice' }],
      token_type: 'Bearer',
      token_count: 2,
    });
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

  it.each([
    ['host-local', { sub: context.sub, agent_id: 'blocked-agent', pod_id: 'vm-pod' }],
    ['forwarded', { sub: context.sub, agent_id: 'blocked-agent', pod_id: 'container-pod', thread_id: 'thread-a', job_id: 'job-a' }],
  ] as const)('E-A6: refuses Clerk metadata for a disallowed %s caller', async(_mode, claims) => {
    const f = integrationAccountFixture([]);
    f.item.agent_policy = { ...policy, agents: ['allowed-agent'] } as any;

    await expect((f.service as any).integrationMetadataForAgent('broker', 'fixture-token', { ...claims, credential_scope: context.credential_scope }, 'clerk', 'default'))
      .rejects.toMatchObject({ code: 'clerk_agent_not_allowed', status: 403 });
  });

  it('E-A6: an allowed caller receives the same safe Clerk metadata as the trusted settings read', async() => {
    const f = integrationAccountFixture([]);
    const claims = { sub: context.sub, agent_id: 'test-agent', pod_id: 'test-pod', credential_scope: context.credential_scope };

    const trusted = await f.service.integrationMetadata('broker', 'fixture-token', 'clerk', 'default');
    const agent = await (f.service as any).integrationMetadataForAgent('broker', 'fixture-token', claims, 'clerk', 'default');

    expect(clerkSettings(agent)).toEqual(clerkSettings(trusted));
    expect(agent.accounts[0]).not.toHaveProperty('allowedAgentIds');
  });

  it('E6: both raw and generic proxy paths name endpoint refusals without sending', async() => {
    const f = fixture();
    await expect(f.client.raw({ path: '/sign_in_tokens', environment: 'production' }, f.caller)).rejects.toThrow('sign_in_tokens');
    await expect(f.client.raw({ path: '/api_keys/key_fixture/secret', environment: 'staging' }, f.caller)).rejects.toThrow('api_keys');
    const proxy = new ClerkApiRoute(() => f.client, (_request, _name, signal) => Promise.resolve({ ...f.caller, signal }),
      new ToolApprovalGate({ request: f.decide, requiresApproval: async() => false }));
    const response = proxyResponse();
    await proxy.handle(proxyRequest({ path: '/machines/machine_fixture/secret_key', method: 'GET', environment: 'staging' }), response);
    expect(response.status).toHaveBeenCalledWith(400);
    expect(response.json).toHaveBeenCalledWith({ success: false, error: expect.stringContaining('machines') });
    expect(f.send).not.toHaveBeenCalled();
  });

  it('E5: production rate limiting sends once and returns an explicit fresh-approval warning', async() => {
    const f = fixture();
    f.send.mockResolvedValueOnce({ status: 429, headers: { 'retry-after': '3' }, body: {} });
    await expect(f.client.raw({ path: '/users', method: 'POST', body: { first_name: 'Alice' }, environment: 'production' }, f.caller))
      .resolves.toMatchObject({ status: 'approval_pending' });
    const operationId = (f.decide.mock.calls[0][0].payload as { clerkOperationId: string }).clerkOperationId;
    f.settleOperation(operationId, 'approved');
    await expect(f.client.raw({ path: '/users', method: 'POST', body: { first_name: 'Alice' }, environment: 'production', operationId }, f.caller))
      .rejects.toMatchObject({ message: expect.stringContaining('a retry needs a new approval'), retryAfter: '3' });
    expect(f.send).toHaveBeenCalledTimes(1);
    expect(f.wait).not.toHaveBeenCalled();
  });

  it('E5: racing retries consume a production approval before one wire send', async() => {
    const f = fixture();
    const input = { user_id: 'user_a', environment: 'production', body: { first_name: 'Alice' } };
    const pending = await f.client.named('update_user', input, f.caller) as { operationId: string };
    f.settleOperation(pending.operationId, 'approved');
    const results = await Promise.allSettled([
      f.client.named('update_user', { ...input, operationId: pending.operationId }, f.caller),
      f.client.named('update_user', { ...input, operationId: pending.operationId }, f.caller),
    ]);
    expect(results.filter(result => result.status === 'fulfilled')).toHaveLength(1);
    expect(f.send).toHaveBeenCalledTimes(1);
  });

  it('E7: the Vault refuses a Clerk call from an agent outside the saved allow list', async() => {
    const f = fixture();
    f.item.agent_policy = { ...policy, agents: ['approved-agent'] };
    await expect(f.client.named('get_user', { user_id: 'user_a' }, f.caller))
      .rejects.toThrow('test-agent is not allowed to use Clerk; SmokeJockey can allow it in Settings → Clerk');
    expect(f.send).not.toHaveBeenCalled();
  });

  it.each(destructive)('G1/G2: requires staging confirmation for %s', async(name, method, path, params) => {
    const f = fixture();
    await expect(f.client.named(name, params, f.caller)).rejects.toThrow('requires confirm: true');
    expect(f.send).not.toHaveBeenCalled();
    await f.client.named(name, { ...params, confirm: true }, f.caller);
    expect(f.send).toHaveBeenCalledTimes(1);
    expect(f.send.mock.calls[0][0].pathname).toBe(`/v1${ path }`);
    expect(f.send.mock.calls[0][1]).toBe(method);
    expect(f.decide).not.toHaveBeenCalled();
  });

  it.each([
    ['revoke_organization_invitation', { organization_id: 'org_a', invitation_id: 'inv_a', confirm: true }, {}],
    ['revoke_session', { session_id: 'sess_a', confirm: true }, {}],
    ['revoke_organization_invitation', { organization_id: 'org_a', invitation_id: 'inv_a', confirm: true, body: { requesting_user_id: 'user_a' } }, { requesting_user_id: 'user_a' }],
    ['revoke_session', { session_id: 'sess_a', confirm: true, body: { reset_client_trust: true } }, { reset_client_trust: true }],
    ['revoke_invitation', { invitation_id: 'inv_a', confirm: true }, undefined],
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
    await f.client.raw({ method: 'POST', path: '/organizations/org_a/invitations/inv_a/revoke', confirm: true }, f.caller);
    expect(f.send).toHaveBeenCalledTimes(1);
    expect(f.send.mock.calls[0][3]).toEqual({});
  });

  it.each(['true', 'yes', 1, [], {}, false])('G6: rejects non-boolean confirmation %j through the real BaseTool parser', async(confirm) => {
    const f = fixture();
    const worker = new ClerkWorker(() => f.client);
    worker.name = 'clerk_delete_user';
    worker.description = 'Delete a user';
    worker.schemaDef = clerkToolManifests.find(m => m.name === worker.name)!.schemaDef;
    worker.executionContext = context;
    const saved = toolDecisionPort.resolve();
    toolDecisionPort.register({ request: f.decide, requiresApproval: () => Promise.resolve(false) });
    try {
      const result = await worker.call({ user_id: 'user_a', environment: 'production', confirm });
      expect(result.success).toBe(false);
      expect(result.result).toContain('requires confirm: true');
      expect(f.decide).not.toHaveBeenCalled();
      expect(f.send).not.toHaveBeenCalled();
    } finally { toolDecisionPort.register(saved) }
  });

  it.each([
    ['production', liveKey],
    ['production', testKey],
    ['staging', liveKey],
  ])('G3/G7: requires separate approval for %s with either production signal (%s)', async(environment, key) => {
    const f = fixture();
    f.properties[environment === 'staging' ? 'staging_secret_key' : 'production_secret_key'] = key;
    if (environment === 'staging' && key === liveKey) f.properties.staging_instance_id = 'ins_live';
    const input = { user_id: 'user_a', environment, confirm: true };
    const pending = await f.client.named('delete_user', input, f.caller) as { status: 'approval_pending'; operationId: string };
    expect(pending).toMatchObject({ status: 'approval_pending', operationId: expect.stringMatching(/^[A-Za-z0-9_-]{43}$/) });
    const expectedInstance = environment === 'staging' && key === liveKey ? 'ins_live' : environment === 'production' ? 'ins_live' : 'ins_stage';
    expect(f.decide).toHaveBeenCalledWith(expect.objectContaining({
      title: expect.stringContaining(`Allow Clerk ${ environment } change (effective production, instance ${ expectedInstance }) requested by agent test-agent (job test-job, thread test-thread): clerk_delete_user; DELETE /v1/users/user_a`),
    }), 10 * 60_000);
    expect(f.decide.mock.calls[0][0].title).not.toContain(key);
    const pendingAttempt = f.host.pendingClerkApprovals.get(pending.operationId);
    expect(pendingAttempt).toMatchObject({ expiresAt: mockNow + 10 * 60_000 });
    expect(pendingAttempt?.digest).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(pendingAttempt?.digest).not.toBe(pending.operationId);
    expect(f.host.pendingApprovals.size).toBe(0);
    expect(f.send).not.toHaveBeenCalled();

    // A request without the opaque attempt ID creates a fresh decision, never resumes the old one.
    f.settleOperation(pending.operationId, 'approved');
    const fresh = await f.client.named('delete_user', input, f.caller) as { status: 'approval_pending'; operationId: string };
    expect(fresh.status).toBe('approval_pending');
    expect(fresh.operationId).not.toBe(pending.operationId);
    expect(f.decide).toHaveBeenCalledTimes(2);
    expect(f.authorize).not.toHaveBeenCalled();
    expect(f.send).not.toHaveBeenCalled();

    await f.client.named('delete_user', { ...input, operationId: pending.operationId }, f.caller);
    expect(f.send).toHaveBeenCalledTimes(1);
    expect(f.send.mock.calls[0][2].authorization).toBe(`Bearer ${ key }`);
    const approved = f.requests.at(-1)!;
    await expect(f.authority.execute(approved)).rejects.toThrow('already used');
    expect(f.send).toHaveBeenCalledTimes(1);
    const afterConsumed = await f.client.named('delete_user', input, f.caller) as { status: 'approval_pending'; operationId: string };
    expect(afterConsumed.operationId).not.toBe(pending.operationId);
    expect(afterConsumed.operationId).not.toBe(fresh.operationId);
    expect(f.decide).toHaveBeenCalledTimes(3);
  });

  it('keeps generic approval at two minutes while a Clerk attempt and its grant share one ten-minute window', async() => {
    const f = fixture();
    const input = { path: '/users/user_a', method: 'DELETE', environment: 'production', confirm: true };
    const pending = await f.client.raw(input, f.caller) as { status: 'approval_pending'; operationId: string };
    expect(f.host.pendingClerkApprovals.get(pending.operationId)?.expiresAt).toBe(mockNow + 10 * 60_000);

    f.settleOperation(pending.operationId, 'approved');
    const approvalId = await f.authorize(pending.operationId);
    expect(f.host.pendingClerkApprovals.has(pending.operationId)).toBe(false);
    expect(f.host.approvals.get(approvalId)).toMatchObject({
      clerkOperationId: pending.operationId,
      expiresAt: mockNow + 10 * 60_000,
    });

    f.host.pendingApprovals.set('generic-approval-digest', mockNow + 2 * 60_000);
    const genericGrant = f.brokerExecution.approve('approval-service', 'fixture-approval-token', 'generic-approval-digest');
    expect(genericGrant.expiresAt).toBe(mockNow + 2 * 60_000);
    expect(f.host.approvals.get(genericGrant.approvalId)).toMatchObject({
      digest: 'generic-approval-digest', expiresAt: mockNow + 2 * 60_000,
    });
    expect(f.host.approvals.get(genericGrant.approvalId)).not.toHaveProperty('clerkOperationId');
  });

  it('caps a Clerk grant at the original attempt expiry when approved late', async() => {
    const f = fixture();
    const input = { path: '/users/user_a', method: 'DELETE', environment: 'production', confirm: true };
    const pending = await f.client.raw(input, f.caller) as { status: 'approval_pending'; operationId: string };
    const attemptExpiry = f.host.pendingClerkApprovals.get(pending.operationId)!.expiresAt;
    const late = new BrokerExecutionService(f.host, () => mockNow + 9 * 60_000);
    const grant = late.approve('approval-service', 'fixture-approval-token', pending.operationId);
    expect(grant.expiresAt).toBe(attemptExpiry);
    expect(f.host.approvals.get(grant.approvalId)?.expiresAt).toBe(attemptExpiry);
  });

  it('does not let an approved Clerk attempt grant its authorization to a fresh identical attempt', async() => {
    const f = fixture();
    const input = { path: '/users/user_a', method: 'DELETE', environment: 'production', confirm: true };
    const first = await f.client.raw(input, f.caller) as { status: 'approval_pending'; operationId: string };
    f.settleOperation(first.operationId, 'approved');
    const staleApprovalId = await f.authorize(first.operationId);

    const second = await f.client.raw(input, f.caller) as { status: 'approval_pending'; operationId: string };
    expect(second.operationId).not.toBe(first.operationId);
    const secondRequest = f.requests.at(-1)!;
    await expect(f.authority.execute({
      ...secondRequest,
      approvalId: staleApprovalId,
      clerk: { ...secondRequest.clerk, operationId: second.operationId },
    })).rejects.toMatchObject({ code: 'policy_denied' });
    expect(f.send).not.toHaveBeenCalled();

    f.settleOperation(second.operationId, 'approved');
    await f.client.raw({ ...input, operationId: second.operationId }, f.caller);
    expect(f.send).toHaveBeenCalledTimes(1);
    await expect(f.authority.execute(f.requests.at(-1)!)).rejects.toThrow('already used');
    expect(f.send).toHaveBeenCalledTimes(1);
  });

  it.each(['denied', 'expired'] as const)('G4: nothing sent when approval is %s', async(status) => {
    const f = fixture();
    const input = { path: '/sessions/sess_a/revoke', method: 'POST', environment: 'production', confirm: true };
    const pending = await f.client.raw(input, f.caller) as { status: 'approval_pending'; operationId: string };
    expect(pending.status).toBe('approval_pending');
    expect(f.send).not.toHaveBeenCalled();
    f.settle(status);
    await expect(f.client.raw({ ...input, operationId: pending.operationId }, f.caller)).rejects.toThrow(status);
    expect(f.authorize).not.toHaveBeenCalled();
    expect(f.send).not.toHaveBeenCalled();
    const fresh = await f.client.raw(input, f.caller) as { status: 'approval_pending'; operationId: string };
    expect(fresh.operationId).not.toBe(pending.operationId);
    expect(f.decide).toHaveBeenCalledTimes(2);
  });

  it('G4: pending approval retries remain pending without authorizing or sending', async() => {
    const f = fixture();
    const input = { path: '/sessions/sess_a/revoke', method: 'POST', environment: 'production', confirm: true };
    const pending = await f.client.raw(input, f.caller) as { status: 'approval_pending'; operationId: string };
    expect(await f.client.raw({ ...input, operationId: pending.operationId }, f.caller)).toEqual(pending);
    expect(f.authorize).not.toHaveBeenCalled();
    expect(f.send).not.toHaveBeenCalled();
  });

  it('G4: does not auto-execute when a cancelled request later gets approval', async() => {
    const f = fixture();
    const abort = new AbortController();
    const input = { path: '/invitations/inv_a/revoke', method: 'POST', environment: 'production', confirm: true };
    const pending = await f.client.raw(input, { ...f.caller, signal: abort.signal }) as { status: 'approval_pending'; operationId: string };
    expect(pending.status).toBe('approval_pending');
    expect(f.send).not.toHaveBeenCalled();
    abort.abort();
    f.settle('approved');
    await expect(f.client.raw({ ...input, operationId: pending.operationId }, { ...f.caller, signal: abort.signal })).rejects.toThrow('cancelled');
    expect(f.authorize).not.toHaveBeenCalled();
    expect(f.send).not.toHaveBeenCalled();
  });

  it('aborts the active upstream request when a Clerk raw-call caller disconnects', async() => {
    const f = fixture();
    await f.client.raw({ path: '/users/user_a' }, f.caller);
    let reachWire!: (signal: AbortSignal) => void;
    const wireStarted = new Promise<AbortSignal>(resolve => { reachWire = resolve });
    f.send.mockImplementationOnce((_url, _method, _headers, _body, _responseType, _secrets, _generation, _redact, _maxRequestBytes, _maxResponseBytes, _operation, _integrationId, _timeline, signal) =>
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

  it('revalidates the live authorization context before an explicit approved retry', async() => {
    const signedContext = {
      ...context, pod_id: 'pod-a', request_id: 'proxy-request-a', jti: 'signed-jti-a',
      scopes: ['clerk/delete_user'],
    } as ToolExecutionContext;
    const refreshed = vi.fn()
      .mockResolvedValueOnce(signedContext)
      .mockResolvedValueOnce(signedContext)
      .mockRejectedValueOnce(new ClerkError(403, 'The Clerk tool session is invalid or expired.'));
    const f = fixture(() => refreshed());
    const input = { user_id: 'user_a', environment: 'production', confirm: true };
    const pending = await f.client.named('delete_user', input, {
      ...f.caller, execution: signedContext, toolName: 'clerk_delete_user',
    }) as { status: 'approval_pending'; operationId: string };
    f.settle('approved');
    await expect(f.client.named('delete_user', { ...input, operationId: pending.operationId }, {
      ...f.caller, execution: signedContext, toolName: 'clerk_delete_user',
    })).rejects.toThrow('authorization expired, was revoked, or changed');
    expect(refreshed).toHaveBeenCalledTimes(3);
    expect(f.authorize).toHaveBeenCalledTimes(1);
    expect(f.send).not.toHaveBeenCalled();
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
      expect(worker.bindClerkCaller).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
        conversationId: threadId,
        channel: 'verified-channel',
      }));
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

  it.each(['host-local', 'container'])('projected %s MCP handler enforces host-only Clerk before dispatch and after approval', async(mode) => {
    const host = new MCPServerHost();
    const name = 'clerk_get_user';
    const state = { metadata: { agentId: context.agent_id, threadId: context.thread_id, allowedToolNames: [name] } } as BaseThreadState;
    const binding = mode === 'container' ? {
      podId: 'test-pod', subject: context.sub, agentId: context.agent_id, threadId: context.thread_id,
      jobId: 'job', deviceId: 'device', workspacePath: '/fixture',
    } : undefined;
    host['port'] = 1;
    const { id } = host.registerSession(state, 60_000, binding);
    if (binding) {
      const issuer = new ContainerSessionLeases(binding, host, [name], 'fixture', deriveCapabilitySigningKey('fixture'),
        60_000, { replace: async() => {}, remove: async() => {} });
      issuer.issue(id);
    }
    const session = host.getToolSession(id)!;
    toolRegistry.registerManifests(clerkToolManifests);
    const handler = (host as any).buildMcpServer(session)._registeredTools.sulla_tool.handler;
    const f = fixture();
    const broker = vi.spyOn(configuredVaultBrokerProvider, 'requireConfiguredCredentialBroker').mockReturnValue(f.broker);
    const issue = vi.spyOn(configuredVaultBrokerProvider, 'issueLocalBrokerContext').mockResolvedValue({ ...context, pod_id: 'desktop-main' });
    const saved = toolDecisionPort.resolve();
    let needsApproval = false;
    toolDecisionPort.register({ request: f.decide, requiresApproval: async() => needsApproval });
    const invoke = () => handler({ tool: name, args: { user_id: 'user_a' } }, { signal: new AbortController().signal });
    try {
      if (binding) {
        const denied = await invoke();
        expect(denied.isError).toBe(true);
        expect(denied.content[0].text).toBe("Clerk isn't available to restricted-tool agents in containers; use the main chat or an agent with normal tools");
        expect(broker).not.toHaveBeenCalled();
        expect(issue).not.toHaveBeenCalled();
        expect(f.send).not.toHaveBeenCalled();
        return;
      }
      expect((await invoke()).isError).toBe(false);
      expect(f.send).toHaveBeenCalledTimes(1);
      expect(issue).toHaveBeenCalledWith(expect.objectContaining({
        agentId: context.agent_id, threadId: context.thread_id, podId: 'desktop-main', signal: expect.anything(),
      }));
      needsApproval = true;
      const waiting = invoke();
      await vi.waitFor(() => expect(f.decide).toHaveBeenCalledTimes(1));
      host.revokeSession(id);
      f.settle('approved');
      expect((await waiting).isError).toBe(true);
      expect((await invoke()).isError).toBe(true);
      expect(f.requests).toHaveLength(1);
    } finally {
      host.revokeSession(id);
      toolDecisionPort.register(saved);
      issue.mockRestore();
      broker.mockRestore();
    }
  });

  it('keeps the internal Clerk worker bound to its live session across explicit retry', async() => {
    let sessionActive = true;
    const revalidate = vi.fn(async() => {
      if (!sessionActive) throw new ClerkError(403, 'The Clerk tool session is invalid or expired.');
      return context;
    });
    const f = fixture(async caller => {
      await caller.revalidate?.();
      return context;
    });
    const worker = new ClerkWorker(() => f.client);
    worker.name = 'clerk_delete_user';
    worker.description = 'Delete a user';
    worker.schemaDef = clerkToolManifests.find(manifest => manifest.name === worker.name)!.schemaDef;
    worker.executionContext = context;
    worker.bindClerkCaller({ ...f.caller, execution: context, toolName: worker.name, deadlineAt: Date.now() + 100_000, revalidate });
    const saved = toolDecisionPort.resolve();
    toolDecisionPort.register({ request: f.decide, requiresApproval: () => Promise.resolve(false) });
    try {
      const input = { user_id: 'user_a', environment: 'production', confirm: true };
      const first = await worker.call(input);
      const pending = first.result as { status: string; operationId: string };
      expect(first.success).toBe(true);
      expect(pending.status).toBe('approval_pending');
      sessionActive = false;
      f.settle('approved');
      const result = await worker.call({ ...input, operationId: pending.operationId });

      expect(result.success).toBe(false);
      expect(result.result).toContain('The Clerk tool session is invalid or expired.');
      expect(revalidate).toHaveBeenCalledTimes(2);
      expect(f.authorize).not.toHaveBeenCalled();
      expect(f.send).not.toHaveBeenCalled();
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

  it('refuses an approved retry when the live caller scope changes', async() => {
    const signedContext = {
      ...context, request_id: 'proxy-request-scope', jti: 'signed-jti-scope', scopes: ['clerk/delete_user'],
    } as ToolExecutionContext;
    const reducedScope = { ...signedContext, scopes: ['clerk/list_users'] } as ToolExecutionContext;
    const refreshed = vi.fn().mockResolvedValueOnce(signedContext).mockResolvedValueOnce(reducedScope);
    const f = fixture(() => refreshed());
    const input = { user_id: 'user_a', environment: 'production', confirm: true };
    const pending = await f.client.named('delete_user', input, {
      ...f.caller, execution: signedContext, toolName: 'clerk_delete_user',
    }) as { status: 'approval_pending'; operationId: string };
    f.settle('approved');
    await expect(f.client.named('delete_user', { ...input, operationId: pending.operationId }, {
      ...f.caller, execution: signedContext, toolName: 'clerk_delete_user',
    })).rejects.toThrow('not available to this caller');
    expect(refreshed).toHaveBeenCalledTimes(2);
    expect(f.authorize).not.toHaveBeenCalled();
    expect(f.send).not.toHaveBeenCalled();
  });

  it('always consumes stale approval IDs after a live-to-test rotation or askFirst policy change', async() => {
    const rotated = fixture();
    rotated.properties.staging_secret_key = liveKey;
    rotated.properties.staging_instance_id = 'ins_live';
    const input = { path: '/sessions/sess_a/revoke', method: 'POST', environment: 'staging', confirm: true };
    const pending = await rotated.client.raw(input, rotated.caller) as { status: 'approval_pending'; operationId: string };
    rotated.properties.staging_secret_key = testKey;
    rotated.properties.staging_instance_id = 'ins_stage';
    rotated.item.revision++;
    rotated.settle('approved');
    await expect(rotated.client.raw({ ...input, operationId: pending.operationId }, rotated.caller)).rejects.toThrow('connection changed');
    expect(rotated.authorize).toHaveBeenCalledTimes(1);
    expect(rotated.send).not.toHaveBeenCalled();

    const policyChanged = fixture();
    policyChanged.item.agent_policy = { ...policy, askFirst: true };
    const read = { user_id: 'user_a' };
    const askFirst = await policyChanged.client.named('get_user', read, policyChanged.caller) as { status: 'approval_pending'; operationId: string };
    policyChanged.item.agent_policy = { ...policy, askFirst: false };
    policyChanged.item.revision++;
    policyChanged.settle('approved');
    await expect(policyChanged.client.named('get_user', { ...read, operationId: askFirst.operationId }, policyChanged.caller)).rejects.toThrow('connection changed');
    expect(policyChanged.authorize).toHaveBeenCalledTimes(1);
    expect(policyChanged.send).not.toHaveBeenCalled();
  });

  it.each([
    ['environment', { environment: 'staging' }],
    ['request target', { user_id: 'user_b' }],
  ] as const)('does not reuse an approval after the %s changes', async(_name, change) => {
    const f = fixture();
    const input = { user_id: 'user_a', environment: 'production', confirm: true };
    const pending = await f.client.named('delete_user', input, f.caller) as { status: 'approval_pending'; operationId: string };
    f.settle('approved');
    await expect(f.client.named('delete_user', { ...input, ...change, operationId: pending.operationId }, f.caller))
      .rejects.toThrow('not available to this caller');
    expect(f.authorize).not.toHaveBeenCalled();
    expect(f.send).not.toHaveBeenCalled();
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

  it('accepts only documented destructive options, summarizes them safely, and binds them to explicit approval retry', async() => {
    const session = fixture();
    const sessionInput = {
      session_id: 'sess_a', environment: 'production', confirm: true, body: { reset_client_trust: true },
    };
    const sessionPending = await session.client.named('revoke_session', sessionInput, session.caller) as { status: 'approval_pending'; operationId: string };
    expect(session.decide.mock.calls[0][0].title).toContain('reset_client_trust=true');
    expect(session.decide.mock.calls[0][0].title).toContain('effective production, instance ins_live');
    expect(session.decide.mock.calls[0][0].title).not.toContain(testKey);
    expect(session.send).not.toHaveBeenCalled();
    session.settle('approved');
    await session.client.named('revoke_session', { ...sessionInput, operationId: sessionPending.operationId }, session.caller);
    expect(session.send.mock.calls[0][3]).toEqual({ reset_client_trust: true });

    const organizationInvite = fixture();
    const inviteInput = {
      organization_id: 'org_a', invitation_id: 'inv_a', environment: 'production', confirm: true,
      body: { requesting_user_id: 'user_actor' },
    };
    const invitePending = await organizationInvite.client.named('revoke_organization_invitation', inviteInput, organizationInvite.caller) as { status: 'approval_pending'; operationId: string };
    expect(organizationInvite.decide.mock.calls[0][0].title).toContain('requesting_user_id=user_actor');
    organizationInvite.settle('approved');
    await organizationInvite.client.named('revoke_organization_invitation', { ...inviteInput, operationId: invitePending.operationId }, organizationInvite.caller);
    expect(organizationInvite.send.mock.calls[0][3]).toEqual({ requesting_user_id: 'user_actor' });

    const tampered = fixture();
    await tampered.client.named('get_user', { user_id: 'user_a' }, tampered.caller);
    const base = tampered.requests[0];
    const approvalRequest = {
      ...base,
      url: 'https://api.clerk.com/v1/sessions/sess_a/revoke', method: 'POST',
      body: { reset_client_trust: true },
      clerk: { environment: 'production' as const, confirm: true, deadlineAt: mockNow + 30_000 },
    };
    await expect(tampered.authority.execute(approvalRequest)).rejects.toMatchObject({ code: 'approval_required' });
    const attemptId = [...tampered.host.pendingClerkApprovals.keys()][0];
    const approvalId = await tampered.authorize(attemptId);
    await expect(tampered.authority.execute({
      ...approvalRequest, approvalId, clerk: { ...approvalRequest.clerk, operationId: attemptId }, body: { reset_client_trust: false },
    })).rejects.toMatchObject({ code: 'policy_denied' });
    expect(tampered.send).toHaveBeenCalledTimes(1);
  });

  it('rejects ignore_existing on named and raw invitation creates, including casing variants and query keys', async() => {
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
    await expect(f.authority.execute({
      ...base, url: 'https://api.clerk.com/v1/invitations', method: 'POST',
      body: { email_address: 'new@example.invalid', Ignore_Existing: true },
      clerk: { environment: 'staging', confirm: false, deadlineAt: mockNow + 30_000 },
    })).rejects.toThrow('ignore_existing');
    expect(f.send).toHaveBeenCalledTimes(1);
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

  it.each(['disconnect', 'rotate'] as const)('refuses an already-approved explicit retry after a pending %s', async(change) => {
    const f = fixture();
    const input = { path: '/users/user_a', method: 'DELETE', environment: 'production', confirm: true };
    const pending = await f.client.raw(input, f.caller) as { status: 'approval_pending'; operationId: string };
    if (change === 'disconnect') f.properties.connection_status = 'disconnected';
    else f.item.revision++;
    f.settle('approved');
    await expect(f.client.raw({ ...input, operationId: pending.operationId }, f.caller)).rejects.toThrow(change === 'disconnect' ? 'not connected' : 'connection changed');
    expect(f.send).not.toHaveBeenCalled();
  });

  it.each([
    ['get_user', 'clerk_get_user', { params: { user_id: 'user_a' } }],
    ['clerk_raw_request', 'clerk_raw_request', { path: '/users/user_a' }],
    [undefined, 'clerk_raw_request', { path: '/users/user_a' }],
  ] as const)('holds HTTP %s behind its canonical Decide policy until approved', async(endpoint, canonical, input) => {
    const f = fixture();
    const requiresApproval = vi.fn(async(name: string) => name === canonical);
    const route = new ClerkApiRoute(() => f.client, async(_request, _name, signal) => ({ ...f.caller, signal }),
      new ToolApprovalGate({ request: f.decide, requiresApproval }));
    const response = proxyResponse();
    const dispatched = route.handle(proxyRequest(input), response, endpoint);
    await vi.waitFor(() => expect(f.decide).toHaveBeenCalledTimes(1));
    expect(f.decide.mock.calls[0][0]).toMatchObject({ kind: 'approval', toolName: canonical, conversationId: 'test-thread' });
    expect(f.requests).toHaveLength(0);
    expect(f.send).not.toHaveBeenCalled();
    f.settle('approved');
    await dispatched;
    expect(response.json).toHaveBeenCalledWith(expect.objectContaining({ success: true }));
    expect(f.send).toHaveBeenCalledTimes(1);
    expect(requiresApproval).toHaveBeenCalledTimes(1);
    expect(f.decide).toHaveBeenCalledTimes(1);
  });

  it('rejects wrapped Clerk raw envelopes on both API routes before applying defaults', async() => {
    const f = fixture();
    const route = new ClerkApiRoute(() => f.client, (_request, _name, signal) => Promise.resolve({ ...f.caller, signal }),
      new ToolApprovalGate({ request: f.decide, requiresApproval: async() => false }));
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

  it('G5: raw, generic proxy and attempted generic catalog bypass all fail closed', async() => {
    const f = fixture();
    const input = { method: 'POST', path: '/organizations/org_a/invitations/inv_a/revoke', environment: 'production', confirm: 'true' };
    await expect(f.client.named('raw_request', input, f.caller)).rejects.toThrow('requires confirm');
    const proxy = new ClerkApiRoute(() => f.client, (_request, _name, signal) => Promise.resolve({ ...f.caller, signal }),
      new ToolApprovalGate({ request: f.decide, requiresApproval: async() => false }));
    const response = proxyResponse();
    const request = proxyRequest(input);
    await proxy.handle(request, response);
    expect(response.status).toHaveBeenCalledWith(400);
    expect(response.json).toHaveBeenCalledWith({ success: false, error: expect.stringContaining('requires confirm') });
    await expect(new BrokerRequestPreparer(f.host).prepareBrokerRequest({
      ...f.requests[0], operation: 'catalog.http',
    }, 'fixture', 'fake-token')).rejects.toThrow('guarded Clerk integration');
    expect(f.send).not.toHaveBeenCalled();
    const approvedResponse = proxyResponse();
    await proxy.handle(proxyRequest({ ...input, confirm: true }), approvedResponse);
    expect(f.decide).toHaveBeenCalledTimes(1);
    expect(f.send).not.toHaveBeenCalled();
    const responseBody = (approvedResponse.json as any).mock.calls[0][0] as { result: { status: string; operationId: string } };
    expect(responseBody.result.status).toBe('approval_pending');
    f.settle('approved');
    const retryResponse = proxyResponse();
    await proxy.handle({ ...request, body: { ...input, confirm: true, operationId: responseBody.result.operationId } } as Request, retryResponse);
    expect(f.send).toHaveBeenCalledTimes(1);
  });

  it.each(['/sessions/sess_a/%72evoke', '/sessions/sess_a/revoke/', '/users/../users/user_a', '//example.invalid/users'])('refuses ambiguous target %s before any Clerk request', async(path) => {
    const f = fixture();
    await expect(f.client.raw({ method: 'POST', path, confirm: true }, f.caller)).rejects.toThrow('Invalid Clerk Backend API path');
    expect(f.send).not.toHaveBeenCalled();
  });

  it('rejects malformed Vault approval operation IDs before egress', async() => {
    const f = fixture();
    await f.client.raw({ path: '/users/user_a' }, f.caller);
    const original = f.requests[0];
    await expect(f.authority.execute({
      ...original, clerk: { ...original.clerk!, operationId: 'not-an-opaque-approval-id' },
    })).rejects.toMatchObject({ code: 'invalid_operation', status: 400 });
    expect(f.send).toHaveBeenCalledTimes(1);
  });

  it('rejects method overrides and caller-owned auth headers', async() => {
    const f = fixture();
    await expect(f.client.raw({ path: '/users/user_a', method: 'POST', query: { _method: 'DELETE' } }, f.caller)).rejects.toThrow('override');
    await expect(f.client.raw({ path: '/users', headers: { authorization: 'fake' } }, f.caller)).rejects.toThrow('headers');
    expect(f.send).not.toHaveBeenCalled();
  });

  it('S1: scrubs both keys even in parsed payload keys and omits untrusted errors', async() => {
    const f = fixture();
    f.send.mockResolvedValueOnce(ok({ [testKey]: [`Bearer ${ liveKey }`] }));
    expect(JSON.stringify(await f.client.named('get_user', { user_id: 'user_a' }, f.caller))).not.toMatch(/sk_(test|live)_FAKE/);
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

  it('caps Clerk retries to 15 seconds and preserves over-budget Retry-After', async() => {
    const f = fixture();
    await f.client.raw({ path: '/users/user_a' }, f.caller);
    let now = mockNow;
    const authority = new ClerkAuthority(f.host, f.wait, () => now);
    const request = {
      ...f.requests[0],
      method: 'DELETE',
      url: 'https://api.clerk.com/v1/users/user_a',
      clerk: { environment: 'production', confirm: true, deadlineAt: mockNow + 100_000 },
    } as BrokerExecuteRequest;
    let attemptId = '';
    try {
      await authority.execute(request);
    } catch (error) {
      attemptId = (error as Error).message;
      expect(error).toMatchObject({ code: 'approval_required' });
    }
    const approvalId = await f.authorize(attemptId);
    now += 50_000;
    f.send.mockResolvedValueOnce({ status: 429, headers: { 'retry-after': '80' }, body: {} });

    const response = await authority.execute({
      ...request, approvalId, clerk: { ...request.clerk, operationId: attemptId },
    });

    expect(response).toMatchObject({ status: 429, headers: { 'retry-after': '80' } });
    expect(f.send).toHaveBeenCalledTimes(2);
    expect(f.wait).not.toHaveBeenCalled();
  });

  it('gives an explicit approval retry a fresh bounded request deadline', async() => {
    const f = fixture();
    const input = { path: '/users/user_a', method: 'DELETE', environment: 'production', confirm: true };
    const firstCallerDeadline = Date.now() + 10_000;
    const pending = await f.client.raw(input, { ...f.caller, deadlineAt: firstCallerDeadline }) as { status: 'approval_pending'; operationId: string };
    const firstDeadline = f.requests[0].clerk?.deadlineAt;
    expect(typeof firstDeadline).toBe('number');
    expect(firstDeadline!).toBeLessThanOrEqual(firstCallerDeadline);
    f.settle('approved');

    const retryCallerDeadline = Date.now() + 30_000;
    await f.client.raw({ ...input, operationId: pending.operationId }, { ...f.caller, deadlineAt: retryCallerDeadline });
    expect(f.requests).toHaveLength(2);
    expect(f.requests[1].clerk?.operationId).toBe(pending.operationId);
    expect(f.requests[1].clerk?.deadlineAt).toBeGreaterThan(firstDeadline!);
    expect(f.requests[1].clerk?.deadlineAt).toBeLessThanOrEqual(retryCallerDeadline);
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
    'S3: Clerk %i on %s gives the agent one clear retryable error, sends once, and leaks no key', async(status, name, input) => {
      const f = fixture();
      for (const environment of ['staging', 'production'] as const) {
        f.send.mockClear();
        f.wait.mockClear();
        f.send.mockResolvedValue({
          status,
          headers: { 'retry-after': '1', 'x-echo': `Bearer ${ testKey } ${ liveKey }` },
          body:    { errors: [{ code: 'internal_error', message: testKey, long_message: `Bearer ${ liveKey }` }] },
        });
        const worker = new ClerkWorker(() => f.client);
        worker.name = `clerk_${ name }`;
        worker.description = name;
        worker.schemaDef = clerkToolManifests.find(manifest => manifest.name === worker.name)!.schemaDef;
        worker.executionContext = context;
        const saved = toolDecisionPort.resolve();
        toolDecisionPort.register({ request: f.decide, requiresApproval: () => Promise.resolve(false) });
        try {
          let result = await worker.call({ ...input, environment });
          if (environment === 'production') {
            const pending = result.result as { status: string; operationId: string };
            expect(pending).toMatchObject({ status: 'approval_pending', operationId: expect.stringMatching(/^[A-Za-z0-9_-]{43}$/) });
            expect(f.send).not.toHaveBeenCalled();
            f.settleOperation(pending.operationId, 'approved');
            result = await worker.call({ ...input, environment, operationId: pending.operationId });
          }

          expect(result).toMatchObject({ success: false, status });
          expect(result.result).toBe(environment === 'production'
            ? 'Clerk write outcome is unknown; check the target before retrying; a retry needs a new approval.'
            : 'Clerk is temporarily unavailable. Check whether a write succeeded before retrying.');
          expect(result).not.toHaveProperty('retryAfter');
          expect(JSON.stringify(result)).not.toMatch(/sk_(?:test|live)_/);
          expect(f.send).toHaveBeenCalledTimes(1);
          expect(f.wait).not.toHaveBeenCalled();
          expect(f.decide).toHaveBeenCalledTimes(environment === 'production' ? 1 : 0);
        } finally { toolDecisionPort.register(saved) }
      }
    });

  it.each(serverFailures)('S3: the Vault hands a Clerk %i on a raw write back once, without retry hints or key material', async(status) => {
    const f = fixture();
    f.send.mockResolvedValue({ status, headers: { 'retry-after': '1' }, body: { errors: [{ message: testKey }] } });
    await expect(f.client.raw({ method: 'POST', path: '/users', body: { email_address: ['fake@example.invalid'] } }, f.caller))
      .rejects.toMatchObject({ status, message: 'Clerk is temporarily unavailable. Check whether a write succeeded before retrying.' });
    expect(f.send).toHaveBeenCalledTimes(1);

    const response = await f.authority.execute(f.requests[0]);
    expect(response.status).toBe(status);
    expect(response.headers).toEqual({});
    expect(JSON.stringify(response)).not.toContain(testKey);
    expect(f.send).toHaveBeenCalledTimes(2);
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
  it('runs Clerk reads and keeps production approval on the real local tunnel path', async() => {
    const f = fixture();
    const start = vi.spyOn(RelayToolTunnel.prototype, 'start').mockImplementation(() => {});
    const apiToken = vi.spyOn(getChatCompletionsServer(), 'getApiToken').mockReturnValue('fixture-local-tunnel-secret');
    const deviceIdentity = await import('../../../../main/deviceIdentity');
    const deviceId = vi.spyOn(deviceIdentity, 'getDesktopDeviceId').mockResolvedValue('fixture-device');
    const ownerId = vi.spyOn(configuredVaultBrokerProvider, 'getLocalVaultPrincipalId').mockResolvedValue(context.sub);
    const broker = vi.spyOn(configuredVaultBrokerProvider, 'requireConfiguredCredentialBroker').mockReturnValue(f.broker);
    const approvalClient = vi.spyOn(configuredVaultBrokerProvider, 'getConfiguredApprovalClient').mockReturnValue({
      approve: (operationId: string) => ({
        approvalId: f.brokerExecution.approve('approval-service', 'fixture-approval-token', operationId).approvalId,
      }),
    } as any);
    const previousDecisions = toolDecisionPort.resolve();
    toolDecisionPort.register({
      request:                f.decide,
      findApprovalForPayload: (key, value) => Promise.resolve([...f.decisionRecords.values()].find(record => record.payload?.[key] === value)),
      requiresApproval:       () => Promise.resolve(false),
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
      f.send.mockResolvedValueOnce({ status: 200, headers: {}, body: { id: 'user_a' } });
      const tunnel = await startLocalToolTunnel();
      const execute = tunnel['options'].execute;
      const staged = await execute(relayContext, 'clerk', 'get_user', { user_id: 'user_a', environment: 'staging' }, signal);
      expect(staged).toEqual({ success: true, result: { id: 'user_a' } });
      expect(f.send).toHaveBeenCalledTimes(1);
      expect(f.send.mock.calls[0]?.[0]).toEqual(new URL('https://api.clerk.com/v1/users/user_a'));

      const write = { user_id: 'user_a', environment: 'production', body: { first_name: 'Alice' } };
      const pending = await execute(relayContext, 'clerk', 'update_user', write, signal);
      expect(pending).toMatchObject({ success: true, result: { status: 'approval_pending', operationId: expect.any(String) } });
      const operationId = (pending as { result: { operationId: string } }).result.operationId;
      expect(operationId).toMatch(/^[A-Za-z0-9_-]{43}$/);
      expect(f.decide).toHaveBeenCalledTimes(1);
      expect(f.send).toHaveBeenCalledTimes(1);

      f.settle('approved');
      const sendsBeforeRetry = f.send.mock.calls.length;
      f.send.mockResolvedValueOnce({ status: 200, headers: {}, body: { id: 'user_a' } });
      const retried = await execute(relayContext, 'clerk', 'update_user', { ...write, operationId }, signal);
      expect(retried).toEqual({ success: true, result: { id: 'user_a' } });
      expect(f.send).toHaveBeenCalledTimes(sendsBeforeRetry + 1);
      expect(f.send.mock.calls.at(-1)?.[0]).toEqual(new URL('https://api.clerk.com/v1/users/user_a'));
    } finally {
      stopLocalToolTunnel();
      toolDecisionPort.register(previousDecisions);
      approvalClient.mockRestore(); broker.mockRestore(); ownerId.mockRestore(); deviceId.mockRestore(); apiToken.mockRestore();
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
