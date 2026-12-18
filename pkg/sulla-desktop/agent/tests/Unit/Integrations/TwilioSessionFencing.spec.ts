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

import { TWILIO_CONTAINER_DENIAL, TwilioToolSessionResolver } from '../../../../main/TwilioToolSessionResolver';
import { ChatCompletionsServer } from '../../../../main/chatCompletionsServer';
import { getMCPServerHost, MCPServerHost } from '../../../../main/MCPServerHost';
import { buildGraphToolHandler } from '../../../../main/graphToolSurface';
import { configuredVaultBrokerProvider } from '../../../../vault-broker';
import { TwilioClient, type TwilioCaller } from '../../../integrations/twilio/TwilioClient';
import { AgentAwarenessPolicy } from '../../../services/AgentAwarenessPolicy';
import {
  agentContainerRuntimeRegistry,
  AgentContainerRuntimeRegistry,
  type AgentContainerRuntimeBinding,
} from '../../../services/AgentContainerRuntimeRegistry';
import { ContainerSessionLeases } from '../../../services/ContainerSessionLeases';
import { ToolInputValidationError } from '../../../tools/base';
import { toolRegistry } from '../../../tools/registry';
import { twilioToolManifests } from '../../../tools/twilio/manifests';
import {
  deriveCapabilitySigningKey,
  issueCapabilityToken,
  verifyCapabilityToken,
} from '@pkg/runtime/capabilityToken';
import { HttpDesktopExecutor } from '../../../../../../packages/runtime-protocol/src/desktopExecutor';

import type { BaseThreadState } from '../../../nodes/Graph';
import type { ToolExecutionContext } from '../../../tools/executionContext';
import type { ToolSession } from '../../../../main/mcpToolSessions';
import type { Request, Response as ExpressResponse } from 'express';

const FIXED_NOW = Date.parse('2026-12-17T18:00:00Z');
const SYNTHETIC_SUBJECT = '01234567-89ab-4000-a000-0123456789ab';
const SYNTHETIC_ACCOUNT_SID = 'AC11111111111111111111111111111111';
const SYNTHETIC_FROM = '+15551110001';

const BASE_EXECUTION_CONTEXT: ToolExecutionContext = {
  v:          1,
  iss:        'sulla-desktop',
  aud:        'sulla-tools',
  iat:        Math.floor(FIXED_NOW / 1_000),
  sub:        SYNTHETIC_SUBJECT,
  org_id:     'org-synthetic',
  agent_id:   'agent-synthetic',
  pod_id:     'desktop-main',
  thread_id:  'thread-synthetic',
  exp:        Math.floor(FIXED_NOW / 1_000) + 300,
  scopes:     ['twilio/*'],
  request_id: 'request-synthetic',
  jti:        'jti-synthetic',
};

function makeLocalResolverFixture(initialSession: ToolSession | null = {
  id:              'bearer-twilio-a',
  clerk:           'local',
  clerkGeneration: 'host-gen-a',
  state:           {
    metadata: {
      agentId:          'agent-synthetic',
      threadId:         'thread-synthetic',
      allowedToolNames: ['twilio_send_message', 'twilio_list_numbers'],
    },
  } as unknown as BaseThreadState,
  createdAt:  FIXED_NOW,
  lastUsedAt: FIXED_NOW,
  expiresAt:  FIXED_NOW + 30_000,
  ttlMs:      30_000,
}) {
  let session = initialSession;
  let currentNow = FIXED_NOW;
  const getToolSession = vi.fn((id: string) => (session?.id === id ? session : null));
  const issueLocalBrokerContext = vi.fn(async(input: {
    agentId:         string;
    podId:           string;
    jobId?:          string;
    orgId?:          string;
    credentialScope: NonNullable<ToolExecutionContext['credential_scope']>;
    threadId:        string;
  }) => ({
    ...BASE_EXECUTION_CONTEXT,
    agent_id:         input.agentId,
    pod_id:           input.podId,
    job_id:           input.jobId,
    org_id:           input.orgId,
    thread_id:        input.threadId,
    credential_scope: input.credentialScope,
    exp:              Math.floor(currentNow / 1_000) + 300,
  }));
  const resolver = new TwilioToolSessionResolver(
    { getToolSession },
    { issueLocalBrokerContext },
    () => 'installation-secret-token',
    new AgentAwarenessPolicy(),
    () => currentNow,
  );
  return {
    resolver,
    getToolSession,
    issueLocalBrokerContext,
    setSession: (next: ToolSession | null) => { session = next },
    setNow:     (next: number) => { currentNow = next },
  };
}

function makeHeaderRequest(
  authorization = 'Bearer bearer-twilio-a',
  extra: Record<string, string | string[] | undefined> = {},
) {
  return { headers: { authorization, ...extra } };
}

function createFakeExpressResponse() {
  const response = new EventEmitter() as unknown as ExpressResponse & {
    statusCode?: number;
    sentBody?:   string;
    headersMap:  Record<string, string>;
  };
  const headersMap: Record<string, string> = {};
  Object.assign(response, {
    writableEnded: false,
    headersSent:   false,
    headersMap,
    status:        vi.fn((code: number) => { Object.assign(response, { statusCode: code }); return response }),
    json:          vi.fn((payload: unknown) => {
      Object.assign(response, { writableEnded: true, sentBody: JSON.stringify(payload) });
      return payload;
    }),
    setHeader:     vi.fn((name: string, value: string | number | readonly string[]) => {
      headersMap[name.toLowerCase()] = Array.isArray(value) ? value.join(', ') : String(value);
    }),
    writeHead:     vi.fn((code: number, headers?: Record<string, string>) => {
      if (headers) {
        for (const [k, v] of Object.entries(headers)) headersMap[k.toLowerCase()] = String(v);
      }
      Object.assign(response, { headersSent: true, statusCode: code });
      return response;
    }),
    write:         vi.fn(() => true),
    end:           vi.fn((chunk?: string) => {
      Object.assign(response, { writableEnded: true, sentBody: chunk });
      return response;
    }),
  });
  return response;
}

function toFetchResponse(res: ReturnType<typeof createFakeExpressResponse>, returned: unknown): Response {
  const status = res.statusCode ?? vi.mocked(res.status).mock.calls.at(-1)?.[0] ?? 200;
  return new Response(res.sentBody ?? JSON.stringify(returned), {
    status,
    headers: { 'content-type': 'application/json', ...res.headersMap },
  });
}

