// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { request as httpRequest } from 'node:http';
import { Readable } from 'node:stream';

import express from 'express';
import { afterEach, describe, expect, it, vi } from 'vitest';

import {
  ProviderCliBridgeService,
  type ProviderCliBridgeLease,
  type ProviderCliBridgeOptions,
} from '../../../../vault-broker/providerCliBridge';
import { LocalVaultBrokerClient, VaultApprovalRequiredError } from '../../../../vault-broker';
import { VaultBrokerError } from '../../../../vault-broker/VaultBrokerError';
import { providerBridgeActivity } from '../../../../vault-broker/ProviderBridgeActivity';
import { SystemTurnTimingClock, TurnTiming } from '../../../services/TurnTiming';
import { CliFaultError } from '../../../languagemodels/cliFaultRecovery';
import { ModelCliErrorDiagnostics } from '../../../languagemodels/ModelCliErrorDiagnostics';
import { LocalVaultError } from '../../../../../../services/sulla-vault/src/localAuthority/LocalVaultError.js';
import { VaultErrorHandler } from '../../../../../../services/sulla-vault/src/http/VaultErrorHandler.js';

/**
 * Real ProviderCliBridgeService on a loopback port; only the vault broker
 * (the external upstream) is faked. Each case is a request a healthy
 * container job makes that the bridge used to refuse as a terminal
 * "Provider bridge request denied", which the CLI recovery treats as fatal.
 */
const now = Math.floor(Date.now() / 1000);
const context = {
  v: 1, iss: 'sulla-desktop', aud: 'sulla-tools', sub: 'user-1', org_id: 'org-1', agent_id: 'agent-1', pod_id: 'pod-1',
  thread_id: 'thread-1', job_id: 'job-1', device_id: 'device-1',
  credential_scope: { integration_id: 'codex', account_id: 'acct-1' }, scopes: [], iat: now, exp: now + 300, jti: 'jti-1',
} as any;

type BridgeProvider = ProviderCliBridgeOptions['provider'];

function bridgeContext(provider: BridgeProvider) {
  return {
    ...context,
    credential_scope: {
      ...context.credential_scope,
      integration_id: provider === 'claude-code' ? 'anthropic' : 'codex',
    },
  };
}

class FakeBroker {
  readonly calls: unknown[] = [];
  constructor(private readonly respond: (signal?: AbortSignal) => Promise<Response> = async() => new Response('data: ok\n\n', { status: 200, headers: { 'content-type': 'text/event-stream' } })) {}
  requestFor = (_ctx: unknown, request: unknown) => request;
  executeStream = async(request: unknown, signal?: AbortSignal) => {
    this.calls.push(request);
    return this.respond(signal);
  };
  executeProviderStream = async(request: unknown, signal: AbortSignal | undefined, _callId: string, onRequestSent?: () => void) => {
    onRequestSent?.();
    return this.executeStream(request, signal);
  };
}

class TerminalVaultRejectionBroker extends FakeBroker {
  executeProviderStream = async(request: unknown, _signal: AbortSignal | undefined, callId: string, onRequestSent?: () => void) => {
    onRequestSent?.();
    this.calls.push(request);
    const requestBody = (request as { body?: { stream?: unknown } }).body;
    if (requestBody?.stream !== true) {
      throw new VaultBrokerError('invalid_upstream_response', 'Synthetic Vault guard rejection', 502, 'response_uninspectable', false, undefined, true);
    }
    const body = JSON.stringify({
      type: 'error',
      error: { type: 'invalid_request_error', message: 'The Vault blocked this provider response because it could not inspect it safely; it will not be retried.' },
      retryable: false,
    });
    return new Response(`id: ${ callId }\nevent: error\ndata: ${ body }\n\n`, {
      status: 200,
      headers: { 'content-type': 'text/event-stream' },
    });
  };
}

/**
 * Talks to the bridge over loopback with node:http. The agent spec setup
 * replaces global fetch with a guard that refuses every request, and the
 * bridge's own upstream goes through the injected FakeBroker, so no fetch
 * is involved anywhere. The reply is wrapped in a standard Response so the
 * assertions read the same as for a fetch client.
 */
class LoopbackClient {
  post(url: string, token: string | undefined, body: string, extraHeaders: Record<string, string> = {}): Promise<Response> {
    return new Promise((resolve, reject) => {
      const request = httpRequest(url, {
        method:  'POST',
        agent:   false,
        headers: { authorization: `Bearer ${ token }`, 'content-type': 'application/json', 'content-length': Buffer.byteLength(body), ...extraHeaders },
      }, incoming => {
        const headers = new Headers();
        for (const [name, value] of Object.entries(incoming.headers)) {
          if (value === undefined) continue;
          for (const item of Array.isArray(value) ? value : [value]) headers.append(name, item);
        }
        const status = incoming.statusCode ?? 0;
        const stream = [204, 205, 304].includes(status) ? null : Readable.toWeb(incoming) as ReadableStream<Uint8Array>;
        resolve(new Response(stream, { status, headers }));
      });
      request.once('error', reject);
      request.end(body);
    });
  }
}

