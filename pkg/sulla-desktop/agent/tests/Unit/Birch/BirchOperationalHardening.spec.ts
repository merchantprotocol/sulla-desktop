// SPDX-License-Identifier: GPL-2.0-or-later
// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// "Sulla" is a trademark. See TRADEMARK.md.

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('electron', () => {
  const app = { getPath: () => '/tmp', getVersion: () => '0.0.0-test', isPackaged: false, on: vi.fn(), once: vi.fn() };
  const ipcMain = { handle: vi.fn(), on: vi.fn(), removeHandler: vi.fn() };
  const BrowserWindow = { getAllWindows: () => [] };
  const shell = { openExternal: vi.fn(async() => undefined) };
  const safeStorage = { isEncryptionAvailable: () => false };
  const session = { defaultSession: {} };
  const webContents = { getAllWebContents: () => [] };
  return {
    default: { app, ipcMain, BrowserWindow, shell, safeStorage, session, webContents },
    app,
    ipcMain,
    BrowserWindow,
    shell,
    safeStorage,
    session,
    webContents,
  };
});

import {
  BirchAccountResolver,
  BirchAuthTransport,
  BirchErrorSanitizer,
  BirchMcpClient,
  BirchRetryPolicy,
  BirchSessionStore,
  BirchUpstreamError,
  type BirchBrokerPort,
  type BirchIntegrationAccountPort,
  type BirchOAuthRefreshPort,
} from '../../../integrations/birch';
import type { IntegrationAccount } from '../../../services/IntegrationService';
import { BirchCallWorker } from '../../../tools/birch/BirchCallWorker';
import { birchToolManifests } from '../../../tools/birch/manifests';
import type { ToolExecutionContext } from '../../../tools/executionContext';
import { toolDecisionPort, type ToolDecisionPort } from '../../../tools/toolDecisionPort';
import type { BrokerExecuteRequest } from '../../../../vault-broker';

const SYNTHETIC_SECRET_TOKEN = 'birch_tok_SYNTHETIC_HARDENING_SECRET_999';

function makeContext(accountId?: string): ToolExecutionContext {
  return {
    v:          1,
    iss:        'sulla-desktop',
    aud:        'sulla-tools',
    sub:        'synthetic-user-id',
    agent_id:   'birch-hardening-test-agent',
    pod_id:     'pod-test-1',
    thread_id:  'thread-birch-hardening-1',
    scopes:     ['birch:*'],
    iat:        1_700_000_000,
    exp:        1_700_003_600,
    jti:        'synthetic-jti',
    request_id: 'synthetic-req-hardening-1',
    ...(accountId
      ? { credential_scope: { integration_id: 'birch', account_id: accountId } }
      : {}),
  };
}

function makeAccount(accountId: string, label = accountId, connected = true, active = true): IntegrationAccount {
  return {
    integration_id: 'birch',
    account_id:     accountId,
    label,
    connected,
    active,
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

function makeCancelTrackableResponse(
  bodyText: string,
  status: number,
  headers: Record<string, string> = {},
): { response: Response; cancelled: () => boolean } {
  let wasCancelled = false;
  const encoder = new TextEncoder();
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(encoder.encode(bodyText));
      controller.close();
    },
    cancel() {
      wasCancelled = true;
    },
  });

  return {
    response:  new Response(stream, { status, headers }),
    cancelled: () => wasCancelled,
  };
}

function parseToolPayload(result: { result?: unknown }): Record<string, unknown> {
  return JSON.parse(String(result.result ?? '{}')) as Record<string, unknown>;
}

class SyntheticAccountsPort implements BirchIntegrationAccountPort {
  constructor(
    public accounts: IntegrationAccount[],
    public activeAccountId = accounts.find(a => a.active)?.account_id ?? '',
  ) {}

  async getAccounts(): Promise<IntegrationAccount[]> {
    return this.accounts.map(a => ({ ...a }));
  }

  async getActiveAccountId(): Promise<string> {
    return this.activeAccountId;
  }
}

class SyntheticBrokerPort implements BirchBrokerPort {
  readonly requests: BrokerExecuteRequest[] = [];
  readonly signals: Array<AbortSignal | undefined> = [];

  constructor(
    private readonly responder: (
      request: BrokerExecuteRequest,
      signal: AbortSignal | undefined,
      attemptIndex: number,
    ) => Promise<Response>,
  ) {}

  requestFor(ctx: ToolExecutionContext, request: Omit<BrokerExecuteRequest, 'claims'>): BrokerExecuteRequest {
    return {
      claims: {
        sub:              ctx.sub,
        agent_id:         ctx.agent_id ?? 'birch-hardening-test-agent',
        pod_id:           ctx.pod_id ?? 'pod-test-1',
        credential_scope: ctx.credential_scope,
      },
      ...request,
    };
  }

  async executeStream(request: BrokerExecuteRequest, signal?: AbortSignal): Promise<Response> {
    const idx = this.requests.length;
    this.requests.push(request);
    this.signals.push(signal);
    return this.responder(request, signal, idx);
  }
}

class SyntheticOAuthRefreshPort implements BirchOAuthRefreshPort {
  readonly ensureVaultTokenFresh = vi.fn(async(_integrationId: string, _accountId: string) => undefined);
  readonly forceVaultRefresh = vi.fn(async(_integrationId: string, _accountId: string) => true);
}