describe('TwilioToolSessionResolver host-local & HTTP authorization', () => {
  // Story: Twilio HTTP routes bind exclusively to an authenticated tool-session bearer and refuse mismatched session headers or installation tokens
  // Asked: 2026-12-17 · Source: /mnt/sulla-files/Projects/sulla-desktop/ACCEPTANCE-twilio-cli-tools.md (Criterion 8)
  // Catches: accepting installation apiToken on /v1/tools, mismatched/blank x-sulla-tool-session headers, or missing bearer tokens
  it('refuses missing bearers, installation apiTokens, and blank/mismatched/array x-sulla-tool-session headers before lookup', async() => {
    const f = makeLocalResolverFixture();
    const signal = new AbortController().signal;

    await expect(f.resolver.resolve(makeHeaderRequest(''), 'twilio_send_message', signal))
      .rejects.toMatchObject({ status: 401 });
    await expect(f.resolver.resolve(makeHeaderRequest('Bearer installation-secret-token'), 'twilio_send_message', signal))
      .rejects.toMatchObject({ status: 403, message: expect.stringContaining('verified agent') });
    await expect(f.resolver.resolve(makeHeaderRequest('Bearer bearer-twilio-a', { 'x-sulla-tool-session': 'bearer-other' }), 'twilio_send_message', signal))
      .rejects.toMatchObject({ status: 403, message: expect.stringContaining('must match') });
    await expect(f.resolver.resolve(makeHeaderRequest('Bearer bearer-twilio-a', { 'x-sulla-tool-session': '   ' }), 'twilio_send_message', signal))
      .rejects.toMatchObject({ status: 403, message: expect.stringContaining('must match') });
    await expect(f.resolver.resolve(makeHeaderRequest('Bearer bearer-twilio-a', { 'x-sulla-tool-session': ['bearer-twilio-a'] }), 'twilio_send_message', signal))
      .rejects.toMatchObject({ status: 403, message: expect.stringContaining('must match') });

    expect(f.getToolSession).not.toHaveBeenCalled();
    expect(f.issueLocalBrokerContext).not.toHaveBeenCalled();
  });

  // Story: Twilio host-local tool sessions enforce allowlists, trusted metadata, expiry, accountId format, and per-call revalidation of clerkGeneration
  // Asked: 2026-12-17 · Source: /mnt/sulla-files/Projects/sulla-desktop/ACCEPTANCE-twilio-cli-tools.md (Criterion 8)
  // Catches: invoking disallowed Twilio tools, using expired/generation-rotated sessions, or bypassing trusted agent/thread context
  it('enforces allowedToolNames, accountId format, expiry, trusted metadata, and revalidates session generation on every call', async() => {
    const f = makeLocalResolverFixture();
    const signal = new AbortController().signal;

    await expect(f.resolver.resolve(makeHeaderRequest('Bearer bearer-twilio-a', { 'x-sulla-tool-session': 'bearer-twilio-a' }), 'twilio_buy_number', signal))
      .rejects.toMatchObject({ status: 403, message: expect.stringContaining('not authorized') });
    await expect(f.resolver.resolve(makeHeaderRequest(), 'twilio_send_message', signal, '../bad-account'))
      .rejects.toMatchObject({ status: 400 });

    const caller = await f.resolver.resolve(
      makeHeaderRequest('Bearer bearer-twilio-a', { 'x-sulla-tool-session': 'bearer-twilio-a' }),
      'twilio_send_message',
      signal,
      'alpha',
    );
    expect(f.issueLocalBrokerContext).toHaveBeenCalledWith(expect.objectContaining({
      agentId:         'agent-synthetic',
      threadId:        'thread-synthetic',
      podId:           'desktop-main',
      credentialScope: { integration_id: 'twilio', account_id: 'alpha' },
    }));

    // Revalidates cleanly while session & clerkGeneration remain intact.
    await expect(caller.revalidate?.()).resolves.toMatchObject({ agent_id: 'agent-synthetic' });

    // Rotating clerkGeneration invalidates revalidation.
    f.setSession({
      id:              'bearer-twilio-a',
      clerk:           'local',
      clerkGeneration: 'host-gen-rotated',
      state:           {
        metadata: {
          agentId:          'agent-synthetic',
          threadId:         'thread-synthetic',
          allowedToolNames: ['twilio_send_message'],
        },
      } as unknown as BaseThreadState,
      createdAt:  FIXED_NOW,
      lastUsedAt: FIXED_NOW,
      expiresAt:  FIXED_NOW + 30_000,
      ttlMs:      30_000,
    });
    await expect(caller.revalidate?.()).rejects.toMatchObject({ status: 403, message: expect.stringContaining('invalid or expired') });

    // Missing trusted agent context or expired session refuses immediately.
    f.setSession({
      id:              'bearer-twilio-a',
      clerk:           'local',
      clerkGeneration: 'host-gen-b',
      state:           { metadata: { threadId: 'thread-synthetic', allowedToolNames: ['twilio_send_message'] } } as unknown as BaseThreadState,
      createdAt:       FIXED_NOW,
      lastUsedAt:      FIXED_NOW,
      expiresAt:       FIXED_NOW + 30_000,
      ttlMs:           30_000,
    });
    await expect(f.resolver.resolveSession('bearer-twilio-a', 'twilio_send_message', signal))
      .rejects.toMatchObject({ status: 403, message: expect.stringContaining('missing trusted agent context') });

    f.setSession({
      id:              'bearer-twilio-a',
      clerk:           'local',
      clerkGeneration: 'host-gen-b',
      state:           { metadata: { agentId: 'agent-synthetic', threadId: 'thread-synthetic', allowedToolNames: ['twilio_send_message'] } } as unknown as BaseThreadState,
      createdAt:       FIXED_NOW,
      lastUsedAt:      FIXED_NOW,
      expiresAt:       FIXED_NOW,
      ttlMs:           30_000,
    });
    await expect(f.resolver.resolveSession('bearer-twilio-a', 'twilio_send_message', signal))
      .rejects.toMatchObject({ status: 403, message: expect.stringContaining('invalid or expired') });
  });

  // Story: TwilioToolSessionResolver bounds sessionExpiresAt by session.expiresAt rather than the 5-minute broker JWT exp so 10-minute Decide waits are never truncated at 5 minutes
  // Asked: 2026-12-17 · Source: /mnt/sulla-files/Projects/sulla-desktop/ACCEPTANCE-twilio-cli-tools.md (Brief Amendment 2026-12-17 4:27 PM PT, Criterion 8, TWILIO-R2-MF-5)
  // Catches: clamping sessionExpiresAt to execution.exp (5 min) and rejecting revalidate() during a 6-to-10-minute Decide approval wait
  it('uses session.expiresAt instead of 5-minute execution.exp so 10-minute Decide waits revalidate cleanly (TWILIO-R2-MF-5)', async() => {
    const fifteenMinutesMs = 15 * 60_000;
    const f = makeLocalResolverFixture({
      id:              'bearer-long-wait',
      clerk:           'local',
      clerkGeneration: 'host-gen-long',
      state:           {
        metadata: {
          agentId:          'agent-synthetic',
          threadId:         'thread-synthetic',
          allowedToolNames: ['twilio_send_message'],
        },
      } as unknown as BaseThreadState,
      createdAt:  FIXED_NOW,
      lastUsedAt: FIXED_NOW,
      expiresAt:  FIXED_NOW + fifteenMinutesMs,
      ttlMs:      fifteenMinutesMs,
    });

    const caller = await f.resolver.resolveSession('bearer-long-wait', 'twilio_send_message', new AbortController().signal);
    expect(caller.signal?.aborted).toBe(false);

    // Advance fake clock 7 minutes: past the 5-minute broker execution.exp (300s) but still within the 15-minute session.expiresAt.
    f.setNow(FIXED_NOW + 7 * 60_000);
    expect(caller.signal?.aborted).toBe(false);
    const refreshed = await caller.revalidate?.();
    expect(refreshed?.exp).toBe(Math.floor((FIXED_NOW + 7 * 60_000) / 1_000) + 300);

    // Advancing past session.expiresAt still fails closed with 403.
    f.setNow(FIXED_NOW + fifteenMinutesMs + 1_000);
    await expect(caller.revalidate?.()).rejects.toMatchObject({
      status:  403,
      message: expect.stringContaining('expired'),
    });
  });
});

