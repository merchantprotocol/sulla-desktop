// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';

import { afterEach, describe, expect, it, vi } from 'vitest';

import { BrokerAuditRecorder } from '../../../../../../services/sulla-vault/src/localAuthority/BrokerAuditRecorder.js';
import { LocalVaultError } from '../../../../../../services/sulla-vault/src/localAuthority/LocalVaultError.js';
import { TwilioAuthority } from '../../../../../../services/sulla-vault/src/localAuthority/TwilioAuthority.js';
import { TwilioRetryPolicy } from '../../../../../../services/sulla-vault/src/localAuthority/TwilioRetryPolicy.js';
import { UpstreamHttpClient } from '../../../../../../services/sulla-vault/src/localAuthority/UpstreamHttpClient';

import type { BrokerExecuteRequest, BrokerExecuteResponse } from '../../../../../../services/sulla-vault/src/contracts.js';
import type { LocalAuthorityHost } from '../../../../../../services/sulla-vault/src/localAuthority/LocalAuthorityHost.js';
import type { ItemRow } from '../../../../../../services/sulla-vault/src/localAuthority/LocalAuthorityTypes.js';

const connector = vi.hoisted(() => ({ request: vi.fn() }));
vi.mock('node:https', () => ({ default: { request: connector.request }, request: connector.request }));

const USER_ID = '00000000-0000-4000-8000-000000000001';
const ACCOUNT_SID = 'AC11111111111111111111111111111111';
const API_KEY_SID = `${ 'SK' }${ '1'.repeat(32) }`;
const API_KEY_SECRET = 'SyntheticRetryKeySecret1234567890';
const PHONE_SID = 'PN33333333333333333333333333333333';
const PINNED_ADDRESS = { address: '93.184.216.34', family: 4 as const };

function fakeHttpsConnector(onFirstFailure: () => void, peerRequests: { count: number }) {
  connector.request.mockImplementation((_options: unknown, onResponse: (response: unknown) => void) => {
    const attempt = connector.request.mock.calls.length;
    const request = Object.assign(new EventEmitter(), {
      reusedSocket: false,
      destroyed: false,
      write: vi.fn(),
      end: vi.fn(() => {
        queueMicrotask(() => {
          if (attempt === 1) {
            onFirstFailure();
            request.emit('error', Object.assign(new Error('synthetic pre-TLS refusal'), {
              code: 'ECONNREFUSED',
              syscall: 'connect',
            }));
            return;
          }
          const socket = new EventEmitter();
          request.emit('socket', socket);
          socket.emit('secureConnect');
          peerRequests.count++;
          const response = new PassThrough() as PassThrough & { statusCode?: number; headers?: Record<string, string> };
          response.statusCode = 200;
          response.headers = { 'content-type': 'application/json' };
          onResponse(response);
          setImmediate(() => response.end('{"ok":true}'));
        });
      }),
      destroy: vi.fn((error?: Error) => {
        request.destroyed = true;
        if (error) queueMicrotask(() => request.emit('error', error));
        return request;
      }),
    });
    return request;
  });
}

function makeUpstreamClient() {
  const host = {
    generation: 1,
    inFlight: new Set(),
    requireGeneration: vi.fn(),
    brokerRedirectPolicy: { allowsGitHubLogRedirect: vi.fn(() => false) },
  } as unknown as LocalAuthorityHost;
  const resolver = { resolve: vi.fn(() => Promise.resolve([PINNED_ADDRESS])) };
  const client = new UpstreamHttpClient(host, resolver as never);
  const target = Object.assign(new URL(`https://api.twilio.com/2010-04-01/Accounts/${ ACCOUNT_SID }/Messages.json`), {
    pinnedAddress: PINNED_ADDRESS.address,
    pinnedFamily: PINNED_ADDRESS.family,
    pinnedAddresses: [PINNED_ADDRESS],
  });
  return { client, resolver, target };
}