describe('BirchRetryPolicy — Bounded 429/502/503/504 Retry, Retry-After & Deadline Budget (AC-11(c))', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  // Story: Agents only retry transient Birch 429/502/503/504 errors on retryable requests up to 2 retries (3 total attempts)
  // Asked: 2026-12-17 · Source: BIRCH-INTEGRATION-BRIEF.md Addendum & ACCEPTANCE-birch-integration.md (AC-11(c))
  // Catches: retrying non-retryable requests, retrying 400/403/404/410/500 errors, or exceeding the 2-retry cap
  it('retries only 429/502/503/504 when retryable: true and enforces default max 2 retries (3 total attempts)', () => {
    const policy = new BirchRetryPolicy({ random: () => 0 });

    for (const status of [429, 502, 503, 504]) {
      expect(policy.decide({ retryable: true, status, attempt: 0, remainingMs: 30_000 })).toEqual({
        shouldRetry: true,
        delayMs:     500,
        reason:      'exponential_backoff',
      });
      expect(policy.decide({ retryable: true, status, attempt: 1, remainingMs: 30_000 })).toEqual({
        shouldRetry: true,
        delayMs:     1_500,
        reason:      'exponential_backoff',
      });
      expect(policy.decide({ retryable: true, status, attempt: 2, remainingMs: 30_000 })).toEqual({
        shouldRetry: false,
        delayMs:     0,
        reason:      'max_retries_exceeded',
      });
      expect(policy.decide({ retryable: false, status, attempt: 0, remainingMs: 30_000 })).toEqual({
        shouldRetry: false,
        delayMs:     0,
        reason:      'not_retryable',
      });
    }

    for (const status of [400, 403, 404, 410, 500]) {
      expect(policy.decide({ retryable: true, status, attempt: 0, remainingMs: 30_000 })).toEqual({
        shouldRetry: false,
        delayMs:     0,
        reason:      'status_not_retryable',
      });
    }
  });

  // Story: Birch Retry-After headers are parsed accurately as delta-seconds or HTTP-date without clamping long waits or misparsing small integers as dates
  // Asked: 2026-12-17 · Source: BIRCH-INTEGRATION-BRIEF.md Addendum & ACCEPTANCE-birch-integration.md (AC-11(c))
  // Catches: V8 parsing "1" as Jan 1 2001, clamping Retry-After: 60 instead of failing fast, integer overflow, or failing to fall back on garbage headers
  it('parses Retry-After delta-seconds before Date.parse, fails fast above 15s, and falls back to bounded exponential backoff + jitter on invalid values', () => {
    const fixedNow = Date.UTC(2026, 11, 17, 12, 0, 0);
    const lowJitterPolicy = new BirchRetryPolicy({ now: () => fixedNow, random: () => 0 });
    const highJitterPolicy = new BirchRetryPolicy({ now: () => fixedNow, random: () => 0.9999 });

    // Integer delta-seconds tested before Date.parse ("1" -> 1000ms, NOT year 2001).
    expect(lowJitterPolicy.parseRetryAfterMs('0')).toBe(0);
    expect(lowJitterPolicy.parseRetryAfterMs('1')).toBe(1_000);
    expect(lowJitterPolicy.parseRetryAfterMs(' 15 ')).toBe(15_000);

    expect(lowJitterPolicy.decide({
      retryable:        true,
      status:           429,
      attempt:          0,
      retryAfterHeader: '1',
      remainingMs:      30_000,
    })).toEqual({
      shouldRetry: true,
      delayMs:     1_000,
      reason:      'retry_after',
    });

    // Overflow-safe huge integer fails fast with retry_after_exceeds_max.
    const hugeSeconds = '999999999999999999999999999999';
    expect(lowJitterPolicy.parseRetryAfterMs(hugeSeconds)).toBe(Number.POSITIVE_INFINITY);
    expect(lowJitterPolicy.decide({
      retryable:        true,
      status:           429,
      attempt:          0,
      retryAfterHeader: hugeSeconds,
      remainingMs:      30_000,
    })).toEqual({
      shouldRetry: false,
      delayMs:     0,
      reason:      'retry_after_exceeds_max',
    });

    // Retry-After > 15s (60s) fails fast without clamping.
    expect(lowJitterPolicy.decide({
      retryable:        true,
      status:           429,
      attempt:          0,
      retryAfterHeader: '60',
      remainingMs:      120_000,
    })).toEqual({
      shouldRetry: false,
      delayMs:     0,
      reason:      'retry_after_exceeds_max',
    });

    // HTTP-date: past date -> 0ms, future within 15s -> exact delta, future > 15s -> fails fast.
    const pastDate = new Date(fixedNow - 5_000).toUTCString();
    const nearFutureDate = new Date(fixedNow + 4_000).toUTCString();
    const farFutureDate = new Date(fixedNow + 60_000).toUTCString();

    expect(lowJitterPolicy.parseRetryAfterMs(pastDate)).toBe(0);
    expect(lowJitterPolicy.parseRetryAfterMs(nearFutureDate)).toBe(4_000);
    expect(lowJitterPolicy.decide({
      retryable:        true,
      status:           503,
      attempt:          0,
      retryAfterHeader: nearFutureDate,
      remainingMs:      30_000,
    })).toEqual({
      shouldRetry: true,
      delayMs:     4_000,
      reason:      'retry_after',
    });
    expect(lowJitterPolicy.decide({
      retryable:        true,
      status:           503,
      attempt:          0,
      retryAfterHeader: farFutureDate,
      remainingMs:      120_000,
    })).toEqual({
      shouldRetry: false,
      delayMs:     0,
      reason:      'retry_after_exceeds_max',
    });

    // Negative, float, signed, blank, and garbage headers fall back to exponential backoff + jitter (500..749ms, 1500..1749ms).
    for (const invalidHeader of ['-5', '1.5', '+2', 'bogus', '', '   ', null, undefined]) {
      expect(lowJitterPolicy.parseRetryAfterMs(invalidHeader)).toBeNull();
      expect(lowJitterPolicy.decide({
        retryable:        true,
        status:           429,
        attempt:          0,
        retryAfterHeader: invalidHeader,
        remainingMs:      30_000,
      })).toEqual({ shouldRetry: true, delayMs: 500, reason: 'exponential_backoff' });
      expect(highJitterPolicy.decide({
        retryable:        true,
        status:           429,
        attempt:          0,
        retryAfterHeader: invalidHeader,
        remainingMs:      30_000,
      })).toEqual({ shouldRetry: true, delayMs: 749, reason: 'exponential_backoff' });
      expect(lowJitterPolicy.decide({
        retryable:        true,
        status:           429,
        attempt:          1,
        retryAfterHeader: invalidHeader,
        remainingMs:      30_000,
      })).toEqual({ shouldRetry: true, delayMs: 1_500, reason: 'exponential_backoff' });
      expect(highJitterPolicy.decide({
        retryable:        true,
        status:           429,
        attempt:          1,
        retryAfterHeader: invalidHeader,
        remainingMs:      30_000,
      })).toEqual({ shouldRetry: true, delayMs: 1_749, reason: 'exponential_backoff' });
    }
  });

  // Story: Retries never start a backoff sleep when the remaining request deadline cannot fit the delay plus minimum dispatch budget
  // Asked: 2026-12-17 · Source: BIRCH-INTEGRATION-BRIEF.md Addendum & ACCEPTANCE-birch-integration.md (AC-11(a), AC-11(c))
  // Catches: sleeping past the request deadline or retrying with insufficient remaining time to dispatch
  it('refuses retries when delayMs >= remainingMs or delayMs + minDispatchBudgetMs > remainingMs', () => {
    const policy = new BirchRetryPolicy({ random: () => 0, minDispatchBudgetMs: 250 });

    // delayMs = 500, minDispatchBudgetMs = 250 -> needs remainingMs >= 750.
    expect(policy.decide({ retryable: true, status: 503, attempt: 0, remainingMs: 500 })).toEqual({
      shouldRetry: false,
      delayMs:     0,
      reason:      'insufficient_deadline_budget',
    });
    expect(policy.decide({ retryable: true, status: 503, attempt: 0, remainingMs: 749 })).toEqual({
      shouldRetry: false,
      delayMs:     0,
      reason:      'insufficient_deadline_budget',
    });
    expect(policy.decide({ retryable: true, status: 503, attempt: 0, remainingMs: 750 })).toEqual({
      shouldRetry: true,
      delayMs:     500,
      reason:      'exponential_backoff',
    });
    expect(policy.decide({ retryable: true, status: 503, attempt: 0, remainingMs: 0 })).toEqual({
      shouldRetry: false,
      delayMs:     0,
      reason:      'insufficient_deadline_budget',
    });
  });

  // Story: Retry backoff waits abort immediately on pre-aborted or mid-sleep AbortSignal without leaking timers
  // Asked: 2026-12-17 · Source: BIRCH-INTEGRATION-BRIEF.md Addendum & ACCEPTANCE-birch-integration.md (AC-11(a), AC-11(c))
  // Catches: hanging backoff timers after caller cancellation or timeout
  it('wait rejects immediately when pre-aborted and clears its timer on mid-sleep abort', async() => {
    vi.useFakeTimers();
    const policy = new BirchRetryPolicy();

    const preAborted = new AbortController();
    const preReason = new Error('already cancelled');
    preAborted.abort(preReason);
    await expect(policy.wait(5_000, preAborted.signal)).rejects.toBe(preReason);
    expect(vi.getTimerCount()).toBe(0);

    const midAbort = new AbortController();
    const midReason = new BirchUpstreamError('request_timeout', 'timed out', { status: 504 });
    const waitPromise = policy.wait(5_000, midAbort.signal);
    expect(vi.getTimerCount()).toBe(1);

    midAbort.abort(midReason);
    await expect(waitPromise).rejects.toBe(midReason);
    expect(vi.getTimerCount()).toBe(0);
  });
});