describe('TwilioToolSessionResolver forwarded container session fencing', () => {
  const toolName = 'twilio_list_numbers';
  const binding: AgentContainerRuntimeBinding = {
    podId:         'sulla-agent-synthetic',
    subject:       SYNTHETIC_SUBJECT,
    orgId:         'org-synthetic',
    agentId:       'agent-synthetic',
    jobId:         'job-synthetic',
    taskIndex:     3,
    threadId:      'thread-synthetic',
    deviceId:      'device-synthetic',
    workspacePath: '/fixture',
  };
  const signingKey = deriveCapabilitySigningKey('synthetic-twilio-forwarded-fencing-key');

  async function makeForwardedFixture(options: {
    registry?:      AgentContainerRuntimeRegistry;
    allowed?:       string[];
    scopes?:        string[];
    register?:      boolean;
    brokerSubject?: string;
    brokerOrgId?:   string;
    sessionClerk?:  'ordinary' | 'local';
  } = {}) {
    const host = new MCPServerHost();
    host['port'] = 1;
    const registry = options.registry ?? new AgentContainerRuntimeRegistry();
    const unregister = options.register === false ? () => {} : registry.register(binding);
    const allowed = options.allowed ?? [toolName];
    const state = {
      metadata: {
        agentId:          binding.agentId,
        threadId:         binding.threadId,
        jobId:            binding.jobId,
        allowedToolNames: allowed,
      },
    } as unknown as BaseThreadState;
    const session = host.registerSession(state, 60_000, binding);
    if (options.sessionClerk) {
      host.peekToolSession(session.id)!.clerk = options.sessionClerk;
    }
    const leases = new ContainerSessionLeases(
      binding,
      host,
      options.scopes ?? [toolName],
      'twilio-fixture-lifecycle',
      signingKey,
      60_000,
      { replace: async() => {}, remove: async() => {} },
      '2',
    );
    const claims = await verifyCapabilityToken(leases.issue(session.id), signingKey, { category: 'twilio', tool: toolName });
    const forwardedContext: ToolExecutionContext = { ...claims, request_id: 'forwarded-twilio-request' };
    const issueLocalBrokerContext = vi.fn(async(input: {
      agentId:         string;
      podId:           string;
      credentialScope: NonNullable<ToolExecutionContext['credential_scope']>;
      threadId:        string;
      jobId?:          string;
      orgId?:          string;
      signal:          AbortSignal;
    }): Promise<ToolExecutionContext> => ({
      v:                1,
      iss:              'sulla-desktop',
      aud:              'sulla-tools',
      sub:              options.brokerSubject ?? binding.subject,
      org_id:           options.brokerOrgId ?? binding.orgId,
      agent_id:         input.agentId,
      pod_id:           input.podId,
      thread_id:        input.threadId,
      job_id:           input.jobId,
      credential_scope: input.credentialScope,
      scopes:           [],
      iat:              Math.floor(Date.now() / 1_000),
      exp:              Math.floor(Date.now() / 1_000) + 300,
      jti:              'broker-twilio-jti',
      request_id:       'broker-twilio-req',
    }));
    const resolver = new TwilioToolSessionResolver(
      host,
      { issueLocalBrokerContext },
      () => 'installation-secret-token',
      new AgentAwarenessPolicy(),
      Date.now,
      registry,
    );
    const worker = { bindTwilioCaller: vi.fn() } as any;
    const release = async() => { session.revoke(); unregister(); await leases.close() };
    return { host, registry, unregister, session, state, leases, forwardedContext, issueLocalBrokerContext, resolver, worker, release };
  }

  // Story: Container-forwarded Twilio calls bind to a live Desktop-owned session lease and reject rebinds or revocations on revalidation
  // Asked: 2026-12-17 · Source: /mnt/sulla-files/Projects/sulla-desktop/ACCEPTANCE-twilio-cli-tools.md (Criterion 8)
  // Catches: reusing a stale Twilio container session generation or failing to bind task_index and tool_session_generation
  it('binds a verified live Desktop container session and refuses revalidation after session rebind', async() => {
    const f = await makeForwardedFixture();
    try {
      const verifiedState = await f.resolver.bindForwarded(
        f.worker,
        toolName,
        f.session.id,
        f.forwardedContext,
        new AbortController().signal,
        'alpha',
      );
      expect(verifiedState).toBe(f.state);
      const caller = f.worker.bindTwilioCaller.mock.calls[0]?.[0] as TwilioCaller;
      const generation = f.host.peekToolSession(f.session.id)!.executionContext!.jti;
      expect(caller.execution).toMatchObject({
        agent_id:                binding.agentId,
        pod_id:                  binding.podId,
        job_id:                  binding.jobId,
        thread_id:               binding.threadId,
        task_index:              binding.taskIndex,
        tool_session_generation: generation,
      });
      expect(f.issueLocalBrokerContext).toHaveBeenCalledWith(expect.objectContaining({
        agentId:         binding.agentId,
        podId:           binding.podId,
        jobId:           binding.jobId,
        orgId:           binding.orgId,
        threadId:        binding.threadId,
        credentialScope: { integration_id: 'twilio', account_id: 'alpha' },
      }));

      await expect(caller.revalidate?.()).resolves.toMatchObject({
        pod_id:                  binding.podId,
        task_index:              binding.taskIndex,
        tool_session_generation: generation,
      });
      expect(f.issueLocalBrokerContext).toHaveBeenCalledTimes(2);

      await f.host.rebindSession(f.session.id, f.state, 60_000, binding);
      await expect(caller.revalidate?.()).rejects.toMatchObject({
        status:  403,
        message: expect.stringContaining(TWILIO_CONTAINER_DENIAL),
      });
      expect(f.issueLocalBrokerContext).toHaveBeenCalledTimes(2);
    } finally {
      await f.release();
    }
  });

  // Story: Forwarded Twilio calls enforce exact claim parity (v/iss/aud/exp/task_index/scopes/sub/org/agent/pod/job/thread/device/generation) and refuse installation tokens
  // Asked: 2026-12-17 · Source: /mnt/sulla-files/Projects/sulla-desktop/ACCEPTANCE-twilio-cli-tools.md (Criterion 8)
  // Catches: cross-pod, cross-org, cross-task, expired, or out-of-scope container capability tokens reaching Vault
  it.each([
    ['missing session id', (f: Awaited<ReturnType<typeof makeForwardedFixture>>) => ({ sessionId: undefined, context: f.forwardedContext })],
    ['installation token as session id', (f: Awaited<ReturnType<typeof makeForwardedFixture>>) => ({ sessionId: 'installation-secret-token', context: f.forwardedContext })],
    ['padded session id', (f: Awaited<ReturnType<typeof makeForwardedFixture>>) => ({ sessionId: ` ${ f.session.id } `, context: f.forwardedContext })],
    ['missing forwarded context', (f: Awaited<ReturnType<typeof makeForwardedFixture>>) => ({ sessionId: f.session.id, context: undefined })],
    ['wrong token version v', (f: Awaited<ReturnType<typeof makeForwardedFixture>>) => ({ sessionId: f.session.id, context: { ...f.forwardedContext, v: 2 as unknown as 1 } })],
    ['unverified issuer iss', (f: Awaited<ReturnType<typeof makeForwardedFixture>>) => ({ sessionId: f.session.id, context: { ...f.forwardedContext, iss: 'untrusted' } })],
    ['unverified audience aud', (f: Awaited<ReturnType<typeof makeForwardedFixture>>) => ({ sessionId: f.session.id, context: { ...f.forwardedContext, aud: 'other' as unknown as 'sulla-tools' } })],
    ['expired exp', (f: Awaited<ReturnType<typeof makeForwardedFixture>>) => ({ sessionId: f.session.id, context: { ...f.forwardedContext, exp: Math.floor(Date.now() / 1_000) - 5 } })],
    ['negative task_index', (f: Awaited<ReturnType<typeof makeForwardedFixture>>) => ({ sessionId: f.session.id, context: { ...f.forwardedContext, task_index: -1 } })],
    ['non-integer task_index', (f: Awaited<ReturnType<typeof makeForwardedFixture>>) => ({ sessionId: f.session.id, context: { ...f.forwardedContext, task_index: 1.5 } })],
    ['scope excluding twilio tool', (f: Awaited<ReturnType<typeof makeForwardedFixture>>) => ({ sessionId: f.session.id, context: { ...f.forwardedContext, scopes: ['twilio_get_account'] } })],
    ['clerk-only scope', (f: Awaited<ReturnType<typeof makeForwardedFixture>>) => ({ sessionId: f.session.id, context: { ...f.forwardedContext, scopes: ['clerk/*'] } })],
    ['blank tool_session_generation', (f: Awaited<ReturnType<typeof makeForwardedFixture>>) => ({ sessionId: f.session.id, context: { ...f.forwardedContext, tool_session_generation: '  ' } })],
    ['generation mismatch', (f: Awaited<ReturnType<typeof makeForwardedFixture>>) => ({ sessionId: f.session.id, context: { ...f.forwardedContext, tool_session_generation: 'other-gen' } })],
    ['sub mismatch', (f: Awaited<ReturnType<typeof makeForwardedFixture>>) => ({ sessionId: f.session.id, context: { ...f.forwardedContext, sub: 'other-sub' } })],
    ['org_id mismatch', (f: Awaited<ReturnType<typeof makeForwardedFixture>>) => ({ sessionId: f.session.id, context: { ...f.forwardedContext, org_id: 'other-org' } })],
    ['agent_id mismatch', (f: Awaited<ReturnType<typeof makeForwardedFixture>>) => ({ sessionId: f.session.id, context: { ...f.forwardedContext, agent_id: 'other-agent' } })],
    ['pod_id mismatch', (f: Awaited<ReturnType<typeof makeForwardedFixture>>) => ({ sessionId: f.session.id, context: { ...f.forwardedContext, pod_id: 'other-pod' } })],
    ['job_id mismatch', (f: Awaited<ReturnType<typeof makeForwardedFixture>>) => ({ sessionId: f.session.id, context: { ...f.forwardedContext, job_id: 'other-job' } })],
    ['thread_id mismatch', (f: Awaited<ReturnType<typeof makeForwardedFixture>>) => ({ sessionId: f.session.id, context: { ...f.forwardedContext, thread_id: 'other-thread' } })],
    ['task_index mismatch', (f: Awaited<ReturnType<typeof makeForwardedFixture>>) => ({ sessionId: f.session.id, context: { ...f.forwardedContext, task_index: (binding.taskIndex ?? 0) + 1 } })],
    ['device_id mismatch', (f: Awaited<ReturnType<typeof makeForwardedFixture>>) => ({ sessionId: f.session.id, context: { ...f.forwardedContext, device_id: 'other-device' } })],
  ])('refuses forwarded call on %s before issuing broker context', async(_label, makeInput) => {
    const f = await makeForwardedFixture();
    const input = makeInput(f);
    try {
      await expect(f.resolver.bindForwarded(f.worker, toolName, input.sessionId, input.context, new AbortController().signal))
        .rejects.toMatchObject({ status: 403, message: expect.stringContaining(TWILIO_CONTAINER_DENIAL) });
      expect(f.issueLocalBrokerContext).not.toHaveBeenCalled();
      expect(f.worker.bindTwilioCaller).not.toHaveBeenCalled();
    } finally {
      await f.release();
    }
  });

  // Story: Forwarded Twilio calls require a live Desktop-owned container binding (origin === 'desktop'), session.clerk === 'ordinary', allowedToolNames, and matching broker identity
  // Asked: 2026-12-17 · Source: /mnt/sulla-files/Projects/sulla-desktop/ACCEPTANCE-twilio-cli-tools.md (Criterion 8)
  // Catches: inventory-rehydrated container survivors, host-local sessions masquerading as container sessions, disallowed tools, or broker subject/org drift
  it('refuses inventory-only runtimes, non-ordinary sessions, disallowed tools, and broker subject/org mismatches', async() => {
    // 1. Inventory-only rehydrated survivor (origin !== 'desktop').
    const inventoryRegistry = new AgentContainerRuntimeRegistry({
      liveBindings: async() => [{ ...binding, origin: 'inventory' }],
    });
    await inventoryRegistry.rehydrate();
    const inventoryFixture = await makeForwardedFixture({ registry: inventoryRegistry, register: false });
    try {
      await expect(inventoryFixture.resolver.bindForwarded(
        inventoryFixture.worker, toolName, inventoryFixture.session.id, inventoryFixture.forwardedContext, new AbortController().signal,
      )).rejects.toMatchObject({ status: 403, message: expect.stringContaining(TWILIO_CONTAINER_DENIAL) });
      expect(inventoryFixture.issueLocalBrokerContext).not.toHaveBeenCalled();
    } finally {
      await inventoryFixture.release();
    }

    // 2. session.clerk !== 'ordinary' (local session).
    const localSessionFixture = await makeForwardedFixture({ sessionClerk: 'local' });
    try {
      await expect(localSessionFixture.resolver.bindForwarded(
        localSessionFixture.worker, toolName, localSessionFixture.session.id, localSessionFixture.forwardedContext, new AbortController().signal,
      )).rejects.toMatchObject({ status: 403, message: expect.stringContaining(TWILIO_CONTAINER_DENIAL) });
      expect(localSessionFixture.issueLocalBrokerContext).not.toHaveBeenCalled();
    } finally {
      await localSessionFixture.release();
    }

    // 3. Disallowed tool in allowedToolNames.
    const disallowedFixture = await makeForwardedFixture({ allowed: ['twilio_get_config'] });
    try {
      await expect(disallowedFixture.resolver.bindForwarded(
        disallowedFixture.worker, toolName, disallowedFixture.session.id, disallowedFixture.forwardedContext, new AbortController().signal,
      )).rejects.toMatchObject({ status: 403, message: expect.stringContaining(TWILIO_CONTAINER_DENIAL) });
      expect(disallowedFixture.issueLocalBrokerContext).not.toHaveBeenCalled();
    } finally {
      await disallowedFixture.release();
    }

    // 4. Broker subject or org_id mismatch.
    for (const mismatch of [{ brokerSubject: 'other-sub' }, { brokerOrgId: 'other-org' }]) {
      const mismatchFixture = await makeForwardedFixture(mismatch);
      try {
        await expect(mismatchFixture.resolver.bindForwarded(
          mismatchFixture.worker, toolName, mismatchFixture.session.id, mismatchFixture.forwardedContext, new AbortController().signal,
        )).rejects.toMatchObject({ status: 403, message: expect.stringContaining(TWILIO_CONTAINER_DENIAL) });
        expect(mismatchFixture.worker.bindTwilioCaller).not.toHaveBeenCalled();
      } finally {
        await mismatchFixture.release();
      }
    }
  });

  // Story: Session or container runtime invalidation immediately aborts any in-flight Twilio request before send
  // Asked: 2026-12-17 · Source: /mnt/sulla-files/Projects/sulla-desktop/ACCEPTANCE-twilio-cli-tools.md (Criterion 8)
  // Catches: orphaned Twilio requests completing after pod stop, pod replacement, session revoke, or session rebind
  it.each(['pod unregister', 'pod replacement', 'tool-session revoke', 'tool-session rebind'] as const)(
    'aborts an in-flight forwarded Twilio call on %s via watchToolSessionInvalidation / runtimeRegistry',
    async(action) => {
      const f = await makeForwardedFixture();
      const requestController = new AbortController();
      let executeStartedResolve!: () => void;
      const executeStarted = new Promise<void>(resolve => { executeStartedResolve = resolve });
      let sends = 0;

      const broker = {
        requestFor: vi.fn((_execution: ToolExecutionContext, input: Record<string, unknown>) => input),
        execute:    vi.fn(async(_request: unknown, signal?: AbortSignal) => {
          executeStartedResolve();
          await new Promise<void>((_resolve, reject) => {
            if (signal?.aborted) { reject(new Error('aborted before send')); return }
            signal?.addEventListener('abort', () => reject(new Error('aborted before send')), { once: true });
          });
          sends++;
          return { status: 200, headers: {}, body: { incoming_phone_numbers: [] } };
        }),
        integrationMetadataForAgent: vi.fn(async() => ({
          integrationId:   'twilio',
          activeAccountId: 'alpha',
          accounts:        [{
            accountId: 'alpha', label: 'Alpha', connected: true, credentialRequired: true, active: true, revision: 1,
            properties: {
              account_sid: SYNTHETIC_ACCOUNT_SID, default_from_number: SYNTHETIC_FROM,
              has_api_key: 'true', has_auth_token: 'false', usable: 'true',
            },
          }],
        })),
      };
      const client = new TwilioClient({
        broker:  broker as any,
        context: async(caller) => {
          const execution = caller.revalidate ? await caller.revalidate() : caller.execution;
          if (!execution) throw new Error('missing execution');
          return { ...execution, credential_scope: { integration_id: 'twilio', account_id: 'alpha' } };
        },
      });
      let unregisterReplacement = () => {};

      try {
        await f.resolver.bindForwarded(f.worker, toolName, f.session.id, f.forwardedContext, requestController.signal, 'alpha');
        const caller = f.worker.bindTwilioCaller.mock.calls[0]?.[0] as TwilioCaller;
        const pending = client.named('list_numbers', { accountId: 'alpha' }, caller);
        await executeStarted;

        if (action === 'pod unregister') f.unregister();
        else if (action === 'pod replacement') unregisterReplacement = f.registry.register({ ...binding });
        else if (action === 'tool-session revoke') f.session.revoke();
        else await f.host.rebindSession(f.session.id, f.state, 60_000, binding);

        const abortedByLifecycle = caller.signal?.aborted ?? false;
        const outcome = await Promise.race([
          pending.then(() => 'resolved', () => 'rejected'),
          new Promise<'timed-out'>(resolve => setTimeout(() => resolve('timed-out'), 50)),
        ]);
        requestController.abort();
        await expect(pending).rejects.toThrow();
        expect(abortedByLifecycle).toBe(true);
        expect(outcome).toBe('rejected');
        expect(sends).toBe(0);
      } finally {
        unregisterReplacement();
        await f.release();
      }
    },
  );

  // Story: TwilioToolSessionResolver keeps strict container-lease fencing for iss "sulla-desktop" even with on_server: true, permits verified remote relayed contexts with on_server: true, and propagates wsChannel onto TwilioCaller.channel
  // Asked: 2026-12-17 · Source: /mnt/sulla-files/Projects/sulla-desktop/ACCEPTANCE-twilio-cli-tools.md (Brief Amendment 2026-12-17 4:27 PM PT, Criteria 8, 9)
  // Catches: local sulla-desktop callers bypassing container fencing via on_server: true without a session, breaking remote server-agent relay, or dropping wsChannel needed for askFirst Decide card routing
  it('fences iss "sulla-desktop" with on_server: true, permits verified remote relayed contexts with on_server: true, and propagates wsChannel', async() => {
    const f = await makeForwardedFixture();
    try {
      // 1. Local iss "sulla-desktop" with on_server: true and sessionId: undefined MUST NOT enter remote sessionless branch.
      await expect(f.resolver.bindForwarded(
        f.worker,
        toolName,
        undefined,
        { ...f.forwardedContext, iss: 'sulla-desktop', on_server: true },
        new AbortController().signal,
        'alpha',
      )).rejects.toMatchObject({ status: 403, message: expect.stringContaining(TWILIO_CONTAINER_DENIAL) });
      expect(f.issueLocalBrokerContext).not.toHaveBeenCalled();

      // 2. Verified remote relayed context (iss "sulla-server" or "sulla-cloud", sessionId: undefined) binds with on_server: true.
      for (const remoteIssuer of ['sulla-server', 'sulla-cloud'] as const) {
        const remoteWorker = { bindTwilioCaller: vi.fn() } as any;
        const remoteContext: ToolExecutionContext = {
          ...BASE_EXECUTION_CONTEXT,
          iss:       remoteIssuer,
          aud:       'sulla-tools',
          sub:       binding.subject,
          org_id:    binding.orgId,
          agent_id:  'remote-agent-1',
          pod_id:    'remote-pod-1',
          thread_id: 'remote-thread-1',
          exp:       Math.floor(Date.now() / 1_000) + 300,
          scopes:    ['twilio/*'],
        };
        const state = await f.resolver.bindForwarded(
          remoteWorker,
          toolName,
          undefined,
          remoteContext,
          new AbortController().signal,
          'alpha',
        );
        expect(state).toBeUndefined();
        const caller = remoteWorker.bindTwilioCaller.mock.calls[0]?.[0] as TwilioCaller;
        expect(caller.execution).toMatchObject({
          agent_id:  'remote-agent-1',
          pod_id:    'remote-pod-1',
          thread_id: 'remote-thread-1',
          on_server: true,
        });
        expect(caller.toolName).toBe(toolName);
      }

      // 3. Remote relayed context with wrong scope or mismatched broker subject fails closed with 403.
      await expect(f.resolver.bindForwarded(
        { bindTwilioCaller: vi.fn() } as any,
        toolName,
        undefined,
        {
          ...BASE_EXECUTION_CONTEXT,
          iss:    'sulla-server',
          sub:    binding.subject,
          org_id: binding.orgId,
          scopes: ['slack/*'],
          exp:    Math.floor(Date.now() / 1_000) + 300,
        },
        new AbortController().signal,
      )).rejects.toMatchObject({ status: 403, message: expect.stringContaining(TWILIO_CONTAINER_DENIAL) });

      await expect(f.resolver.bindForwarded(
        { bindTwilioCaller: vi.fn() } as any,
        toolName,
        undefined,
        {
          ...BASE_EXECUTION_CONTEXT,
          iss:    'sulla-server',
          sub:    'different-subject-from-broker',
          org_id: binding.orgId,
          scopes: ['twilio/*'],
          exp:    Math.floor(Date.now() / 1_000) + 300,
        },
        new AbortController().signal,
      )).rejects.toMatchObject({ status: 403, message: expect.stringContaining(TWILIO_CONTAINER_DENIAL) });

      // 4. wsChannel propagates onto TwilioCaller.channel for both container bindForwarded and host-local resolveSession.
      (f.state.metadata as Record<string, unknown>).wsChannel = 'mobile-relay';
      const channelWorker = { bindTwilioCaller: vi.fn() } as any;
      await f.resolver.bindForwarded(
        channelWorker,
        toolName,
        f.session.id,
        f.forwardedContext,
        new AbortController().signal,
        'alpha',
      );
      expect((channelWorker.bindTwilioCaller.mock.calls[0]?.[0] as TwilioCaller).channel).toBe('mobile-relay');

      const localFixture = makeLocalResolverFixture({
        id:              'bearer-ws-channel',
        clerk:           'local',
        clerkGeneration: 'host-gen-ws',
        state:           {
          metadata: {
            agentId:          'agent-synthetic',
            threadId:         'thread-synthetic',
            wsChannel:        'sulla-desktop',
            allowedToolNames: ['twilio_list_numbers'],
          },
        } as unknown as BaseThreadState,
        createdAt:  FIXED_NOW,
        lastUsedAt: FIXED_NOW,
        expiresAt:  FIXED_NOW + 30_000,
        ttlMs:      30_000,
      });
      const localCaller = await localFixture.resolver.resolveSession('bearer-ws-channel', 'twilio_list_numbers', new AbortController().signal);
      expect(localCaller.channel).toBe('sulla-desktop');
      expect(localCaller.toolName).toBe('twilio_list_numbers');
    } finally {
      await f.release();
    }
  });
});