const loopback = new LoopbackClient();
const leases: ProviderCliBridgeLease[] = [];
afterEach(async() => {
  await Promise.all(leases.splice(0).map(lease => lease.close()));
  vi.restoreAllMocks();
});

describe('provider bridge request correlation', () => {
  it('skips liveness lookups and replaces caller-controlled ids before forwarding to the vault', async() => {
    // risk: correlation and custody — externally supplied ids must never control pre-auth logs or split bridge/vault joins.
    const authorize = vi.fn(() => true);
    const timings: string[] = [];
    const vaultRequests: Array<{ input: string; init?: RequestInit }> = [];
    const transport = async(input: string, init?: RequestInit) => {
      vaultRequests.push({ input, init });
      return new Response('data: ok\n\n', { status: 200, headers: { 'content-type': 'text/event-stream' } });
    };
    const broker = new LocalVaultBrokerClient(
      'https://127.0.0.1:30135',
      { serviceId: 'sulla-tools', serviceToken: 'synthetic-vault-service-token' },
      transport,
      transport,
    );
    const lease = await new ProviderCliBridgeService(() => { throw new Error('no default broker in tests') }).create({
      context,
      provider: 'codex',
      accountId: 'acct-1',
      authorize,
      broker,
      logTiming: (message: string) => timings.push(message),
    } as unknown as ProviderCliBridgeOptions);
    leases.push(lease);

    const callId = '01e5a662-5b57-4c4e-8f32-bc40a9d73de7';
    const response = await loopback.post(
      `${ lease.config.baseUrl }/responses`,
      lease.config.environment.SULLA_PROVIDER_BRIDGE_TOKEN,
      '{"model":"gpt-5"}',
      { 'x-sulla-call-id': callId },
    );
    expect(response.status).toBe(200);
    await response.text();

    expect(authorize).not.toHaveBeenCalled();
    const line = timings.at(-1)!;
    const timedCallId = line.match(/\bcallId=([0-9a-f-]+)/)?.[1];
    expect(timedCallId).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i);
    expect(timedCallId).not.toBe(callId);
    expect(line).toContain('timeToVaultMs=');
    expect(line).toContain('vaultHeadersMs=');
    expect(line).toContain('callerWallMs=');
    expect(Number(line.match(/\btimeToVaultMs=([0-9.]+)/)?.[1])).toBeGreaterThan(0);
    expect(line).not.toContain('liveContextMs=');
    expect(vaultRequests).toHaveLength(1);
    expect(new Headers(vaultRequests[0].init?.headers).get('x-sulla-bridge-call-id')).toBe(timedCallId);
    expect(line).not.toContain('synthetic-vault-service-token');
  });

  it('replaces a malformed incoming call id before forwarding it', async() => {
    // risk: a caller-controlled malformed id contaminating logs or the vault correlation header.
    const timings: string[] = [];
    const vaultRequests: Array<{ input: string; init?: RequestInit }> = [];
    const transport = async(input: string, init?: RequestInit) => {
      vaultRequests.push({ input, init });
      return new Response('data: ok\n\n', { status: 200, headers: { 'content-type': 'text/event-stream' } });
    };
    const broker = new LocalVaultBrokerClient(
      'https://127.0.0.1:30135',
      { serviceId: 'sulla-tools', serviceToken: 'synthetic-vault-service-token' },
      transport,
      transport,
    );
    const lease = await new ProviderCliBridgeService(() => { throw new Error('no default broker in tests') }).create({
      context,
      provider: 'codex',
      accountId: 'acct-1',
      broker,
      logTiming: message => timings.push(message),
    });
    leases.push(lease);

    const invalidCallId = 'not-a-valid-call-id';
    const response = await loopback.post(
      `${ lease.config.baseUrl }/responses`,
      lease.config.environment.SULLA_PROVIDER_BRIDGE_TOKEN,
      '{"model":"gpt-5"}',
      { 'x-sulla-call-id': invalidCallId },
    );
    expect(response.status).toBe(200);
    await response.text();

    const line = timings.at(-1)!;
    const timedCallId = line.match(/\bcallId=([0-9a-f-]+)/)?.[1];
    expect(timedCallId).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i);
    expect(timedCallId).not.toBe(invalidCallId);
    expect(new Headers(vaultRequests[0].init?.headers).get('x-sulla-bridge-call-id')).toBe(timedCallId);
    expect(line).not.toContain(invalidCallId);
  });

  it('generates distinct ids for repeated external values and does not log or echo a denied capability', async() => {
    // risk: authentication and trace integrity — repeated caller IDs cannot collide, and denied requests cannot reflect their bearer token.
    const timings: string[] = [];
    const vaultRequests: Array<{ input: string; init?: RequestInit }> = [];
    const transport = async(input: string, init?: RequestInit) => {
      vaultRequests.push({ input, init });
      return new Response('data: ok\n\n', { status: 200, headers: { 'content-type': 'text/event-stream' } });
    };
    const broker = new LocalVaultBrokerClient(
      'https://127.0.0.1:30135',
      { serviceId: 'sulla-tools', serviceToken: 'synthetic-vault-service-token' },
      transport,
      transport,
    );
    const lease = await new ProviderCliBridgeService(() => { throw new Error('no default broker in tests') }).create({
      context,
      provider: 'codex',
      accountId: 'acct-1',
      broker,
      logTiming: message => timings.push(message),
    });
    leases.push(lease);

    const repeatedId = '01e5a662-5b57-4c4e-8f32-bc40a9d73dfa';
    for (let index = 0; index < 2; index++) {
      const response = await loopback.post(
        `${ lease.config.baseUrl }/responses`,
        lease.config.environment.SULLA_PROVIDER_BRIDGE_TOKEN,
        '{"model":"gpt-5"}',
        { 'x-sulla-call-id': repeatedId },
      );
      await response.text();
      expect(response.status).toBe(200);
    }
    const trustedIds = timings.slice(0, 2).map(line => line.match(/\bcallId=([0-9a-f-]+)/)?.[1]);
    expect(trustedIds[0]).toMatch(/^[0-9a-f-]{36}$/i);
    expect(trustedIds[1]).toMatch(/^[0-9a-f-]{36}$/i);
    expect(trustedIds[0]).not.toBe(trustedIds[1]);
    expect(trustedIds).not.toContain(repeatedId);
    expect(vaultRequests.map(request => new Headers(request.init?.headers).get('x-sulla-bridge-call-id'))).toEqual(trustedIds);

    const invalidCapability = 'SYNTHETIC_EXTERNAL_CAPABILITY_DO_NOT_LOG';
    const denied = await loopback.post(
      `${ lease.config.baseUrl }/responses`,
      invalidCapability,
      '{"model":"gpt-5"}',
      { 'x-sulla-call-id': repeatedId },
    );
    const deniedBody = await denied.text();
    const deniedLine = timings.at(-1)!;
    expect(denied.status).toBe(401);
    expect(denied.headers.get('x-sulla-call-id')).toBeNull();
    expect(deniedBody).not.toContain(invalidCapability);
    expect(deniedBody).not.toContain(repeatedId);
    expect(deniedLine).not.toContain(invalidCapability);
    expect(deniedLine).not.toContain(repeatedId);
    expect(vaultRequests).toHaveLength(2);
  });
});