describe('BirchAuthTransport — 120s Default, Shared Deadline & Retry Loop (AC-11(a), AC-11(c))', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  // Story: Birch transport defaults to a 120s timeout so heavy Birch Ads reports do not time out prematurely at 30s
  // Asked: 2026-12-17 · Source: BIRCH-INTEGRATION-BRIEF.md Addendum & ACCEPTANCE-birch-integration.md (AC-11(a))
  // Catches: DEFAULT_TIMEOUT_MS regressing below 120_000ms
  it('defaults BirchAuthTransport timeout to 120_000ms', () => {
    expect(BirchAuthTransport.DEFAULT_TIMEOUT_MS).toBe(120_000);
    const transport = new BirchAuthTransport(
      new SyntheticBrokerPort(async() => makeJsonResponse({ ok: true })),
      new SyntheticOAuthRefreshPort(),
    );
    expect(transport.getTimeoutMs()).toBe(120_000);
  });

  // Story: Retryable transport requests recover from transient 429/502/503/504 responses up to 2 retries and cancel retried bodies cleanly
  // Asked: 2026-12-17 · Source: BIRCH-INTEGRATION-BRIEF.md Addendum & ACCEPTANCE-birch-integration.md (AC-11(c))
  // Catches: failing to retry 429/502/503/504 on retryable requests or leaking uncancelled response streams on retry
  it.each([429, 502, 503, 504])('retries HTTP %i up to 2 times when retryable: true, cancels retried bodies, and succeeds on attempt 3', async(transientStatus) => {
    const trackedBodies: Array<{ cancelled: () => boolean }> = [];
    const sleepCalls: number[] = [];

    const broker = new SyntheticBrokerPort(async(_req, _signal, attemptIdx) => {
      if (attemptIdx < 2) {
        const tracked = makeCancelTrackableResponse(`transient error ${ attemptIdx }`, transientStatus, {
          'retry-after': '1',
        });
        trackedBodies.push(tracked);
        return tracked.response;
      }
      return makeJsonResponse({ jsonrpc: '2.0', id: 1, result: { ok: true } });
    });

    const retryPolicy = new BirchRetryPolicy({
      sleep: async(ms) => {
        sleepCalls.push(ms);
      },
    });
    const transport = new BirchAuthTransport(
      broker,
      new SyntheticOAuthRefreshPort(),
      new BirchSessionStore(),
      new BirchErrorSanitizer(),
      { retryPolicy },
    );

    const response = await transport.send({
      accountId: 'org-alpha',
      ctx:       makeContext('org-alpha'),
      method:    'POST',
      body:      { jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} },
      retryable: true,
    });

    expect(response.status).toBe(200);
    expect(broker.requests).toHaveLength(3);
    expect(sleepCalls).toEqual([1_000, 1_000]);
    expect(trackedBodies).toHaveLength(2);
    expect(trackedBodies.every(item => item.cancelled())).toBe(true);
  });

  // Story: Non-retried HTTP errors keep the upstream response body intact so sanitized error snippets and Retry-After headers are surfaced
  // Asked: 2026-12-17 · Source: BIRCH-INTEGRATION-BRIEF.md Addendum & ACCEPTANCE-birch-integration.md (AC-11(c))
  // Catches: cancelling the response body before deciding not to retry, causing empty error messages or lost Retry-After metadata
  it('preserves sanitized upstream error body and Retry-After when not retrying (retryable: false, Retry-After > 15s, or exhausted retries)', async() => {
    const oauth = new SyntheticOAuthRefreshPort();

    // 1. retryable: false
    const nonRetryTracked = makeCancelTrackableResponse(
      `Quota exceeded for campaign sync Authorization: Bearer ${ SYNTHETIC_SECRET_TOKEN }`,
      429,
      { 'retry-after': '10' },
    );
    const brokerNonRetry = new SyntheticBrokerPort(async() => nonRetryTracked.response);
    const transportNonRetry = new BirchAuthTransport(brokerNonRetry, oauth, new BirchSessionStore());

    let nonRetryErr: unknown;
    try {
      await transportNonRetry.send({
        accountId: 'org-alpha',
        ctx:       makeContext('org-alpha'),
        method:    'POST',
        body:      { mutate: true },
        retryable: false,
      });
    } catch (error) {
      nonRetryErr = error;
    }
    expect(nonRetryErr).toBeInstanceOf(BirchUpstreamError);
    expect(nonRetryErr).toMatchObject({ code: 'rate_limited', status: 429, retryAfter: '10' });
    expect((nonRetryErr as BirchUpstreamError).message).toContain('Quota exceeded for campaign sync');
    expect((nonRetryErr as BirchUpstreamError).message).not.toContain(SYNTHETIC_SECRET_TOKEN);
    expect(brokerNonRetry.requests).toHaveLength(1);
    expect(nonRetryTracked.cancelled()).toBe(false);

    // 2. Retry-After: 60 (> 15s) fails fast on first attempt and preserves body + retryAfter.
    const longWaitTracked = makeCancelTrackableResponse('Slow down for 60s window', 429, { 'retry-after': '60' });
    const brokerLongWait = new SyntheticBrokerPort(async() => longWaitTracked.response);
    const transportLongWait = new BirchAuthTransport(brokerLongWait, oauth, new BirchSessionStore());

    let longWaitErr: unknown;
    try {
      await transportLongWait.send({
        accountId: 'org-alpha',
        ctx:       makeContext('org-alpha'),
        method:    'POST',
        body:      { readOnly: true },
        retryable: true,
      });
    } catch (error) {
      longWaitErr = error;
    }
    expect(longWaitErr).toBeInstanceOf(BirchUpstreamError);
    expect(longWaitErr).toMatchObject({ code: 'rate_limited', status: 429, retryAfter: '60' });
    expect((longWaitErr as BirchUpstreamError).message).toContain('Slow down for 60s window');
    expect(brokerLongWait.requests).toHaveLength(1);
    expect(longWaitTracked.cancelled()).toBe(false);

    // 3. Exhausted retries (3 consecutive 503s) cancels attempts 1 & 2, preserves body on attempt 3.
    const trackedExhausted: Array<{ cancelled: () => boolean }> = [];
    const brokerExhausted = new SyntheticBrokerPort(async(_req, _sig, idx) => {
      const tracked = makeCancelTrackableResponse(`Backend overloaded attempt-${ idx + 1 }`, 503, { 'retry-after': '1' });
      trackedExhausted.push(tracked);
      return tracked.response;
    });
    const transportExhausted = new BirchAuthTransport(
      brokerExhausted,
      oauth,
      new BirchSessionStore(),
      new BirchErrorSanitizer(),
      { retryPolicy: new BirchRetryPolicy({ sleep: async() => undefined }) },
    );

    let exhaustedErr: unknown;
    try {
      await transportExhausted.send({
        accountId: 'org-alpha',
        ctx:       makeContext('org-alpha'),
        method:    'POST',
        body:      {},
        retryable: true,
      });
    } catch (error) {
      exhaustedErr = error;
    }
    expect(exhaustedErr).toBeInstanceOf(BirchUpstreamError);
    expect(exhaustedErr).toMatchObject({ code: 'upstream_server_error', status: 503, retryAfter: '1' });
    expect((exhaustedErr as BirchUpstreamError).message).toContain('Backend overloaded attempt-3');
    expect(brokerExhausted.requests).toHaveLength(3);
    expect(trackedExhausted[0].cancelled()).toBe(true);
    expect(trackedExhausted[1].cancelled()).toBe(true);
    expect(trackedExhausted[2].cancelled()).toBe(false);
  });

  // Story: Interleaved 503 and 401 failures strictly cap OAuth refresh to 1 and transient retries to 2 under a single shared deadline
  // Asked: 2026-12-17 · Source: BIRCH-INTEGRATION-BRIEF.md Addendum & ACCEPTANCE-birch-integration.md (AC-11(a), AC-11(c))
  // Catches: 401 refresh resetting the transient retry counter, multiple 401 refreshes in one send(), or deadline multiplication across retries
  it('caps auth refresh to 1 and transient retries to 2 across interleaved 503 -> 401 -> 503 -> 401 under one deadline', async() => {
    let nowMs = 10_000;
    const oauth = new SyntheticOAuthRefreshPort();
    oauth.ensureVaultTokenFresh.mockImplementation(async() => {
      nowMs += 100;
    });
    oauth.forceVaultRefresh.mockImplementation(async() => {
      nowMs += 100;
      return true;
    });

    const statuses = [503, 401, 503, 401];
    const broker = new SyntheticBrokerPort(async(_req, _sig, idx) => {
      nowMs += 50;
      return new Response(`status-${ statuses[idx] }`, { status: statuses[idx], headers: { 'retry-after': '1' } });
    });

    const retryPolicy = new BirchRetryPolicy({
      now:   () => nowMs,
      sleep: async(ms) => {
        nowMs += ms;
      },
    });
    const transport = new BirchAuthTransport(
      broker,
      oauth,
      new BirchSessionStore(),
      new BirchErrorSanitizer(),
      { now: () => nowMs, retryPolicy, timeoutMs: 10_000 },
    );

    await expect(
      transport.send({
        accountId: 'org-alpha',
        ctx:       makeContext('org-alpha'),
        method:    'POST',
        body:      {},
        retryable: true,
      }),
    ).rejects.toMatchObject({
      name:              'BirchAuthError',
      code:              'reconnect_required',
      status:            401,
      reconnectRequired: true,
    });

    expect(oauth.forceVaultRefresh).toHaveBeenCalledTimes(1);
    expect(broker.requests).toHaveLength(4);

    // Also verify 503 -> 401 -> 503 -> 503 stops after 2 transient retries (not reset by the 401 refresh).
    const oauth2 = new SyntheticOAuthRefreshPort();
    const statuses2 = [503, 401, 503, 503];
    const broker2 = new SyntheticBrokerPort(async(_req, _sig, idx) => new Response(`fail-${ idx }`, {
      status:  statuses2[idx],
      headers: { 'retry-after': '0' },
    }));
    const transport2 = new BirchAuthTransport(
      broker2,
      oauth2,
      new BirchSessionStore(),
      new BirchErrorSanitizer(),
      { retryPolicy: new BirchRetryPolicy({ sleep: async() => undefined }) },
    );

    await expect(
      transport2.send({
        accountId: 'org-alpha',
        ctx:       makeContext('org-alpha'),
        method:    'POST',
        body:      {},
        retryable: true,
      }),
    ).rejects.toMatchObject({
      code:   'upstream_server_error',
      status: 503,
    });
    expect(oauth2.forceVaultRefresh).toHaveBeenCalledTimes(1);
    expect(broker2.requests).toHaveLength(4);
  });

  // Story: Aborting during retry backoff preserves 504 request_timeout for deadline timeouts and 499 request_aborted for plain caller aborts
  // Asked: 2026-12-17 · Source: BIRCH-INTEGRATION-BRIEF.md Addendum & ACCEPTANCE-birch-integration.md (AC-11(a), AC-11(c))
  // Catches: misclassifying a deadline timeout during retry sleep as 499 request_aborted or vice versa
  it('preserves 504 request_timeout vs 499 request_aborted when aborted during retry backoff sleep', async() => {
    vi.useFakeTimers();

    // 1. Deadline abort (BirchUpstreamError request_timeout 504) during sleep.
    const timeoutController = new AbortController();
    const brokerTimeout = new SyntheticBrokerPort(async() => new Response('rate limited', {
      status:  429,
      headers: { 'retry-after': '5' },
    }));
    const transportTimeout = new BirchAuthTransport(brokerTimeout, new SyntheticOAuthRefreshPort(), new BirchSessionStore());

    const timeoutPromise = transportTimeout.send({
      accountId: 'org-alpha',
      ctx:       makeContext('org-alpha'),
      method:    'POST',
      body:      {},
      signal:    timeoutController.signal,
      timeoutMs: 30_000,
      retryable: true,
    });

    await vi.waitFor(() => {
      expect(brokerTimeout.requests).toHaveLength(1);
      expect(vi.getTimerCount()).toBe(1);
    });

    timeoutController.abort(new BirchUpstreamError('request_timeout', 'Birch MCP request timed out after 1000ms.', { status: 504 }));
    await expect(timeoutPromise).rejects.toMatchObject({
      code:   'request_timeout',
      status: 504,
    });
    expect(vi.getTimerCount()).toBe(0);

    // 2. Plain caller abort during sleep -> 499 request_aborted.
    const callerController = new AbortController();
    const brokerAbort = new SyntheticBrokerPort(async() => new Response('rate limited', {
      status:  429,
      headers: { 'retry-after': '5' },
    }));
    const transportAbort = new BirchAuthTransport(brokerAbort, new SyntheticOAuthRefreshPort(), new BirchSessionStore());

    const abortPromise = transportAbort.send({
      accountId: 'org-alpha',
      ctx:       makeContext('org-alpha'),
      method:    'POST',
      body:      {},
      signal:    callerController.signal,
      timeoutMs: 30_000,
      retryable: true,
    });

    await vi.waitFor(() => {
      expect(brokerAbort.requests).toHaveLength(1);
      expect(vi.getTimerCount()).toBe(1);
    });

    callerController.abort(new Error('user cancelled'));
    await expect(abortPromise).rejects.toMatchObject({
      code:   'request_aborted',
      status: 499,
    });
    expect(vi.getTimerCount()).toBe(0);
  });

  // Story: A single transport send() enforces one shared deadline across proactive token refresh, 401 retry, and dispatch
  // Asked: 2026-12-17 · Source: BIRCH-INTEGRATION-BRIEF.md Addendum & ACCEPTANCE-birch-integration.md (AC-11(a))
  // Catches: resetting the timeout per attempt so total duration multiplies across ensureTokenFresh + 401 refresh + retry
  it('enforces a single shared deadline across ensureTokenFresh, 401 refresh, and retry dispatch', async() => {
    vi.useFakeTimers();

    const oauth = new SyntheticOAuthRefreshPort();
    oauth.ensureVaultTokenFresh.mockImplementation(async() => {
      await new Promise(resolve => setTimeout(resolve, 400));
    });
    oauth.forceVaultRefresh.mockImplementation(async() => {
      await new Promise(resolve => setTimeout(resolve, 350));
      return true;
    });

    const broker = new SyntheticBrokerPort(async(_req, signal, idx) => {
      if (idx === 0) {
        await new Promise(resolve => setTimeout(resolve, 150));
        return new Response('expired', { status: 401 });
      }
      // Second attempt only has 100ms left of the 1000ms budget and hangs.
      return new Promise<Response>((_resolve, reject) => {
        signal?.addEventListener('abort', () => reject(signal.reason ?? new Error('aborted')), { once: true });
      });
    });

    const transport = new BirchAuthTransport(broker, oauth, new BirchSessionStore());
    const sendPromise = transport.send({
      accountId: 'org-alpha',
      ctx:       makeContext('org-alpha'),
      method:    'POST',
      body:      {},
      timeoutMs: 1_000,
    });
    const rejection = expect(sendPromise).rejects.toMatchObject({
      code:   'request_timeout',
      status: 504,
    });

    // Advance exactly 1000ms total (400 + 150 + 350 + 100) — must time out at 1000ms, NOT 2000ms.
    await vi.advanceTimersByTimeAsync(1_000);
    await rejection;
    expect(broker.requests).toHaveLength(2);
  });
});