describe('MCPServerHost & graphToolSurface Twilio caller binding', () => {
  // Story: Projected MCP/graph Twilio tool calls must resolve a verified TwilioCaller and bind it to the matching TwilioWorker before execution
  // Asked: 2026-12-17 · Source: /mnt/sulla-files/Projects/sulla-desktop/ACCEPTANCE-twilio-cli-tools.md (Criterion 8)
  // Catches: executing TwilioWorker via MCP/graph without caller binding, mismatched worker names, or missing resolveTwilioCaller
  it('binds resolved TwilioCaller on graphToolSurface and refuses missing resolver, missing binder, or mismatched worker name', async() => {
    const state = {
      metadata: { agentId: 'agent-synthetic', threadId: 'thread-synthetic', allowedToolNames: ['twilio_list_numbers'] },
    } as unknown as BaseThreadState;
    const resolvedCaller: TwilioCaller = { execution: BASE_EXECUTION_CONTEXT };
    const resolveTwilioCaller = vi.fn(async() => resolvedCaller);
    const worker = {
      name:             'twilio_list_numbers',
      metadata:         { category: 'twilio' },
      bindTwilioCaller: vi.fn(),
      call:             vi.fn(async() => ({ success: true, result: { numbers: [] } })),
    };

    const handler = buildGraphToolHandler(['twilio_list_numbers'], async() => worker, {
      state,
      resolveClerkCaller:  async() => ({}),
      resolveTwilioCaller,
      executionTarget:     () => 'desktop-local',
    }, new AgentAwarenessPolicy());

    const okResult = await handler({ tool: 'twilio_list_numbers', args: { accountId: 'alpha' } }, { signal: new AbortController().signal });
    expect(okResult.isError).toBe(false);
    expect(resolveTwilioCaller).toHaveBeenCalledOnce();
    expect(worker.bindTwilioCaller).toHaveBeenCalledExactlyOnceWith(resolvedCaller);
    expect(worker.call).toHaveBeenCalledExactlyOnceWith({ accountId: 'alpha' });

    // Refuses when resolveTwilioCaller is omitted.
    const noResolverWorker = { ...worker, bindTwilioCaller: vi.fn(), call: vi.fn() };
    const noResolverHandler = buildGraphToolHandler(['twilio_list_numbers'], async() => noResolverWorker, {
      state,
      resolveClerkCaller: async() => ({}),
      executionTarget:    () => 'desktop-local',
    }, new AgentAwarenessPolicy());
    const noResolverRes = await noResolverHandler({ tool: 'twilio_list_numbers', args: {} }, { signal: new AbortController().signal });
    expect(noResolverRes.isError).toBe(true);
    expect(noResolverRes.content[0].text).toContain('Twilio worker cannot verify its caller.');
    expect(noResolverWorker.call).not.toHaveBeenCalled();

    // Refuses when worker lacks bindTwilioCaller or worker.name mismatches.
    const badWorker = { name: 'twilio_get_account', metadata: { category: 'twilio' }, bindTwilioCaller: vi.fn(), call: vi.fn() };
    const badWorkerHandler = buildGraphToolHandler(['twilio_list_numbers'], async() => badWorker, {
      state,
      resolveClerkCaller:  async() => ({}),
      resolveTwilioCaller,
      executionTarget:     () => 'desktop-local',
    }, new AgentAwarenessPolicy());
    const badWorkerRes = await badWorkerHandler({ tool: 'twilio_list_numbers', args: {} }, { signal: new AbortController().signal });
    expect(badWorkerRes.isError).toBe(true);
    expect(badWorker.bindTwilioCaller).not.toHaveBeenCalled();
    expect(badWorker.call).not.toHaveBeenCalled();
  });

  // Story: MCPServerHost isolates Twilio tool sessions to its live MCP session registry and refuses container calls after pod unregister
  // Asked: 2026-12-17 · Source: /mnt/sulla-files/Projects/sulla-desktop/ACCEPTANCE-twilio-cli-tools.md (Criterion 8)
  // Catches: projected MCP Twilio sessions continuing to run after the container binding is unregistered
  it('refuses projected container Twilio calls on MCPServerHost when the live pod binding is absent', async() => {
    const host = new MCPServerHost();
    host['port'] = 1;
    const binding: AgentContainerRuntimeBinding = {
      podId: 'sulla-agent-mcp-unregistered', subject: SYNTHETIC_SUBJECT, orgId: 'org-synthetic',
      agentId: 'agent-synthetic', jobId: 'job-mcp', taskIndex: 0, threadId: 'thread-mcp',
      deviceId: 'device-mcp', workspacePath: '/fixture',
    };
    const state = {
      metadata: { agentId: binding.agentId, threadId: binding.threadId, allowedToolNames: ['twilio_list_numbers'] },
    } as unknown as BaseThreadState;
    const session = host.registerSession(state, 60_000, binding);
    const worker = {
      name: 'twilio_list_numbers', metadata: { category: 'twilio' }, bindTwilioCaller: vi.fn(), call: vi.fn(),
    };
    const handler = buildGraphToolHandler(['twilio_list_numbers'], async() => worker, {
      state,
      executionContext:    host.peekToolSession(session.id)!.executionContext,
      resolveClerkCaller:  async() => ({}),
      resolveTwilioCaller: (name, signal) => host['twilioSessions'].resolveSession(session.id, name, signal, state),
      executionTarget:     () => 'desktop-local',
    }, new AgentAwarenessPolicy());

    try {
      const result = await handler({ tool: 'twilio_list_numbers', args: {} }, { signal: new AbortController().signal });
      expect(result.isError).toBe(true);
      expect(result.content[0].text).toContain(TWILIO_CONTAINER_DENIAL);
      expect(worker.bindTwilioCaller).not.toHaveBeenCalled();
      expect(worker.call).not.toHaveBeenCalled();
    } finally {
      session.revoke();
    }
  });
});