interface RetryFixtureOptions {
  responses: Array<BrokerExecuteResponse | Error | (() => BrokerExecuteResponse | Error)>;
  startNow?: number;
}

function createRetryFixture(options: RetryFixtureOptions) {
  let currentNow = options.startNow ?? Date.parse('2026-12-17T12:00:00Z');
  const waitCalls: number[] = [];
  const sendCalls: Array<{ method: string; allowPreTlsRetries?: boolean }> = [];
  const auditRows: Record<string, unknown>[] = [];
  const queue = [...options.responses];

  const state = {
    revision: 1,
    secret: API_KEY_SECRET,
    policy: {
      mode: 'agents',
      level: 'autofill',
      agents: [] as string[],
      sites: ['api.twilio.com', 'messaging.twilio.com', 'voice.twilio.com', 'trusthub.twilio.com', 'lookups.twilio.com'],
      expiresAt: null,
      askFirst: false,
      allowServerAgents: false,
    },
  };

  const hostParts: Record<string, unknown> = {
    upstream: {
      validateTarget: vi.fn(async(raw: string) => new URL(raw)),
      send: vi.fn(async(
        _target: URL,
        method: string,
        _headers: Record<string, string>,
        _body: unknown,
        _responseType?: string,
        _generation?: number,
        _maxRequestBytes?: number,
        _timeline?: unknown,
        _signal?: AbortSignal,
        allowPreTlsRetries?: boolean,
      ): Promise<BrokerExecuteResponse> => {
        sendCalls.push({ method, allowPreTlsRetries });
        const next = queue.shift();
        const outcome = typeof next === 'function' ? next() : next;
        if (outcome instanceof Error) throw outcome;
        return outcome ?? { status: 200, headers: { 'content-type': 'application/json' }, body: '{"ok":true}' };
      }),
    },
  };

  const host = {
    generation: 1,
    requireKeys: () => ({ userId: USER_ID, userKey: new Uint8Array([1]) }),
    requireGeneration: vi.fn(),
    itemRepository: {
      findOwnedIntegrationAccount: vi.fn(async() => ({
        rows: [{
          id: 'twilio-retry-item',
          owner_user_id: USER_ID,
          collection_id: null,
          ciphertext: { version: 1, ciphertext: 'cipher' },
          encrypted_item_key: { version: 1, ciphertext: 'key' },
          agent_policy: state.policy,
          revision: state.revision,
        } as unknown as ItemRow],
      })),
    },
    openItemText: vi.fn(async() => JSON.stringify({
      type: 'apiKey',
      name: 'Retry Account',
      agentPolicy: state.policy,
      integration: {
        integrationId: 'twilio',
        accountId: 'alpha',
        properties: {
          account_sid: ACCOUNT_SID,
          api_key_sid: API_KEY_SID,
          api_key_secret: state.secret,
          region: 'us1',
          connection_status: 'connected',
        },
      },
    })),
    outboundAudit: {
      record: (row: Record<string, unknown>) => auditRows.push(row),
    },
    parts: hostParts,
  } as unknown as LocalAuthorityHost;
  hostParts.brokerAudit = new BrokerAuditRecorder(host);

  const wait = vi.fn(async(ms: number) => {
    waitCalls.push(ms);
    currentNow += ms;
  });
  const now = () => currentNow;
  const authority = new TwilioAuthority(host, wait, now);

  const request = (overrides: Partial<BrokerExecuteRequest> = {}): BrokerExecuteRequest => ({
    claims: {
      sub: USER_ID,
      agent_id: 'synthetic-agent',
      pod_id: 'synthetic-pod',
      credential_scope: { integration_id: 'twilio', account_id: 'alpha' },
    },
    operation: 'twilio.api',
    ref: { integrationId: 'twilio', accountId: 'alpha' },
    url: `https://api.twilio.com/2010-04-01/Accounts/${ ACCOUNT_SID }/Messages.json`,
    method: 'GET',
    injections: [],
    responseType: 'json',
    twilio: { action: 'list_messages', deadlineAt: currentNow + 15_000 },
    ...overrides,
  });

  return { authority, state, waitCalls, sendCalls, auditRows, request, getNow: () => currentNow };
}