describe('BirchMcpClient & BirchSessionStore — Shared Deadline, Coalesced Init Isolation, Safe Retries & 15-Min Cache TTL (AC-11(a), AC-11(c), AC-11(d))', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  // Story: A caller timing out with a short timeout_ms during a slow shared initialize does not abort the handshake for a concurrent caller
  // Asked: 2026-12-17 · Source: BIRCH-INTEGRATION-BRIEF.md Addendum & ACCEPTANCE-birch-integration.md (AC-11(a))
  // Catches: passing Caller 1's short deadlineSignal into the coalesced initialize handshake and breaking Caller 2
  it('isolates coalesced initialize handshake when a short-timeout caller times out concurrently with a default-timeout caller', async() => {
    vi.useFakeTimers();

    let initCount = 0;
    let initSignalAborted = false;

    const broker = new SyntheticBrokerPort(async(request, signal) => {
      const body = request.body as { id?: number; method?: string };
      if (body.method === 'initialize') {
        initCount += 1;
        return new Promise<Response>((resolve, reject) => {
          const timer = setTimeout(() => {
            resolve(makeJsonResponse(
              { jsonrpc: '2.0', id: body.id, result: { protocolVersion: BirchMcpClient.PROTOCOL_VERSION } },
              200,
              { 'mcp-session-id': 'sess-shared-1' },
            ));
          }, 1_500);
          signal?.addEventListener('abort', () => {
            initSignalAborted = true;
            clearTimeout(timer);
            reject(signal.reason ?? new Error('aborted'));
          }, { once: true });
        });
      }
      if (body.method === 'notifications/initialized') {
        return new Response(null, { status: 202 });
      }
      if (body.method === 'tools/call') {
        return makeJsonResponse({
          jsonrpc: '2.0',
          id:      body.id,
          result:  { content: [{ type: 'text', text: 'caller-2-ok' }], isError: false },
        });
      }
      throw new Error(`Unexpected method: ${ String(body.method) }`);
    });

    const accountsPort = new SyntheticAccountsPort([makeAccount('org-alpha', 'Alpha Media')], 'org-alpha');
    const sessionStore = new BirchSessionStore();
    const client = new BirchMcpClient({
      accountResolver: new BirchAccountResolver(accountsPort),
      sessionStore,
      transport:       new BirchAuthTransport(broker, new SyntheticOAuthRefreshPort(), sessionStore),
    });

    const caller1Promise = client.callTool('org-alpha', 'list_campaigns', {}, makeContext('org-alpha'), undefined, {
      timeoutMs: 1_000,
    });
    const caller2Promise = client.callTool('org-alpha', 'list_campaigns', {}, makeContext('org-alpha'));

    const caller1Rejection = expect(caller1Promise).rejects.toMatchObject({
      code:   'request_timeout',
      status: 504,
    });

    // At 1000ms Caller 1 times out, but the shared initialize handshake MUST stay alive.
    await vi.advanceTimersByTimeAsync(1_000);
    await caller1Rejection;
    expect(initSignalAborted).toBe(false);
    expect(initCount).toBe(1);

    // At 1500ms shared initialize completes and Caller 2 succeeds with only 1 initialize handshake.
    await vi.advanceTimersByTimeAsync(500);
    const caller2Result = await caller2Promise;
    expect(caller2Result.content).toEqual([{ type: 'text', text: 'caller-2-ok' }]);
    expect(initCount).toBe(1);
    expect(sessionStore.getSession('org-alpha').sessionId).toBe('sess-shared-1');
  });

  // Story: A single callTool deadline bounds both slow HTTP responses and stalled SSE streams across initialize + 404/410 recovery without multiplying timeout
  // Asked: 2026-12-17 · Source: BIRCH-INTEGRATION-BRIEF.md Addendum & ACCEPTANCE-birch-integration.md (AC-11(a))
  // Catches: SSE streams ignoring timeout_ms or 404/410 session recovery doubling/tripling the total timeout budget
  it('enforces a single shared deadline across initialize + 404 recovery and bounds stalled SSE streams', async() => {
    vi.useFakeTimers();

    // 1. Shared deadline across initialize (400ms) + 404 session-expired (300ms) + re-init (250ms) + hanging retry (times out at +50ms = 1000ms total).
    let initCalls = 0;
    let toolCalls = 0;
    const brokerShared = new SyntheticBrokerPort(async(request, signal) => {
      const body = request.body as { id?: number; method?: string };
      if (body.method === 'initialize') {
        initCalls += 1;
        const delay = initCalls === 1 ? 400 : 250;
        await new Promise(resolve => setTimeout(resolve, delay));
        return makeJsonResponse(
          { jsonrpc: '2.0', id: body.id, result: { protocolVersion: BirchMcpClient.PROTOCOL_VERSION } },
          200,
          { 'mcp-session-id': `sess-${ initCalls }` },
        );
      }
      if (body.method === 'notifications/initialized') {
        return new Response(null, { status: 202 });
      }
      if (body.method === 'tools/call') {
        toolCalls += 1;
        if (toolCalls === 1) {
          await new Promise(resolve => setTimeout(resolve, 300));
          return new Response('session expired', { status: 404 });
        }
        return new Promise<Response>((_resolve, reject) => {
          signal?.addEventListener('abort', () => reject(signal.reason ?? new Error('aborted')), { once: true });
        });
      }
      throw new Error(`Unexpected method: ${ String(body.method) }`);
    });

    const accountsPort = new SyntheticAccountsPort([makeAccount('org-alpha', 'Alpha Media')], 'org-alpha');
    const store1 = new BirchSessionStore();
    const client1 = new BirchMcpClient({
      accountResolver: new BirchAccountResolver(accountsPort),
      sessionStore:    store1,
      transport:       new BirchAuthTransport(brokerShared, new SyntheticOAuthRefreshPort(), store1),
    });

    const call1 = client1.callTool('org-alpha', 'list_campaigns', {}, makeContext('org-alpha'), undefined, {
      timeoutMs: 1_000,
    });
    const call1Rejection = expect(call1).rejects.toMatchObject({ code: 'request_timeout', status: 504 });

    await vi.advanceTimersByTimeAsync(1_000);
    await call1Rejection;
    expect(initCalls).toBe(2);
    expect(toolCalls).toBe(2);

    // 2. Stalled SSE stream (200 headers arrive immediately, body never emits final event) is bounded by timeoutMs.
    const brokerSse = new SyntheticBrokerPort(async(request) => {
      const body = request.body as { id?: number; method?: string };
      if (body.method === 'initialize') {
        return makeJsonResponse({ jsonrpc: '2.0', id: body.id, result: { protocolVersion: BirchMcpClient.PROTOCOL_VERSION } });
      }
      if (body.method === 'notifications/initialized') {
        return new Response(null, { status: 202 });
      }
      const stalledStream = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(new TextEncoder().encode(': keep-alive\n\n'));
          // Intentionally never closes or emits JSON-RPC payload.
        },
      });
      return new Response(stalledStream, {
        status:  200,
        headers: { 'content-type': 'text/event-stream' },
      });
    });

    const store2 = new BirchSessionStore();
    const client2 = new BirchMcpClient({
      accountResolver: new BirchAccountResolver(accountsPort),
      sessionStore:    store2,
      transport:       new BirchAuthTransport(brokerSse, new SyntheticOAuthRefreshPort(), store2),
    });

    const sseCall = client2.callTool('org-alpha', 'run_report', {}, makeContext('org-alpha'), undefined, {
      timeoutMs: 1_000,
    });
    const sseRejection = expect(sseCall).rejects.toMatchObject({ code: 'request_timeout', status: 504 });

    await vi.advanceTimersByTimeAsync(1_000);
    await sseRejection;
  });

  // Story: Read-only Birch MCP lifecycle operations (initialize, notifications/initialized, status, list_tools) automatically retry transient 429/502/503/504 errors
  // Asked: 2026-12-17 · Source: BIRCH-INTEGRATION-BRIEF.md Addendum & ACCEPTANCE-birch-integration.md (AC-11(c))
  // Catches: initialize, notifications/initialized, getStatus, or listTools failing on a single transient 429/502/503/504
  it('automatically retries transient 429/502/503/504 errors on initialize, notifications/initialized, getStatus, and listTools', async() => {
    const counts = { init: 0, notif: 0, list: 0 };

    const broker = new SyntheticBrokerPort(async(request) => {
      const body = request.body as { id?: number; method?: string };
      if (body.method === 'initialize') {
        counts.init += 1;
        if (counts.init === 1) return new Response('rate limited', { status: 429, headers: { 'retry-after': '0' } });
        return makeJsonResponse(
          { jsonrpc: '2.0', id: body.id, result: { protocolVersion: BirchMcpClient.PROTOCOL_VERSION } },
          200,
          { 'mcp-session-id': 'sess-retry-1' },
        );
      }
      if (body.method === 'notifications/initialized') {
        counts.notif += 1;
        if (counts.notif === 1) return new Response('bad gateway', { status: 502 });
        return new Response(null, { status: 202 });
      }
      if (body.method === 'tools/list') {
        counts.list += 1;
        if (counts.list === 1) return new Response('service unavailable', { status: 503 });
        if (counts.list === 3) return new Response('gateway timeout', { status: 504 });
        return makeJsonResponse({
          jsonrpc: '2.0',
          id:      body.id,
          result:  {
            tools: [{ name: 'list_campaigns', description: 'List campaigns', inputSchema: { type: 'object' } }],
          },
        });
      }
      throw new Error(`Unexpected method: ${ String(body.method) }`);
    });

    const accountsPort = new SyntheticAccountsPort([makeAccount('org-alpha', 'Alpha Media')], 'org-alpha');
    const sessionStore = new BirchSessionStore();
    const retryPolicy = new BirchRetryPolicy({ sleep: async() => undefined });
    const client = new BirchMcpClient({
      accountResolver: new BirchAccountResolver(accountsPort),
      sessionStore,
      transport:       new BirchAuthTransport(broker, new SyntheticOAuthRefreshPort(), sessionStore, new BirchErrorSanitizer(), { retryPolicy }),
    });

    const status = await client.getStatus('org-alpha', makeContext('org-alpha'));
    expect(status).toMatchObject({ healthy: true, tool_count: 1 });
    expect(counts).toEqual({ init: 2, notif: 2, list: 2 });

    const refreshed = await client.listTools('org-alpha', { refresh: true }, makeContext('org-alpha'));
    expect(refreshed.tools.map(t => t.name)).toEqual(['list_campaigns']);
    expect(counts.list).toBe(4);
  });

  // Story: birch/call auto-retries only tools annotated readOnlyHint or non-destructive idempotentHint, never destructive or uncached tools, and honors explicit retry_on_rate_limit overrides
  // Asked: 2026-12-17 · Source: BIRCH-INTEGRATION-BRIEF.md Addendum & ACCEPTANCE-birch-integration.md (AC-11(c))
  // Catches: retrying destructive or uncached mutations, failing to retry readOnly/safe-idempotent tools, ignoring explicit retry_on_rate_limit true/false, or leaking non-boolean annotations
  it('applies safe annotation-based retry policy, honors explicit retry_on_rate_limit overrides, and normalizes boolean-only annotations', async() => {
    let nowMs = 1_000;
    const callAttempts = new Map<string, number>();

    const broker = new SyntheticBrokerPort(async(request) => {
      const body = request.body as { id?: number; method?: string; params?: { name?: string } };
      if (body.method === 'initialize') {
        return makeJsonResponse(
          { jsonrpc: '2.0', id: body.id, result: { protocolVersion: BirchMcpClient.PROTOCOL_VERSION } },
          200,
          { 'mcp-session-id': 'sess-anno-1' },
        );
      }
      if (body.method === 'notifications/initialized') {
        return new Response(null, { status: 202 });
      }
      if (body.method === 'tools/list') {
        return makeJsonResponse({
          jsonrpc: '2.0',
          id:      body.id,
          result:  {
            tools: [
              {
                name:        'read_campaigns',
                description: 'Read campaigns',
                inputSchema: { type: 'object' },
                annotations: { readOnlyHint: true, title: 'ignored-string', idempotentHint: 'true' },
              },
              {
                name:        'upsert_tag',
                description: 'Safe idempotent non-destructive tool',
                inputSchema: { type: 'object' },
                annotations: { idempotentHint: true, destructiveHint: false },
              },
              {
                name:        'upsert_rule_implicit',
                description: 'Safe idempotent tool with destructiveHint omitted',
                inputSchema: { type: 'object' },
                annotations: { idempotentHint: true },
              },
              {
                name:        'delete_campaign',
                description: 'Idempotent BUT destructive tool',
                inputSchema: { type: 'object' },
                annotations: { idempotentHint: true, destructiveHint: true },
              },
              {
                name:        'create_ad_set',
                description: 'Mutating tool without safe annotations',
                inputSchema: { type: 'object' },
                annotations: { title: 'non-boolean-only', openWorldHint: 'yes' },
              },
              {
                name:        'plain_tool',
                description: 'No annotations property at all',
                inputSchema: { type: 'object' },
              },
            ],
          },
        });
      }
      if (body.method === 'tools/call') {
        const toolName = String(body.params?.name ?? '');
        const count = (callAttempts.get(toolName) ?? 0) + 1;
        callAttempts.set(toolName, count);
        // Fail on the first attempt of each call with 429, succeed on second attempt.
        if (count % 2 === 1) {
          return new Response(`429 on ${ toolName }`, { status: 429, headers: { 'retry-after': '0' } });
        }
        return makeJsonResponse({
          jsonrpc: '2.0',
          id:      body.id,
          result:  { content: [{ type: 'text', text: `ok:${ toolName }` }], isError: false },
        });
      }
      throw new Error(`Unexpected method: ${ String(body.method) }`);
    });

    const accountsPort = new SyntheticAccountsPort([makeAccount('org-alpha', 'Alpha Media')], 'org-alpha');
    const sessionStore = new BirchSessionStore({ now: () => nowMs });
    const retryPolicy = new BirchRetryPolicy({ now: () => nowMs, sleep: async() => undefined });
    const client = new BirchMcpClient({
      accountResolver: new BirchAccountResolver(accountsPort),
      sessionStore,
      transport:       new BirchAuthTransport(broker, new SyntheticOAuthRefreshPort(), sessionStore, new BirchErrorSanitizer(), {
        now: () => nowMs,
        retryPolicy,
      }),
      now: () => nowMs,
    });

    const ctx = makeContext('org-alpha');

    // Before tools/list populates cache, uncached tools MUST NOT auto-retry.
    await expect(client.callTool('org-alpha', 'uncached_tool', {}, ctx)).rejects.toMatchObject({
      code:   'rate_limited',
      status: 429,
    });
    expect(callAttempts.get('uncached_tool')).toBe(1);

    // Populate tool catalog and verify boolean-only annotations normalization.
    const listed = await client.listTools('org-alpha', undefined, ctx);
    const byName = new Map(listed.tools.map(t => [t.name, t]));
    expect(byName.get('read_campaigns')?.annotations).toEqual({ readOnlyHint: true });
    expect(byName.get('upsert_tag')?.annotations).toEqual({ idempotentHint: true, destructiveHint: false });
    expect(byName.get('delete_campaign')?.annotations).toEqual({ idempotentHint: true, destructiveHint: true });
    // Tools with absent or non-boolean-only annotations omit the `annotations` key completely.
    expect('annotations' in (byName.get('create_ad_set') ?? {})).toBe(false);
    expect('annotations' in (byName.get('plain_tool') ?? {})).toBe(false);

    // 1. readOnlyHint: true -> auto-retries on omitted retry_on_rate_limit.
    const readRes = await client.callTool('org-alpha', 'read_campaigns', {}, ctx);
    expect(readRes.content).toEqual([{ type: 'text', text: 'ok:read_campaigns' }]);
    expect(callAttempts.get('read_campaigns')).toBe(2);

    // 2. idempotentHint: true + destructiveHint: false -> auto-retries.
    const upsertRes = await client.callTool('org-alpha', 'upsert_tag', {}, ctx);
    expect(upsertRes.content).toEqual([{ type: 'text', text: 'ok:upsert_tag' }]);
    expect(callAttempts.get('upsert_tag')).toBe(2);

    // 3. idempotentHint: true + destructiveHint omitted -> auto-retries.
    const upsertImplicitRes = await client.callTool('org-alpha', 'upsert_rule_implicit', {}, ctx);
    expect(upsertImplicitRes.content).toEqual([{ type: 'text', text: 'ok:upsert_rule_implicit' }]);
    expect(callAttempts.get('upsert_rule_implicit')).toBe(2);

    // 4. idempotentHint: true AND destructiveHint: true -> MUST NOT auto-retry!
    await expect(client.callTool('org-alpha', 'delete_campaign', {}, ctx)).rejects.toMatchObject({
      code:   'rate_limited',
      status: 429,
    });
    expect(callAttempts.get('delete_campaign')).toBe(1);

    // 5. Mutating tool without safe annotations -> MUST NOT auto-retry.
    await expect(client.callTool('org-alpha', 'create_ad_set', {}, ctx)).rejects.toMatchObject({
      code:   'rate_limited',
      status: 429,
    });
    expect(callAttempts.get('create_ad_set')).toBe(1);

    // 6. Explicit retry_on_rate_limit: true opts in to retry even on mutating tool.
    callAttempts.set('create_ad_set', 0);
    const optInRes = await client.callTool('org-alpha', 'create_ad_set', {}, ctx, undefined, { retryOnRateLimit: true });
    expect(optInRes.content).toEqual([{ type: 'text', text: 'ok:create_ad_set' }]);
    expect(callAttempts.get('create_ad_set')).toBe(2);

    // 7. Explicit retry_on_rate_limit: false disables retry even on readOnlyHint: true.
    callAttempts.set('read_campaigns', 0);
    await expect(
      client.callTool('org-alpha', 'read_campaigns', {}, ctx, undefined, { retryOnRateLimit: false }),
    ).rejects.toMatchObject({
      code:   'rate_limited',
      status: 429,
    });
    expect(callAttempts.get('read_campaigns')).toBe(1);

    // 8. After 15-min tools cache expires, read_campaigns is no longer cached so omitted retry_on_rate_limit does NOT auto-retry.
    nowMs += BirchSessionStore.DEFAULT_TOOLS_CACHE_TTL_MS;
    callAttempts.set('read_campaigns', 0);
    await expect(client.callTool('org-alpha', 'read_campaigns', {}, ctx)).rejects.toMatchObject({
      code:   'rate_limited',
      status: 429,
    });
    expect(callAttempts.get('read_campaigns')).toBe(1);
  });

  // Story: Birch tools/list cache defaults to a 15-minute TTL, auto-expires transparently, isolates cloned annotations, and still honors refresh: true
  // Asked: 2026-12-17 · Source: BIRCH-INTEGRATION-BRIEF.md Addendum & ACCEPTANCE-birch-integration.md (AC-11(d))
  // Catches: stale tool schemas persisting past 15 minutes, invalid TTLs breaking caching, clone mutation corrupting cache, or refresh: true serving stale tools
  it('enforces 15-minute tools/list cache TTL with injectable clock, transparent expiry, refresh bypass, and annotation clone isolation', async() => {
    expect(BirchSessionStore.DEFAULT_TOOLS_CACHE_TTL_MS).toBe(15 * 60 * 1_000);
    expect(new BirchSessionStore().getToolsCacheTtlMs()).toBe(900_000);
    for (const invalidTtl of [0, -100, Number.NaN, Number.POSITIVE_INFINITY]) {
      expect(new BirchSessionStore({ toolsCacheTtlMs: invalidTtl }).getToolsCacheTtlMs()).toBe(900_000);
    }

    let nowMs = 100_000;
    let toolsListFetchCount = 0;
    let serverVersion = 1;

    const broker = new SyntheticBrokerPort(async(request) => {
      const body = request.body as { id?: number; method?: string };
      if (body.method === 'initialize') {
        return makeJsonResponse(
          { jsonrpc: '2.0', id: body.id, result: { protocolVersion: BirchMcpClient.PROTOCOL_VERSION } },
          200,
          { 'mcp-session-id': 'sess-ttl-1' },
        );
      }
      if (body.method === 'notifications/initialized') {
        return new Response(null, { status: 202 });
      }
      if (body.method === 'tools/list') {
        toolsListFetchCount += 1;
        return makeJsonResponse({
          jsonrpc: '2.0',
          id:      body.id,
          result:  {
            tools: [
              {
                name:        `list_campaigns_v${ serverVersion }`,
                description: `Campaigns tool v${ serverVersion }`,
                inputSchema: { type: 'object', version: serverVersion },
                annotations: { readOnlyHint: true, idempotentHint: true },
              },
            ],
          },
        });
      }
      throw new Error(`Unexpected method: ${ String(body.method) }`);
    });

    const accountsPort = new SyntheticAccountsPort([makeAccount('org-alpha', 'Alpha Media')], 'org-alpha');
    const sessionStore = new BirchSessionStore({ now: () => nowMs });
    const client = new BirchMcpClient({
      accountResolver: new BirchAccountResolver(accountsPort),
      sessionStore,
      transport:       new BirchAuthTransport(broker, new SyntheticOAuthRefreshPort(), sessionStore, new BirchErrorSanitizer(), {
        now: () => nowMs,
      }),
      now: () => nowMs,
    });
    const ctx = makeContext('org-alpha');

    // Initial fetch populates cache at t = 100_000.
    const first = await client.listTools('org-alpha', undefined, ctx);
    expect(first.cached).toBe(false);
    expect(first.tools[0].name).toBe('list_campaigns_v1');
    expect(toolsListFetchCount).toBe(1);

    // Mutating returned tool and annotations MUST NOT corrupt internal cache state.
    first.tools[0].annotations!.readOnlyHint = false;
    first.tools[0].inputSchema.version = 999;

    // 1ms before 15m expiry: both getCachedTools and getCachedTool hit cache with untouched annotations & zero network calls.
    nowMs = 100_000 + 900_000 - 1;
    const cachedSingle = sessionStore.getCachedTool('org-alpha', 'list_campaigns_v1');
    expect(cachedSingle?.annotations).toEqual({ readOnlyHint: true, idempotentHint: true });
    expect(cachedSingle?.inputSchema.version).toBe(1);

    const beforeExpiry = await client.listTools('org-alpha', undefined, ctx);
    expect(beforeExpiry.cached).toBe(true);
    expect(beforeExpiry.tools[0].annotations).toEqual({ readOnlyHint: true, idempotentHint: true });
    expect(toolsListFetchCount).toBe(1);

    // Explicit refresh: true still bypasses unexpired cache.
    serverVersion = 2;
    const forcedRefresh = await client.listTools('org-alpha', { refresh: true }, ctx);
    expect(forcedRefresh.cached).toBe(false);
    expect(forcedRefresh.tools[0].name).toBe('list_campaigns_v2');
    expect(toolsListFetchCount).toBe(2);

    // Advance exactly 15 minutes from forcedRefresh -> cache auto-expires transparently.
    nowMs += 900_000;
    expect(sessionStore.getCachedTools('org-alpha')).toBeNull();
    expect(sessionStore.getCachedTool('org-alpha', 'list_campaigns_v2')).toBeNull();

    serverVersion = 3;
    const afterExpiry = await client.listTools('org-alpha', undefined, ctx);
    expect(afterExpiry.cached).toBe(false);
    expect(afterExpiry.tools[0].name).toBe('list_campaigns_v3');
    expect(toolsListFetchCount).toBe(3);

    // Mutating caller-owned input objects after setCachedTools MUST NOT corrupt cache.
    const directTool = {
      name:        'direct_tool',
      description: 'Direct cache check',
      inputSchema: { type: 'object', version: 1 },
      annotations: { readOnlyHint: true },
    };
    sessionStore.setCachedTools('org-clone-check', [directTool]);
    directTool.annotations.readOnlyHint = false;
    directTool.inputSchema.version = 42;
    const clonedCheck = sessionStore.getCachedTool('org-clone-check', 'direct_tool');
    expect(clonedCheck?.annotations).toEqual({ readOnlyHint: true });
    expect(clonedCheck?.inputSchema.version).toBe(1);

    // Expire again and verify getStatus transparently re-fetches and repopulates fresh cache.
    nowMs += 900_000;
    serverVersion = 4;
    const status = await client.getStatus('org-alpha', ctx);
    expect(status.tool_count).toBe(1);
    expect(toolsListFetchCount).toBe(4);
    expect(sessionStore.getCachedTool('org-alpha', 'list_campaigns_v4')?.annotations).toEqual({
      readOnlyHint:   true,
      idempotentHint: true,
    });
  });
});