async function openBridge(overrides: Omit<Partial<ProviderCliBridgeOptions>, 'broker'> & { broker?: FakeBroker }) {
  const provider = overrides.provider ?? 'codex';
  const timings: string[] = [];
  const lease = await new ProviderCliBridgeService(() => { throw new Error('no default broker in tests') }).create({
    context: overrides.context ?? context, provider, accountId: 'acct-1',
    logTiming: message => timings.push(message),
    ...overrides,
    broker: (overrides.broker ?? new FakeBroker()) as any,
  });
  leases.push(lease);
  const send = (body = '{"model":"gpt-5"}', path = provider === 'claude-code' ? '/v1/messages' : '/responses') => loopback.post(`${ lease.config.baseUrl }${ path }`,
    lease.config.environment.SULLA_PROVIDER_BRIDGE_TOKEN ?? lease.config.environment.ANTHROPIC_API_KEY ?? lease.config.environment.CLAUDE_CODE_OAUTH_TOKEN, body);
  return { lease, send, timings };
}

describe('Vault error serialization through the provider bridge', () => {
  it('keeps a deterministic OAuth HTTP 400 as provider_bridge_failed without a retry veto', async() => {
    const app = express();
    app.post('/v1/broker/execute-stream', (_request, _response, next) => {
      next(new LocalVaultError('invalid_upstream_response', 502, 'OAuth upstream rejected the request (HTTP 400)'));
    });
    new VaultErrorHandler().register(app);
    const server = app.listen(0, '127.0.0.1');
    try {
      await new Promise<void>(resolve => server.once('listening', resolve));
      const address = server.address();
      if (!address || typeof address === 'string') throw new Error('Synthetic Vault server did not bind');
      const serialized = await loopback.post(`http://127.0.0.1:${ address.port }/v1/broker/execute-stream`, 'synthetic-token', '{}');
      const transport = vi.fn(async() => serialized.clone());
      const client = new LocalVaultBrokerClient(
        'https://127.0.0.1:30135', { serviceId: 'sulla-tools', serviceToken: 'synthetic-token' }, transport, transport,
      );
      const { send } = await openBridge({ broker: client as unknown as FakeBroker });

      const response = await send();
      const body = await response.json() as { error?: { type?: string } };

      expect(response.status).toBe(502);
      expect(body.error?.type).toBe('provider_bridge_failed');
      expect(response.headers.get('x-should-retry')).toBeNull();
    } finally {
      server.closeAllConnections();
      await new Promise<void>(resolve => server.close(() => resolve()));
    }
  });
});