describe('HttpDesktopExecutor & ChatCompletionsServer Twilio session fencing', () => {
  // Story: HttpDesktopExecutor forwards X-Sulla-Tool-Session with redirect: error strictly for guarded categories (twilio/clerk) and never leaks the session into tool args
  // Asked: 2026-12-17 · Source: /mnt/sulla-files/Projects/sulla-desktop/ACCEPTANCE-twilio-cli-tools.md (Criterion 8)
  // Catches: dropping X-Sulla-Tool-Session, allowing redirects on Twilio executor calls, or leaking the session header into ordinary categories or request JSON
  it('sends X-Sulla-Tool-Session and redirect: error for twilio calls without leaking into body or non-guarded categories', async() => {
    const calls: Array<{ url: string; init?: RequestInit }> = [];
    const executor = new HttpDesktopExecutor('http://desktop.invalid', 'executor-bearer', {
      fetchImpl: async(url, init) => {
        calls.push({ url: String(url), init });
        return new Response(JSON.stringify({ success: true, result: { ok: true } }), {
          status: 200, headers: { 'content-type': 'application/json' },
        });
      },
    });

    await executor.execute(BASE_EXECUTION_CONTEXT, 'twilio', 'list_numbers', { accountId: 'alpha' }, {
      deadlineMs:        10_000,
      twilioToolSession: 'twilio-session-proof-1',
    });
    const twilioCall = calls[0];
    expect(twilioCall.url).toBe('http://desktop.invalid/internal/desktop-executor/twilio/list_numbers');
    expect((twilioCall.init?.headers as Record<string, string>)['X-Sulla-Tool-Session']).toBe('twilio-session-proof-1');
    expect(twilioCall.init?.redirect).toBe('error');
    expect(String(twilioCall.init?.body)).not.toContain('twilio-session-proof-1');

    // Ordinary category must NOT receive X-Sulla-Tool-Session or redirect: 'error'.
    await executor.execute(BASE_EXECUTION_CONTEXT, 'meta', 'browse_tools', { category: 'twilio' }, {
      deadlineMs:        10_000,
      twilioToolSession: 'twilio-session-proof-1',
    });
    const metaCall = calls[1];
    expect((metaCall.init?.headers as Record<string, string>)['X-Sulla-Tool-Session']).toBeUndefined();
    expect(metaCall.init?.redirect).toBeUndefined();
  });

  // Story: Desktop private executor route fences forwarded Twilio calls, denies mismatched/missing leases, and propagates httpStatus and Retry-After
  // Asked: 2026-12-17 · Source: /mnt/sulla-files/Projects/sulla-desktop/ACCEPTANCE-twilio-cli-tools.md (Criteria 6, 8)
  // Catches: admitting forged/swapped Twilio leases on /internal/desktop-executor or losing 429 Retry-After / 400 validation status
  it('enforces forwarded container fencing on /internal/desktop-executor/twilio/:tool and propagates httpStatus and Retry-After', async() => {
    const toolName = 'twilio_list_numbers';
    const binding: AgentContainerRuntimeBinding = {
      podId: 'sulla-agent-exec-twilio', subject: SYNTHETIC_SUBJECT, orgId: 'org-synthetic',
      agentId: 'agent-synthetic', jobId: 'job-exec', taskIndex: 1, threadId: 'thread-exec',
      deviceId: 'device-exec', workspacePath: '/fixture',
    };
    const state = {
      metadata: { agentId: binding.agentId, threadId: binding.threadId, allowedToolNames: [toolName] },
    } as unknown as BaseThreadState;
    const host = getMCPServerHost();
    const originalPort = host['port'];
    host['port'] = 1;
    const serviceBearer = 'fixture-desktop-token';
    const key = deriveCapabilitySigningKey(serviceBearer);
    const session = host.registerSession(state, 120_000, binding);
    const leases = new ContainerSessionLeases(binding, host, [toolName], 'twilio-exec-lifecycle', key, 60_000, {
      replace: async() => {},
      remove:  async() => {},
    });
    const unregister = agentContainerRuntimeRegistry.register(binding, leases);
    const nowSec = Math.floor(Date.now() / 1_000);
    const localContextSpy = vi.spyOn(configuredVaultBrokerProvider, 'issueLocalBrokerContext').mockResolvedValue({
      ...BASE_EXECUTION_CONTEXT,
      agent_id:  binding.agentId,
      pod_id:    binding.podId,
      job_id:    binding.jobId,
      thread_id: binding.threadId,
      org_id:    binding.orgId,
      iat:       nowSec,
      exp:       nowSec + 300,
    });
    const worker: any = {
      name:             toolName,
      deadlineAt:       undefined,
      state:            null,
      bindTwilioCaller: vi.fn(),
      setState:         vi.fn(function(this: any, next: BaseThreadState) { this.state = next }),
      call:             vi.fn(async() => ({ success: true, result: { numbers: [] } })),
    };
    toolRegistry.registerManifests(twilioToolManifests);
    const createWorkerSpy = vi.spyOn(toolRegistry, 'createToolForCategory').mockResolvedValue(worker);

    const server = new ChatCompletionsServer();
    server['apiToken'] = serviceBearer;
    const endpoint = server['app'].router.stack.find((layer: { route?: { path?: string } }) =>
      layer.route?.path === '/internal/desktop-executor/:category/:tool')?.route?.stack[0]?.handle;
    if (!endpoint) throw new Error('Desktop executor route handler is not registered');

    let lastReplyHeaders: Record<string, string> = {};
    const executor = new HttpDesktopExecutor('http://fixture.invalid', serviceBearer, {
      fetchImpl: async(url, init) => {
        const [, , , category, tool] = new URL(String(url)).pathname.split('/');
        const res = createFakeExpressResponse();
        const req = {
          params:  { category, tool },
          body:    JSON.parse(String(init?.body)),
          socket:  { remoteAddress: '127.0.0.1' },
          headers: Object.fromEntries(new Headers(init?.headers)),
        } as unknown as Request;
        const returned = await endpoint(req, res, () => {});
        lastReplyHeaders = res.headersMap;
        return toFetchResponse(res, returned);
      },
    });

    try {
      const lease = leases.issue(session.id);
      const claims = await verifyCapabilityToken(lease, key, { category: 'twilio', tool: toolName });

      // Valid forwarded lease succeeds and binds state & caller.
      const ok = await executor.execute(
        { ...claims, request_id: 'twilio-fwd-ok' },
        'twilio',
        'list_numbers',
        { accountId: 'alpha' },
        { deadlineMs: 10_000, twilioToolSession: session.id },
      );
      expect(ok).toMatchObject({ success: true, result: { success: true, result: { numbers: [] } } });
      expect(worker.bindTwilioCaller).toHaveBeenCalledOnce();
      expect(worker.setState).toHaveBeenCalledWith(state);

      // Rate-limited worker result propagates 429, Retry-After header, and twilio_rate_limited error details.
      worker.call.mockResolvedValueOnce({ success: false, status: 429, retryAfter: '19', result: 'Twilio rate-limited' });
      const rateLimited = await executor.execute(
        { ...claims, request_id: 'twilio-fwd-429' },
        'twilio',
        'list_numbers',
        { accountId: 'alpha' },
        { deadlineMs: 10_000, twilioToolSession: session.id },
      );
      expect(rateLimited).toMatchObject({
        success: false,
        error:   { code: 'twilio_rate_limited', details: { httpStatus: 429, retryAfter: '19' } },
      });
      expect(lastReplyHeaders['retry-after']).toBe('19');

      // Validation error propagates logical httpStatus: 400.
      worker.call.mockRejectedValueOnce(new ToolInputValidationError('to is required'));
      const invalid = await executor.execute(
        { ...claims, request_id: 'twilio-fwd-400' },
        'twilio',
        'list_numbers',
        {},
        { deadlineMs: 10_000, twilioToolSession: session.id },
      );
      expect(invalid).toMatchObject({
        success: false,
        error:   { code: 'invalid_tool_input', details: { httpStatus: 400 } },
      });

      // Missing X-Sulla-Tool-Session, installation token, or legacy capability token is denied with 403 before broker access.
      const brokerCallsBeforeDenial = localContextSpy.mock.calls.length;
      const forbidden = { success: false, error: { code: TWILIO_CONTAINER_DENIAL, details: { httpStatus: 403 } } };
      await expect(executor.execute({ ...claims, request_id: 'twilio-no-session' }, 'twilio', 'list_numbers', {}, { deadlineMs: 10_000 }))
        .resolves.toMatchObject(forbidden);
      await expect(executor.execute({ ...claims, request_id: 'twilio-install-token' }, 'twilio', 'list_numbers', {}, { deadlineMs: 10_000, twilioToolSession: serviceBearer }))
        .resolves.toMatchObject(forbidden);
      const legacy = await verifyCapabilityToken(issueCapabilityToken({ sub: binding.subject, scopes: [toolName] }, key), key, { category: 'twilio', tool: toolName });
      await expect(executor.execute({ ...legacy, request_id: 'twilio-legacy' }, 'twilio', 'list_numbers', {}, { deadlineMs: 10_000, twilioToolSession: session.id }))
        .resolves.toMatchObject(forbidden);
      expect(localContextSpy.mock.calls.length).toBe(brokerCallsBeforeDenial);
    } finally {
      session.revoke();
      unregister();
      await leases.close();
      localContextSpy.mockRestore();
      createWorkerSpy.mockRestore();
      host['port'] = originalPort;
    }
  });

  // Story: Desktop /v1/tools/internal/twilio/:tool/call refuses installation apiTokens and mismatched x-sulla-tool-session headers
  // Asked: 2026-12-17 · Source: /mnt/sulla-files/Projects/sulla-desktop/ACCEPTANCE-twilio-cli-tools.md (Criterion 8)
  // Catches: allowing installation apiToken to invoke internal Twilio tools over HTTP
  it('refuses installation apiToken and mismatched x-sulla-tool-session on /v1/tools/internal/twilio/:tool/call', async() => {
    const toolName = 'twilio_list_numbers';
    const host = getMCPServerHost();
    const originalPort = host['port'];
    host['port'] = 1;
    const state = {
      metadata: { agentId: 'agent-synthetic', threadId: 'thread-synthetic', allowedToolNames: [toolName] },
    } as unknown as BaseThreadState;
    const session = host.registerSession(state, 60_000);
    const otherSession = host.registerSession(state, 60_000);
    toolRegistry.registerManifests(twilioToolManifests);

    const server = new ChatCompletionsServer();
    server['apiToken'] = 'installation-secret-token';
    const handler = server['app'].router.stack.find((layer: { route?: { path?: string } }) =>
      layer.route?.path === '/v1/tools/:accountId/:slug/:endpoint/call')?.route?.stack[0]?.handle;
    if (!handler) throw new Error('Tools call route handler is not registered');

    try {
      const makeInternalReq = (headers: Record<string, string>) => ({
        params:  { accountId: 'internal', slug: 'twilio', endpoint: 'list_numbers' },
        body:    {},
        headers,
        header:  (name: string) => headers[name.toLowerCase()],
      } as unknown as Request);

      // 1. Installation token as bearer is refused (403).
      const installRes = createFakeExpressResponse();
      await handler(makeInternalReq({ authorization: 'Bearer installation-secret-token' }), installRes, () => {});
      expect(installRes.statusCode).toBe(403);
      expect(installRes.sentBody).toContain('verified agent tool session');

      // 2. Mismatched live x-sulla-tool-session (different valid session than bearer) is refused (403).
      const mismatchRes = createFakeExpressResponse();
      await handler(makeInternalReq({
        authorization:          `Bearer ${ session.id }`,
        'x-sulla-tool-session': otherSession.id,
      }), mismatchRes, () => {});
      expect(mismatchRes.statusCode).toBe(403);
      expect(mismatchRes.sentBody).toContain('must match');
    } finally {
      session.revoke();
      otherSession.revoke();
      host['port'] = originalPort;
    }
  });
});