afterEach(() => {
  vi.clearAllMocks();
  vi.restoreAllMocks();
});

describe('TwilioAuthority retry and at-most-once write semantics', () => {
  // Story: Idempotent Twilio GET calls retry up to 3 total attempts on 429/502/503/504 within the deadline budget
  // Asked: 2026-12-17 · Source: /mnt/sulla-files/Projects/sulla-desktop/ACCEPTANCE-twilio-cli-tools.md (Criterion 6)
  // Catches: failing transient GET reads on the first 429/5xx or retrying beyond the 3-attempt bound
  it('retries GET up to 3 attempts on 429/502/503/504 using fake clock and wait, honoring Retry-After', async() => {
    const f = createRetryFixture({
      responses: [
        { status: 429, headers: { 'retry-after': '2' }, body: '{"message":"rate limited"}' },
        { status: 503, headers: {}, body: '{"message":"unavailable"}' },
        { status: 200, headers: { 'content-type': 'application/json' }, body: '{"messages":[]}' },
      ],
    });

    const response = await f.authority.execute(f.request());
    expect(response.status).toBe(200);
    expect(response.body).toEqual({ messages: [] });
    expect(f.sendCalls).toHaveLength(3);
    expect(f.sendCalls.every(call => call.allowPreTlsRetries === true)).toBe(true);
    expect(f.waitCalls).toEqual([2_000, 2_000]);

    // Exhausted 3 attempts returns the final 504 without attempting a 4th request.
    const exhausted = createRetryFixture({
      responses: [
        { status: 502, headers: {}, body: '{"message":"bad gateway"}' },
        { status: 504, headers: {}, body: '{"message":"timeout"}' },
        { status: 504, headers: {}, body: '{"message":"still timing out"}' },
        { status: 200, headers: {}, body: '{"should":"not be reached"}' },
      ],
    });
    const finalRes = await exhausted.authority.execute(exhausted.request());
    expect(finalRes.status).toBe(504);
    expect(exhausted.sendCalls).toHaveLength(3);
    expect(exhausted.waitCalls).toEqual([1_000, 2_000]);
  });

  // Story: Idempotent Twilio GET calls retry transient transport errors up to 3 attempts and fail cleanly if still unreachable
  // Asked: 2026-12-17 · Source: /mnt/sulla-files/Projects/sulla-desktop/ACCEPTANCE-twilio-cli-tools.md (Criterion 6)
  // Catches: dropping transient 502 transport failures on GET or looping past 3 attempts
  it('retries GET on transient transport errors up to 3 attempts then throws 502 upstream_unavailable', async() => {
    const recovered = createRetryFixture({
      responses: [
        new LocalVaultError('upstream_failed', 502, 'ECONNRESET'),
        { status: 200, headers: { 'content-type': 'application/json' }, body: '{"ok":true}' },
      ],
    });
    const ok = await recovered.authority.execute(recovered.request());
    expect(ok.status).toBe(200);
    expect(recovered.sendCalls).toHaveLength(2);
    expect(recovered.waitCalls).toEqual([1_000]);

    const failed = createRetryFixture({
      responses: [
        new LocalVaultError('upstream_failed', 502, 'ECONNRESET'),
        new LocalVaultError('upstream_unavailable', 502, 'ETIMEDOUT'),
        new LocalVaultError('upstream_failed', 502, 'ECONNRESET'),
      ],
    });
    await expect(failed.authority.execute(failed.request())).rejects.toMatchObject({
      code: 'upstream_unavailable',
      status: 502,
    });
    expect(failed.sendCalls).toHaveLength(3);
    expect(failed.waitCalls).toEqual([1_000, 2_000]);
  });

  // Story: Twilio GET retries respect sanitized Retry-After hints and stop when the wait would exceed the deadline budget
  // Asked: 2026-12-17 · Source: /mnt/sulla-files/Projects/sulla-desktop/ACCEPTANCE-twilio-cli-tools.md (Criterion 6)
  // Catches: sleeping past the caller deadline or propagating raw unsanitized Retry-After headers on 429
  it('does not wait past deadline budget and returns sanitized retry-after on 429', async() => {
    const f = createRetryFixture({
      responses: [
        { status: 429, headers: { 'retry-after': '12' }, body: '{"message":"too many requests"}' },
      ],
    });
    const res = await f.authority.execute(f.request({
      twilio: { action: 'list_messages', deadlineAt: f.getNow() + 5_000 },
    }));

    expect(res.status).toBe(429);
    expect(res.headers['retry-after']).toBe('12');
    expect(f.sendCalls).toHaveLength(1);
    expect(f.waitCalls).toHaveLength(0);

    // Malformed Retry-After is sanitized to a safe positive integer seconds value on 429.
    const malformed = createRetryFixture({
      responses: [
        { status: 429, headers: { 'retry-after': 'not-a-valid-date\r\nX-Injected: 1' }, body: '{"message":"rate limited"}' },
        { status: 429, headers: { 'retry-after': 'not-a-valid-date' }, body: '{"message":"rate limited"}' },
        { status: 429, headers: { 'retry-after': 'not-a-valid-date' }, body: '{"message":"rate limited"}' },
      ],
    });
    const malformedRes = await malformed.authority.execute(malformed.request());
    expect(malformedRes.status).toBe(429);
    expect(malformedRes.headers['retry-after']).toMatch(/^\d+$/);
  });

  // Story: TwilioAuthority re-validates the Vault item revision and policy before every retry so revoked or rotated credentials are never reused
  // Asked: 2026-12-17 · Source: /mnt/sulla-files/Projects/sulla-desktop/ACCEPTANCE-twilio-cli-tools.md (Criteria 2, 6)
  // Catches: retrying with a stale credential revision or after agent access was revoked mid-flight
  it('re-checks current credential revision and policy before retrying a GET', async() => {
    const f = createRetryFixture({
      responses: [
        () => {
          f.state.revision = 2;
          return { status: 503, headers: {}, body: '{"message":"retry"}' };
        },
        { status: 200, headers: {}, body: '{"should":"not happen"}' },
      ],
    });

    await expect(f.authority.execute(f.request())).rejects.toMatchObject({
      code: 'invalid_operation',
      status: 409,
    });
    expect(f.sendCalls).toHaveLength(1);
    expect(f.waitCalls).toEqual([1_000]);

    const revoked = createRetryFixture({
      responses: [
        () => {
          revoked.state.policy = { ...revoked.state.policy, level: 'metadata' };
          return { status: 503, headers: {}, body: '{"message":"retry"}' };
        },
        { status: 200, headers: {}, body: '{"should":"not happen"}' },
      ],
    });

    await expect(revoked.authority.execute(revoked.request())).rejects.toMatchObject({
      code: 'policy_denied',
      status: 403,
    });
    expect(revoked.sendCalls).toHaveLength(1);
  });

  // Story: Non-idempotent Twilio writes (POST/PUT/PATCH/DELETE) attempt at most once to prevent duplicate calls, texts, or charges
  // Asked: 2026-12-17 · Source: /mnt/sulla-files/Projects/sulla-desktop/ACCEPTANCE-twilio-cli-tools.md (Brief Amendment 2026-12-17 4:27 PM PT, Criterion 6, Break-it Charter)
  // Catches: retrying POST/PUT/PATCH/DELETE on 429/503/transport error, causing double-dials, double-texts, or duplicate number purchases
  it('attempts POST, PUT, PATCH, and DELETE at most once (allowPreTlsRetries: false), returning 429 with sanitized retry-after or 502 twilio_write_outcome_unknown', async() => {
    // 1. POST 429: zero retries, sanitized retry-after, allowPreTlsRetries === false.
    const postRateLimited = createRetryFixture({
      responses: [
        { status: 429, headers: { 'retry-after': '7' }, body: '{"message":"slow down"}' },
        { status: 200, headers: {}, body: '{"sid":"SM_SHOULD_NOT_SEND"}' },
      ],
    });
    const postRes = await postRateLimited.authority.execute(postRateLimited.request({
      method: 'POST',
      body: { To: '+15559990000', From: '+15551110001', Body: 'Once only' },
      twilio: { action: 'send_message', deadlineAt: postRateLimited.getNow() + 15_000 },
    }));
    expect(postRes.status).toBe(429);
    expect(postRes.headers['retry-after']).toBe('7');
    expect(postRes.headers['x-sulla-twilio-write']).toBe('true');
    expect(postRateLimited.sendCalls).toEqual([{ method: 'POST', allowPreTlsRetries: false }]);
    expect(postRateLimited.waitCalls).toHaveLength(0);

    // 2. POST 503: zero retries.
    const post503 = createRetryFixture({
      responses: [
        { status: 503, headers: {}, body: '{"message":"unavailable"}' },
      ],
    });
    const post503Res = await post503.authority.execute(post503.request({
      method: 'POST',
      url: `https://api.twilio.com/2010-04-01/Accounts/${ ACCOUNT_SID }/Calls.json`,
      body: { To: '+15559990000', From: '+15551110001', Url: 'https://example.invalid/twiml' },
      twilio: { action: 'make_call', deadlineAt: post503.getNow() + 15_000 },
    }));
    expect(post503Res.status).toBe(503);
    expect(post503.sendCalls).toEqual([{ method: 'POST', allowPreTlsRetries: false }]);
    expect(post503.waitCalls).toHaveLength(0);

    // 3. Post-dispatch transport failures on POST, PUT, and DELETE return 502 twilio_write_outcome_unknown without retry.
    const writeCases: Array<Partial<BrokerExecuteRequest>> = [
      {
        method: 'POST',
        url: `https://api.twilio.com/2010-04-01/Accounts/${ ACCOUNT_SID }/Messages.json`,
        body: { To: '+15559990000', From: '+15551110001', Body: 'Hello' },
        twilio: { action: 'send_message' },
      },
      {
        method: 'PUT',
        url: 'https://trusthub.twilio.com/v1/TrustProducts/BU11111111111111111111111111111111',
        body: { FriendlyName: 'Updated' },
        twilio: { action: 'raw_request' },
      },
      {
        method: 'PATCH',
        url: 'https://messaging.twilio.com/v1/Services/MG11111111111111111111111111111111',
        body: { friendly_name: 'Patched' },
        bodyEncoding: 'json',
        twilio: { action: 'raw_request' },
      },
      {
        method: 'DELETE',
        url: `https://api.twilio.com/2010-04-01/Accounts/${ ACCOUNT_SID }/IncomingPhoneNumbers/${ PHONE_SID }.json`,
        twilio: { action: 'release_number', confirm: true },
      },
    ];

    // PATCH 429 must also never retry.
    const patchRateLimited = createRetryFixture({
      responses: [
        { status: 429, headers: { 'retry-after': '4' }, body: '{"message":"slow down"}' },
        { status: 200, headers: {}, body: '{"sid":"MG_SHOULD_NOT_SEND"}' },
      ],
    });
    const patch429 = await patchRateLimited.authority.execute(patchRateLimited.request({
      method: 'PATCH',
      url: 'https://messaging.twilio.com/v1/Services/MG11111111111111111111111111111111',
      body: { friendly_name: 'Patched' },
      bodyEncoding: 'json',
      twilio: { action: 'raw_request', deadlineAt: patchRateLimited.getNow() + 15_000 },
    }));
    expect(patch429.status).toBe(429);
    expect(patch429.headers['retry-after']).toBe('4');
    expect(patch429.headers['x-sulla-twilio-write']).toBe('true');
    expect(patchRateLimited.sendCalls).toEqual([{ method: 'PATCH', allowPreTlsRetries: false }]);
    expect(patchRateLimited.waitCalls).toHaveLength(0);

    for (const writeCase of writeCases) {
      const f = createRetryFixture({
        responses: [new LocalVaultError('upstream_failed', 502, 'socket hang up after dispatch')],
      });
      await expect(f.authority.execute(f.request({
        ...writeCase,
        twilio: { ...writeCase.twilio, deadlineAt: f.getNow() + 15_000 },
      }))).rejects.toMatchObject({
        code: 'twilio_write_outcome_unknown',
        status: 502,
      });
      expect(f.sendCalls).toEqual([{ method: writeCase.method!, allowPreTlsRetries: false }]);
      expect(f.waitCalls).toHaveLength(0);
    }
  });

  // Story: TwilioRetryPolicy grants a 60s extended deadline for download_recording and list_usage and 30s default deadline for standard actions
  // Asked: 2026-12-17 · Source: /mnt/sulla-files/Projects/sulla-desktop/ACCEPTANCE-twilio-cli-tools.md (Brief Amendment 2026-12-17 4:27 PM PT, Criteria 3, 6)
  // Catches: cutting off large recording downloads or usage reports at the 30s default deadline or inflating standard call budgets
  it('applies 60s deadline budget for download_recording and list_usage and 30s default for standard actions', () => {
    const policy = new TwilioRetryPolicy();
    expect(policy.budgetForAction('download_recording')).toBe(60_000);
    expect(policy.budgetForAction('list_usage')).toBe(60_000);
    expect(policy.budgetForAction('list_messages')).toBe(30_000);
    expect(policy.budgetForAction('make_call')).toBe(30_000);
    expect(policy.budgetForAction(undefined)).toBe(30_000);
  });
});