describe('provider bridge never falsely denies a healthy container job', () => {
  it.each(['codex', 'claude-code'] as const)('%s publishes bodyless run evidence and rejects sibling same-pod failures', async(provider) => {
    // risk: bodyless provider status disappears or a sibling same-pod failure contaminates this run's diagnostic
    const lines: string[] = [];
    const diagnostics = new ModelCliErrorDiagnostics(line => lines.push(line), () => 1_700_000_000_000, () => 'diagnostic-run');
    const run = diagnostics.start(provider);
    const requestContext = run.bridgeCorrelation.getTimingContext;
    const requestRunId = requestContext().runId;
    const requestIdentity = bridgeContext(provider);
    const sameRun = await openBridge({
      provider,
      context: requestIdentity,
      broker: new FakeBroker(async() => new Response(null, {
        status: 429, headers: { 'retry-after': '99999999' },
      })),
      runId: requestRunId,
      getTimingContext: requestContext,
    });
    const siblingRun = await openBridge({
      provider,
      context: requestIdentity,
      broker: new FakeBroker(async() => new Response(null, {
        status: 503, headers: { 'retry-after': '15' },
      })),
      runId: 'sibling-run',
      getTimingContext: () => ({ runId: 'sibling-run' }),
    });
    const evidenceEvents: Array<{ status: number; diagnosticCode?: string; retryAfterSeconds?: number; runId?: string }> = [];
    const unsubscribe = providerBridgeActivity.subscribeRetryDiagnosticEvidence(context.pod_id, event => {
      evidenceEvents.push(event);
      run.observeBridgeProviderEvidence({
        status: event.status,
        code: event.diagnosticCode,
        retryAfterSeconds: event.retryAfterSeconds,
        resetAfterSeconds: event.resetAfterSeconds,
      }, event.runId);
    });

    try {
      const response = await sameRun.send();
      await response.text();
      expect(response.status).toBe(429);
      run.retry(new CliFaultError('transport', 'synthetic transport failure'), 2);
      run.beginAttempt(2);

      const siblingResponse = await siblingRun.send();
      await siblingResponse.text();
      expect(siblingResponse.status).toBe(503);
      run.failed(new CliFaultError('process_exit', 'synthetic process exit'));
    } finally {
      unsubscribe();
    }

    const records = lines.map(line => JSON.parse(line.slice('[ModelCliError] '.length)));
    expect(requestRunId).toBe('diagnostic-run');
    expect(evidenceEvents).toMatchObject([
      { status: 429, retryAfterSeconds: 86_400, runId: 'diagnostic-run' },
      { status: 503, retryAfterSeconds: 15, runId: 'sibling-run' },
    ]);
    expect(records).toMatchObject([
      { runId: 'diagnostic-run', attempt: 1, phase: 'transport', outcome: 'retrying', reason: 'unknown', status: 429, retryAfterSeconds: 86_400 },
      { runId: 'diagnostic-run', attempt: 2, phase: 'process_exit', outcome: 'failed', reason: 'unknown' },
    ]);
    expect(records[1]).not.toHaveProperty('status');
  });

  it.each(['codex', 'claude-code'] as const)('%s enriches safe status evidence from the bounded body without changing streamed bytes', async(provider) => {
    // risk: bridge-body enrichment is dropped, leaks provider text, or changes bytes the CLI must receive
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const secret = 'sk-proj-loopback-fixture-secret';
    const upstreamBody = JSON.stringify({ error: {
      type: 'rate_limit_error', code: 'rate_limit_error', message: `Synthetic provider text ${ secret }`, resets_in_seconds: 75,
    } });
    const lines: string[] = [];
    const diagnostics = new ModelCliErrorDiagnostics(line => lines.push(line), () => 1_700_000_000_000, () => 'bridge-diagnostic-run');
    const run = diagnostics.start(provider);
    const requestContext = run.bridgeCorrelation.getTimingContext;
    const bridge = await openBridge({
      provider,
      context: bridgeContext(provider),
      broker: new FakeBroker(async() => new Response(upstreamBody, {
        status: 429,
        headers: { 'retry-after': '9', 'content-type': 'application/json' },
      })),
      runId: requestContext().runId,
      getTimingContext: requestContext,
    });
    const evidenceEvents: Array<{ status: number; diagnosticCode?: string; retryAfterSeconds?: number; resetAfterSeconds?: number; runId?: string }> = [];
    const unsubscribe = providerBridgeActivity.subscribeRetryDiagnosticEvidence(context.pod_id, event => {
      evidenceEvents.push(event);
      run.observeBridgeProviderEvidence({
        status: event.status,
        code: event.diagnosticCode,
        retryAfterSeconds: event.retryAfterSeconds,
        resetAfterSeconds: event.resetAfterSeconds,
      }, event.runId);
    });

    try {
      const response = await bridge.send();
      expect(response.status).toBe(429);
      expect(await response.text()).toBe(upstreamBody);
      run.retry(new CliFaultError('transport', 'synthetic bridge retry'), 2);
      const diagnosticText = lines.join('\n');
      const record = JSON.parse(lines[0].slice('[ModelCliError] '.length));

      expect(record).toMatchObject({
        cli: provider,
        runId: 'bridge-diagnostic-run',
        outcome: 'retrying',
        reason: 'request_rate',
        status: 429,
        code: 'rate_limit_error',
        retryAfterSeconds: 9,
        resetAfterSeconds: 75,
      });
      expect(evidenceEvents).toMatchObject([{
        status: 429,
        diagnosticCode: 'rate_limit_error',
        retryAfterSeconds: 9,
        resetAfterSeconds: 75,
        runId: 'bridge-diagnostic-run',
      }]);
      expect(diagnosticText).not.toContain(secret);
      expect(diagnosticText).not.toContain('Synthetic provider text');
      expect(bridge.timings.join('\n')).not.toContain(secret);
    } finally {
      unsubscribe();
    }
  });

  it.each([429, 503])('logs only safe bridge timing fields and retry-after for HTTP %i', async(status) => {
    // risk: provider error diagnostics accidentally persist bearer credentials or unbounded response content
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const secret = 'sk-proj-synthetic-secret-token';
    const orgId = 'org-SyntheticOrgId1234567890';
    const providerMessage = `${ secret } rate limit details in organization ${ orgId } ${ 'for the selected model '.repeat(30) } Bearer ${ secret }`;
    const broker = new FakeBroker(async() => new Response(JSON.stringify({ error: { message: providerMessage } }), {
      status,
      headers: { 'retry-after': '9' },
    }));
    const { send, timings } = await openBridge({ broker });
    const statuses: Array<{ status: number; reason?: string; retryAfterSeconds?: number }> = [];
    const unsubscribe = providerBridgeActivity.subscribeRetryStatus(context.pod_id, value => statuses.push(value));

    try {
      const response = await send();
      await response.text();

      const timing = timings.at(-1)!;
      expect(response.status).toBe(status);
      expect(timing).toContain(`status=${ status }`);
      expect(timing).toContain('retry_after=9s');
      expect(timing).toContain('path=/v1/responses');
      expect(timing).not.toContain('openai_reason=');
      expect(timing).not.toContain('rate limit details');
      expect(timing).not.toContain(secret);
      expect(timing).not.toContain(`Bearer ${ secret }`);
      expect(timing).not.toContain(orgId);
      expect(statuses[0]).toMatchObject({ status, retryAfterSeconds: 9 });
      expect(statuses.at(-1)).toMatchObject({ status, retryAfterSeconds: 9 });
      expect(statuses.at(-1)?.reason).toContain('rate limit details');
      expect(statuses.at(-1)?.reason).not.toContain(secret);
    } finally {
      unsubscribe();
    }
  });

  it('correlates bridge request timings with the owning turn id without logging response text', async() => {
    // risk: a bridge request cannot be joined to its turn or its streamed text leaks into perf.log
    const turnLines: string[] = [];
    const timing = new TurnTiming({
      clock: new SystemTurnTimingClock(),
      perfLog: { log: line => turnLines.push(line) },
      runId: 'run-bridge-test',
      surface: 'chat',
      provider: 'codex',
      model: null,
      threadId: 'thread-bridge-test',
    });
    const output = 'synthetic-visible-output';
    const sse = `event: response.output_text.delta\ndata: ${ JSON.stringify({ type: 'response.output_text.delta', delta: output }) }\n\n`;
    const broker = new FakeBroker(async() => new Response(sse, { status: 200, headers: { 'content-type': 'text/event-stream' } }));
    const { send, timings } = await openBridge({ runId: timing.runId, turnTiming: timing, broker });
    const response = await send();
    expect(await response.text()).toBe(sse);
    timing.finish('ok');

    const bridgeLine = timings.at(-1)!;
    const callId = bridgeLine.match(/\bcallId=([0-9a-f-]+)/)?.[1];
    expect(bridgeLine).toContain('runId=run-bridge-test');
    expect(callId).toBeTruthy();
    expect(bridgeLine).not.toContain(output);
    expect(bridgeLine).not.toContain('openai_reason=');
    const record = JSON.parse(turnLines[0].replace(/^\[TurnTiming\] /, ''));
    expect(record.providerRequests).toMatchObject([{ bridgeRequestId: callId, status: 200 }]);
    expect(record.providerRequests[0].firstByteMs).not.toBeNull();
    expect(record.providerRequests[0].firstTextMs).not.toBeNull();
    expect(record.providerRequests[0].endMs).not.toBeNull();
    expect(turnLines[0]).not.toContain(output);
  });

  it('refreshes run correlation on a reused bridge lease for each turn', async() => {
    // risk: a persistent container attributes later provider requests to the first turn’s sink
    const firstLines: string[] = [];
    const secondLines: string[] = [];
    const makeTiming = (runId: string, threadId: string, lines: string[]) => new TurnTiming({
      clock: new SystemTurnTimingClock(),
      perfLog: { log: line => lines.push(line) },
      runId,
      surface: 'chat',
      provider: 'codex',
      model: null,
      threadId,
    });
    const first = makeTiming('run-first', 'thread-first', firstLines);
    const second = makeTiming('run-second', 'thread-second', secondLines);
    let current = { runId: first.runId, turnTiming: first };
    const { send, timings } = await openBridge({ getTimingContext: () => current, broker: new FakeBroker() });

    const firstResponse = await send();
    await firstResponse.text();
    current = { runId: second.runId, turnTiming: second };
    const secondResponse = await send();
    await secondResponse.text();
    first.finish('ok');
    second.finish('ok');

    expect(timings[0]).toContain('runId=run-first');
    expect(timings[1]).toContain('runId=run-second');
    expect(JSON.parse(firstLines[0].replace(/^\[TurnTiming\] /, '')).providerRequests).toHaveLength(1);
    expect(JSON.parse(secondLines[0].replace(/^\[TurnTiming\] /, '')).providerRequests).toHaveLength(1);
    expect(firstLines[0]).toContain('thread-first');
    expect(secondLines[0]).toContain('thread-second');
  });

  it('forwards after a failed early OAuth refresh and logs only its fixed upkeep code', async() => {
    // risk: one failed precautionary Codex token refresh killed the whole worker with 502 provider_bridge_failed
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const broker = new FakeBroker();
    const { send, timings } = await openBridge({ broker, beforeUpstream: async() => { throw new Error('OAuth refresh failed: socket hang up') } });

    const response = await send();

    expect(response.status).toBe(200);
    expect(await response.text()).toBe('data: ok\n\n');
    expect(broker.calls).toHaveLength(1);
    expect(timings.at(-1)).toContain('status=200');
    expect(timings.at(-1)).toContain('upkeep=credential_upkeep_failed');
    expect(timings.at(-1)).not.toContain('OAuth refresh failed');
    expect(timings.at(-1)).not.toContain('socket hang up');
    expect(timings.at(-1)).not.toContain('provider_bridge_failed');
  });

  it('logs a job teardown mid-stream as a cancellation, not provider_bridge_failed', async() => {
    // risk: every job ending with an open stream inflated the provider_bridge_failed error count
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    const lifecycle = new AbortController();
    const encoder = new TextEncoder();
    // Like the real broker fetch, the open upstream stream errors when the bridge aborts it.
    const broker = new FakeBroker(async signal => new Response(new ReadableStream({
      start(controller) {
        controller.enqueue(encoder.encode('data: first\n\n'));
        signal?.addEventListener('abort', () => controller.error(new DOMException('This operation was aborted', 'AbortError')), { once: true });
      },
    }), { status: 200, headers: { 'content-type': 'text/event-stream' } }));
    const { send, timings } = await openBridge({ broker, signal: lifecycle.signal });

    const response = await send();
    const reader = response.body!.getReader();
    await reader.read();
    lifecycle.abort();
    await reader.read().catch(() => undefined);
    await vi.waitFor(() => expect(timings.some(line => line.includes('status=499'))).toBe(true));

    const line = timings.find(entry => entry.includes('status=499'))!;
    expect(line).toContain('callId=');
    expect((line.match(/failure=/g) ?? [])).toHaveLength(1);
    expect((line.match(/reason=/g) ?? [])).toHaveLength(1);
    expect((line.match(/stage=/g) ?? [])).toHaveLength(1);
    expect(line).toContain('failure=provider_bridge_cancelled reason=lifecycle_revoked stage=upstream_stream');
    expect(line).not.toContain('provider_bridge_failed');
    expect(error).not.toHaveBeenCalled();
  });

  it('writes one failure reason and stage when cancellation arrives before upstream headers', async() => {
    // risk: cancellation diagnostics duplicate a failure/reason/stage set and distort bridge failure counts
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const lifecycle = new AbortController();
    let markStarted!: () => void;
    const upstreamStarted = new Promise<void>(resolve => { markStarted = resolve });
    const broker = new FakeBroker(async signal => new Promise<Response>((_resolve, reject) => {
      markStarted();
      signal?.addEventListener('abort', () => reject(new DOMException('This operation was aborted', 'AbortError')), { once: true });
    }));
    const { send, timings } = await openBridge({ broker, signal: lifecycle.signal });

    const pending = send();
    await upstreamStarted;
    lifecycle.abort();
    const response = await pending;
    await response.text();

    const line = timings.at(-1)!;
    expect(response.status).toBe(403);
    expect((line.match(/failure=/g) ?? [])).toHaveLength(1);
    expect((line.match(/reason=/g) ?? [])).toHaveLength(1);
    expect((line.match(/stage=/g) ?? [])).toHaveLength(1);
    expect(line).toContain('failure=provider_bridge_cancelled');
    expect(line).toContain('reason=lifecycle_revoked');
  });

  it('answers a malformed body as a client error, not a bridge failure', async() => {
    // risk: CLI-side request bugs counted (and failed fast) as Sulla bridge failures
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const { send } = await openBridge({});
    const response = await send('{not json');
    const body = await response.json() as { error: { type: string; reason?: string } };
    expect(response.status).toBe(400);
    expect(body.error).toMatchObject({ type: 'invalid_provider_request', reason: 'invalid_json' });
  });

  it('splits failures by safe enum cause without logging free text', async() => {
    // risk: bridge failures cannot be separated by cause without leaking vault/provider error text
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const { send, timings } = await openBridge({ broker: new FakeBroker(async() => { throw new RangeError('boom sk-abc123 private detail') }) });
    const response = await send();
    const body = await response.json() as { error: { type: string; reason?: string } };
    expect(response.status).toBe(502);
    expect(body.error).toMatchObject({ type: 'provider_bridge_failed', reason: 'upstream_headers_RangeError' });
    expect(timings.at(-1)).toContain('status=502');
    expect(timings.at(-1)).toContain('failure=provider_bridge_failed');
    expect(timings.at(-1)).toContain('reason=upstream_headers_RangeError');
    expect(timings.at(-1)).toContain('stage=upstream_headers');
    expect(timings.at(-1)).not.toContain('boom');
    expect(timings.at(-1)).not.toContain('sk-abc123');
    expect(timings.at(-1)).not.toContain('private detail');
  });

  it('logs a route only when it matches the fixed provider route table', async() => {
    // risk: client-controlled path strings leak through BridgeTiming
    const { send, timings } = await openBridge({});
    const allowed = await send('{"model":"gpt-5"}', '/responses');
    expect(allowed.status).toBe(200);
    expect(timings.at(-1)).toContain('path=/v1/responses');

    const clientPath = '/client-supplied-secret-route';
    const denied = await send('{"model":"gpt-5"}', clientPath);
    expect(denied.status).toBe(404);
    expect(timings.at(-1)).not.toContain('path=');
    expect(timings.at(-1)).not.toContain(clientPath);
  });

  it('treats a bare fetch failure reaching the vault as transient', async() => {
    // risk: a dropped vault connection without an errno failed the worker instead of backing off
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const { send } = await openBridge({ broker: new FakeBroker(async() => { throw new TypeError('fetch failed') }) });
    const response = await send();
    expect(response.status).toBe(503);
    expect(response.headers.get('retry-after')).toBe('5');
  });

  it('passes a Codex model-not-on-account 400 through unchanged and records it without secrets', async() => {
    // risk: the provider's model refusal turned into a generic bridge 502/denial that looks like an outage
    const warnings: string[] = [];
    vi.spyOn(console, 'warn').mockImplementation((...args: unknown[]) => { warnings.push(args.map(String).join(' ')) });
    const secret = 'sk-proj-synthetic-secret-token';
    const upstreamBody = JSON.stringify({ error: {
      code:    'model_not_in_accessible_catalog',
      message: `The 'gpt-6.2-sol' model is not supported when using Codex with a ChatGPT account. ${ secret }`,
      type:    'invalid_request_error',
    } });
    const broker = new FakeBroker(async() => new Response(upstreamBody, { status: 400, headers: { 'content-type': 'application/json' } }));
    const { send, timings } = await openBridge({ broker });

    const response = await send('{"model":"gpt-6.2-sol"}');
    const text = await response.text();

    expect(response.status).toBe(400);
    expect(text).toBe(upstreamBody);
    const timing = timings.at(-1)!;
    expect(timing).toContain('status=400');
    expect(timing).toContain('failure=model_not_in_accessible_catalog');
    expect(timing).not.toContain(secret);
    const refusal = warnings.find(line => line.includes('refused the model'));
    expect(refusal).toContain('model=gpt-6.2-sol');
    expect(refusal).not.toContain(secret);
  });

  it('does not label an unrelated Codex 400 as a model refusal', async() => {
    // risk: every bad request mis-reported as "model not on account"
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const broker = new FakeBroker(async() => new Response(JSON.stringify({ error: { code: 'invalid_value', message: 'bad tool schema' } }), { status: 400 }));
    const { send, timings } = await openBridge({ broker });

    const response = await send();
    await response.text();

    expect(response.status).toBe(400);
    expect(timings.at(-1)).not.toContain('model_not_in_accessible_catalog');
  });

  it('logs a Codex 429 plan usage cap by its code token and reset, never its message text', async() => {
    // risk: a ChatGPT plan cap indistinguishable from a short rate limit in logs, or provider text/secrets leaking into perf.log
    const warnings: string[] = [];
    vi.spyOn(console, 'warn').mockImplementation((...args: unknown[]) => { warnings.push(args.map(String).join(' ')) });
    const secret = 'sk-proj-synthetic-secret-token';
    const upstreamBody = JSON.stringify({ error: {
      type:              'usage_limit_reached',
      message:           `The usage limit has been reached ${ secret }`,
      plan_type:         'plus',
      resets_in_seconds: 1800,
    } });
    const broker = new FakeBroker(async() => new Response(upstreamBody, { status: 429, headers: { 'content-type': 'application/json' } }));
    const { send, timings } = await openBridge({ broker });

    const response = await send();
    const text = await response.text();

    expect(response.status).toBe(429);
    expect(text).toBe(upstreamBody);
    const timing = timings.at(-1)!;
    expect(timing).toContain('openai_code=usage_limit_reached');
    expect(timing).toContain('failure=usage_limit');
    expect(timing).toContain('resets_in=1800s');
    expect(timing).not.toContain('usage limit has been reached');
    expect(timing).not.toContain(secret);
    const line = warnings.find(warning => warning.includes('openai_code='));
    expect(line).toContain('openai_code=usage_limit_reached');
    expect(line).not.toContain(secret);
  });

  it('logs a Codex 429 rate_limit_exceeded with retry-after and no usage-cap label', async() => {
    // risk: a short rate limit mislabelled as a plan cap (or vice versa) in the diagnostics we triage outages from
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const broker = new FakeBroker(async() => new Response(JSON.stringify({ error: {
      code:    'rate_limit_exceeded',
      type:    'requests',
      message: 'Rate limit reached for gpt-5 in organization org-SyntheticOrgId1234567890 on requests per min. Please try again in 9s.',
    } }), { status: 429, headers: { 'retry-after': '9' } }));
    const { send, timings } = await openBridge({ broker });

    const response = await send();
    await response.text();

    const timing = timings.at(-1)!;
    expect(timing).toContain('status=429');
    expect(timing).toContain('retry_after=9s');
    expect(timing).toContain('openai_code=rate_limit_exceeded');
    expect(timing).not.toContain('usage_limit');
    expect(timing).not.toContain('org-SyntheticOrgId1234567890');
    expect(timing).not.toContain('Rate limit reached');
  });

  it('drops a provider error code that is free text instead of a short token', async() => {
    // risk: a hostile or malformed upstream body smuggling text or credentials into logs through error.code
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const secret = 'sk-proj-synthetic-secret-token';
    const broker = new FakeBroker(async() => new Response(JSON.stringify({ error: {
      code:    `slow down ${ secret }`,
      message: 'busy',
    } }), { status: 429 }));
    const { send, timings } = await openBridge({ broker });

    const response = await send();
    await response.text();

    const timing = timings.at(-1)!;
    expect(timing).toContain('status=429');
    expect(timing).not.toContain('openai_code=');
    expect(timing).not.toContain(secret);
    expect(timing).not.toContain('slow down');
  });
});