describe('BirchCallWorker CLI — Strict timeout_ms & retry_on_rate_limit Validation Without Coercion (AC-11(a), AC-11(c))', () => {
  let previousDecisionPort: ToolDecisionPort;

  beforeEach(() => {
    previousDecisionPort = toolDecisionPort.resolve();
    toolDecisionPort.register({
      requiresApproval: async() => false,
      request:          async() => {
        throw new Error('BirchCallWorker must not trigger approval prompts directly');
      },
    });
  });

  afterEach(() => {
    toolDecisionPort.register(previousDecisionPort);
    vi.useRealTimers();
  });

  // Story: birch/call strictly validates timeout_ms (integer 1000..300000) and retry_on_rate_limit (boolean) with zero BaseTool silent coercion
  // Asked: 2026-12-17 · Source: BIRCH-INTEGRATION-BRIEF.md Addendum & ACCEPTANCE-birch-integration.md (AC-11(a), AC-11(c))
  // Catches: BaseTool.parseInput coercing "banana"/"true"/1/0/null/{} into booleans or "120000"/null into numbers, or invalid bounds hitting the network
  it('rejects invalid timeout_ms and retry_on_rate_limit inputs cleanly before touching the network and forwards valid options', async() => {
    const broker = new SyntheticBrokerPort(async(request) => {
      const body = request.body as { id?: number; method?: string };
      if (body.method === 'initialize') {
        return makeJsonResponse(
          { jsonrpc: '2.0', id: body.id, result: { protocolVersion: BirchMcpClient.PROTOCOL_VERSION } },
          200,
          { 'mcp-session-id': 'sess-cli-1' },
        );
      }
      if (body.method === 'notifications/initialized') {
        return new Response(null, { status: 202 });
      }
      if (body.method === 'tools/call') {
        return makeJsonResponse({
          jsonrpc: '2.0',
          id:      body.id,
          result:  { content: [{ type: 'text', text: 'ok' }], isError: false },
        });
      }
      throw new Error(`Unexpected method: ${ String(body.method) }`);
    });

    const accountsPort = new SyntheticAccountsPort([makeAccount('org-alpha', 'Alpha Media')], 'org-alpha');
    const sessionStore = new BirchSessionStore();
    const transport = new BirchAuthTransport(broker, new SyntheticOAuthRefreshPort(), sessionStore);
    const sendSpy = vi.spyOn(transport, 'send');
    const client = new BirchMcpClient({
      accountResolver: new BirchAccountResolver(accountsPort),
      sessionStore,
      transport,
    });
    const callSpy = vi.spyOn(client, 'callTool');

    const worker = new BirchCallWorker({ getClient: () => client });
    worker.executionContext = makeContext('org-alpha');

    // Schema parity: worker schemaDef and manifest both expose timeout_ms and retry_on_rate_limit without default on retry_on_rate_limit.
    expect(worker.schemaDef.timeout_ms).toMatchObject({ type: 'number', optional: true });
    expect(worker.schemaDef.retry_on_rate_limit).toMatchObject({ type: 'boolean', optional: true });
    expect('default' in worker.schemaDef.retry_on_rate_limit).toBe(false);
    const callManifest = birchToolManifests.find(m => m.name === 'birch_call');
    expect(callManifest?.schemaDef.timeout_ms).toMatchObject({ type: 'number', optional: true });
    expect(callManifest?.schemaDef.retry_on_rate_limit).toMatchObject({ type: 'boolean', optional: true });
    expect(callManifest && 'default' in callManifest.schemaDef.retry_on_rate_limit).toBe(false);

    // Invalid timeout_ms values MUST fail cleanly with invalid_timeout and zero network calls.
    const invalidTimeouts: unknown[] = [999, 300_001, 0, -500, 1_500.5, Number.NaN, '120000', 'abc', null, {}];
    for (const badTimeout of invalidTimeouts) {
      const res = await worker.call({ tool: 'list_campaigns', timeout_ms: badTimeout });
      expect(res.success).toBe(false);
      const err = parseToolPayload(res).error as Record<string, unknown>;
      expect(err.code).toBe('invalid_timeout');
      expect(err.status).toBe(400);
      expect(err.reconnect_required).toBe(false);
    }

    // Invalid retry_on_rate_limit values MUST fail cleanly with invalid_retry_flag (never coerced by BaseTool.parseInput!).
    const invalidRetryFlags: unknown[] = ['banana', 'true', 'false', 1, 0, null, {}];
    for (const badFlag of invalidRetryFlags) {
      const res = await worker.call({ tool: 'list_campaigns', retry_on_rate_limit: badFlag });
      expect(res.success).toBe(false);
      const err = parseToolPayload(res).error as Record<string, unknown>;
      expect(err.code).toBe('invalid_retry_flag');
      expect(err.status).toBe(400);
      expect(err.reconnect_required).toBe(false);
    }

    // JSON-stringified and nested { input: ... } payloads also bypass silent BaseTool coercion.
    const stringifiedBad = await worker.call(JSON.stringify({
      tool:                'list_campaigns',
      timeout_ms:          '120000',
      retry_on_rate_limit: 'banana',
    }));
    expect(stringifiedBad.success).toBe(false);
    expect((parseToolPayload(stringifiedBad).error as Record<string, unknown>).code).toBe('invalid_timeout');

    const nestedBadFlag = await worker.call({
      input: {
        tool:                'list_campaigns',
        retry_on_rate_limit: 'banana',
      },
    });
    expect(nestedBadFlag.success).toBe(false);
    expect((parseToolPayload(nestedBadFlag).error as Record<string, unknown>).code).toBe('invalid_retry_flag');

    // Zero network requests or BirchMcpClient.callTool invocations should have happened for any invalid input.
    expect(callSpy).not.toHaveBeenCalled();
    expect(broker.requests).toHaveLength(0);

    // Direct BirchMcpClient.callTool also enforces strict BirchValidationError on bad timeoutMs / retryOnRateLimit.
    await expect(
      client.callTool('org-alpha', 'list_campaigns', {}, makeContext('org-alpha'), undefined, {
        timeoutMs: 999,
      }),
    ).rejects.toMatchObject({ name: 'BirchValidationError', code: 'invalid_timeout', status: 400 });
    await expect(
      client.callTool('org-alpha', 'list_campaigns', {}, makeContext('org-alpha'), undefined, {
        retryOnRateLimit: 'true' as unknown as boolean,
      }),
    ).rejects.toMatchObject({ name: 'BirchValidationError', code: 'invalid_retry_flag', status: 400 });
    expect(broker.requests).toHaveLength(0);
    callSpy.mockClear();

    // Valid boundary timeout_ms (1000 and 300000) and explicit boolean retry_on_rate_limit pass through accurately.
    const minTimeoutRes = await worker.call({
      tool:                'list_campaigns',
      timeout_ms:          1_000,
      retry_on_rate_limit: true,
    });
    expect(minTimeoutRes.success).toBe(true);
    expect(callSpy).toHaveBeenLastCalledWith(
      undefined,
      'list_campaigns',
      {},
      expect.anything(),
      undefined,
      { timeoutMs: 1_000, retryOnRateLimit: true },
    );

    const maxTimeoutRes = await worker.call({
      tool:                'list_campaigns',
      timeout_ms:          300_000,
      retry_on_rate_limit: false,
    });
    expect(maxTimeoutRes.success).toBe(true);
    expect(callSpy).toHaveBeenLastCalledWith(
      undefined,
      'list_campaigns',
      {},
      expect.anything(),
      undefined,
      { timeoutMs: 300_000, retryOnRateLimit: false },
    );

    // Verify tools/call transport dispatches received bounded timeoutMs and expected retryable flags.
    const toolCallTransportCalls = sendSpy.mock.calls
      .map(call => call[0])
      .filter(req => (req.body as { method?: string } | undefined)?.method === 'tools/call');
    expect(toolCallTransportCalls).toHaveLength(2);
    expect(toolCallTransportCalls[0].retryable).toBe(true);
    expect(toolCallTransportCalls[0].timeoutMs).toBeLessThanOrEqual(1_000);
    expect(toolCallTransportCalls[1].retryable).toBe(false);
    expect(toolCallTransportCalls[1].timeoutMs).toBeLessThanOrEqual(300_000);
  });

  // Story: birch/call timeout_ms bounds stalled SSE streams end-to-end and returns a structured 504 request_timeout error
  // Asked: 2026-12-17 · Source: BIRCH-INTEGRATION-BRIEF.md Addendum & ACCEPTANCE-birch-integration.md (AC-11(a))
  // Catches: BirchCallWorker failing to propagate timeout_ms to SSE stream reads or crashing unhandled on timeout
  it('bounds stalled SSE streams via birch/call timeout_ms and returns structured 504 request_timeout', async() => {
    vi.useFakeTimers();

    const broker = new SyntheticBrokerPort(async(request) => {
      const body = request.body as { id?: number; method?: string };
      if (body.method === 'initialize') {
        return makeJsonResponse(
          { jsonrpc: '2.0', id: body.id, result: { protocolVersion: BirchMcpClient.PROTOCOL_VERSION } },
          200,
          { 'mcp-session-id': 'sess-cli-sse-1' },
        );
      }
      if (body.method === 'notifications/initialized') {
        return new Response(null, { status: 202 });
      }
      const stalledSse = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(new TextEncoder().encode(': keep-alive\n\n'));
        },
      });
      return new Response(stalledSse, { status: 200, headers: { 'content-type': 'text/event-stream' } });
    });

    const accountsPort = new SyntheticAccountsPort([makeAccount('org-alpha', 'Alpha Media')], 'org-alpha');
    const sessionStore = new BirchSessionStore();
    const client = new BirchMcpClient({
      accountResolver: new BirchAccountResolver(accountsPort),
      sessionStore,
      transport:       new BirchAuthTransport(broker, new SyntheticOAuthRefreshPort(), sessionStore),
    });
    const worker = new BirchCallWorker({ getClient: () => client });
    worker.executionContext = makeContext('org-alpha');

    const callPromise = worker.call({ tool: 'run_report', timeout_ms: 1_000 });
    await vi.advanceTimersByTimeAsync(1_000);
    const res = await callPromise;

    expect(res.success).toBe(false);
    const err = parseToolPayload(res).error as Record<string, unknown>;
    expect(err.code).toBe('request_timeout');
    expect(err.status).toBe(504);
  });
});