describe('Twilio upstream connector pre-TLS retry admission', () => {
  // Story: UpstreamHttpClient honors allowPreTlsRetries: false for Twilio writes so a write never reconnects after policy revocation
  // Asked: 2026-12-17 · Source: /mnt/sulla-files/Projects/sulla-desktop/ACCEPTANCE-twilio-cli-tools.md (Criterion 6)
  // Catches: HTTPS connector silently reconnecting a Twilio POST write on pre-TLS failure when allowPreTlsRetries is false
  it('does not reconnect a Twilio POST write when allowPreTlsRetries is false, while keeping bounded pre-TLS reconnects for GET', async() => {
    const writePeerRequests = { count: 0 };
    let policyActive = true;
    fakeHttpsConnector(() => { policyActive = false; }, writePeerRequests);
    const { client, resolver, target } = makeUpstreamClient();

    await expect(client.send(
      target,
      'POST',
      {},
      new URLSearchParams({ To: '+15559990000', Body: 'Synthetic' }),
      'text',
      1,
      undefined,
      undefined,
      undefined,
      false,
    )).rejects.toMatchObject({ code: 'upstream_failed' });

    expect(policyActive).toBe(false);
    expect(connector.request).toHaveBeenCalledTimes(1);
    expect(resolver.resolve).not.toHaveBeenCalled();
    expect(writePeerRequests.count).toBe(0);

    vi.clearAllMocks();
    const readPeerRequests = { count: 0 };
    fakeHttpsConnector(() => {}, readPeerRequests);
    const readClient = makeUpstreamClient();

    const result = await readClient.client.send(
      readClient.target,
      'GET',
      {},
      undefined,
      'json',
      1,
      undefined,
      undefined,
      undefined,
      true,
    );

    expect(result).toMatchObject({ status: 200, body: { ok: true } });
    expect(connector.request).toHaveBeenCalledTimes(2);
    expect(readClient.resolver.resolve).toHaveBeenCalledWith('api.twilio.com', { fresh: true });
    expect(readPeerRequests.count).toBe(1);
  });
});