describe('Claude Code non-streaming fallback after Vault stream denial', () => {
  it('allows one stream:false fallback to reach Vault and receive the fixed denial', async() => {
    // risk: Claude Code retries a mid-stream terminal Vault denial without the Vault stopping the second request.
    const broker = new TerminalVaultRejectionBroker();
    const { send } = await openBridge({
      provider: 'claude-code',
      context: bridgeContext('claude-code'),
      broker,
    });
    const streamedBody = JSON.stringify({
      model: 'claude-3-7-sonnet-20250219',
      max_tokens: 32,
      messages: [{ role: 'user', content: 'Synthetic loopback replay prompt' }],
      stream: true,
    });
    const replayBody = JSON.stringify({
      model: 'claude-3-7-sonnet-20250219',
      max_tokens: 32,
      messages: [{ role: 'user', content: 'Synthetic loopback replay prompt' }],
      stream: false,
    });

    const streamed = await send(streamedBody);
    const streamedText = await streamed.text();
    const replay = await send(replayBody);
    const replayBodyText = await replay.text();

    expect(streamed.status).toBe(200);
    expect(streamedText).toContain('event: error');
    expect(replay.status).toBe(502);
    expect(replay.headers.get('x-should-retry')).toBe('false');
    expect(JSON.parse(replayBodyText)).toMatchObject({
      type: 'error',
      error: { type: 'invalid_request_error' },
      retryable: false,
    });
    expect(broker.calls).toHaveLength(2);
  });
});

describe('Vault stream error dispatch', () => {
  const request = {
    claims: { sub: 'principal-1', agent_id: 'agent-1', pod_id: 'pod-1' },
    operation: 'provider.cli',
    ref: { integrationId: 'anthropic', accountId: 'synthetic' },
    url: 'https://api.anthropic.com/v1/messages',
    method: 'POST',
    body: { model: 'synthetic', stream: true },
    injections: [],
  } as Parameters<LocalVaultBrokerClient['executeProviderStream']>[0];

  it('dispatches trusted approval_required 428 through the normal stream error handler', async() => {
    // risk: the stream wrapper must not bypass the owner's approval flow for a trusted Vault denial.
    const transport = vi.fn(async() => Response.json({ error: 'approval_required', message: 'operation-17', operationId: 'operation-17' }, {
      status: 428,
      headers: { 'x-sulla-vault-error': 'approval_required' },
    }));
    const client = new LocalVaultBrokerClient('https://127.0.0.1:30135', { serviceId: 'sulla-tools', serviceToken: 'fixture' }, transport, transport);

    await expect(client.executeProviderStream(request, undefined, '123e4567-e89b-42d3-a456-426614174000')).rejects.toBeInstanceOf(VaultApprovalRequiredError);
    expect(transport).toHaveBeenCalledTimes(1);
  });

  it('invalidates the cached principal on a trusted invalid_caller_identity 403', async() => {
    // risk: a stale signed principal must be invalidated when a streamed broker call is denied.
    const invalidatePrincipal = vi.fn();
    const transport = vi.fn(async() => Response.json({ error: 'invalid_caller_identity', message: 'Broker principal is not unlocked' }, {
      status: 403,
      headers: { 'x-sulla-vault-error': 'invalid_caller_identity' },
    }));
    const client = new LocalVaultBrokerClient(
      'https://127.0.0.1:30135', { serviceId: 'sulla-tools', serviceToken: 'fixture' }, transport, transport, invalidatePrincipal,
    );

    await expect(client.executeProviderStream(request, undefined, '123e4567-e89b-42d3-a456-426614174000')).rejects.toMatchObject({
      code: 'invalid_caller_identity', status: 403,
    });
    expect(invalidatePrincipal).toHaveBeenCalledTimes(1);
  });
});
