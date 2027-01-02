// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Praxeic Inc.
// SPDX-License-Identifier: GPL-2.0-or-later

import { describe, expect, it, vi } from 'vitest';
import { CloudOrgMembershipSource } from '../../../services/OrgMembershipDirectory';

class RetryHarness {
  readonly waits: number[] = [];
  now = Date.parse('2027-01-02T00:00:00.000Z');

  readonly sleep = async (milliseconds: number): Promise<void> => {
    this.waits.push(milliseconds);
  };

  readonly clock = (): number => this.now;
}

describe('CloudOrgMembershipSource', () => {
  it('uses the requester without a Desktop bearer and returns memberships', async () => {
    // risk: data accuracy — container-vault sessions must list the signed-in user's organizations
    let captured: unknown;
    const requester = async (method: string, path: string, options?: { headers?: Record<string, string> }): Promise<Response> => {
      captured = { method, path, headers: options?.headers };
      return new Response(JSON.stringify({ data: { organizations: [{ id: 'team-1', name: 'One-person team', memberCount: 1 }] } }), { status: 200 });
    };
    const source = new CloudOrgMembershipSource(requester);

    await expect(source.organizations()).resolves.toEqual([{ orgId: 'team-1', name: 'One-person team', slug: undefined, memberCount: 1 }]);
    expect(captured).toEqual({ method: 'GET', path: '/cloud-dashboard/v1/organizations', headers: undefined });
  });

  it('does not retry non-503 HTTP errors', async () => {
    // risk: responsiveness — permanent HTTP failures must not enter retry backoff
    for (const status of [401, 403, 404, 500]) {
      const requester = vi.fn(async () => new Response('{}', { status }));
      const harness = new RetryHarness();
      const source = new CloudOrgMembershipSource(requester, { sleep: harness.sleep });

      await expect(source.organizations()).rejects.toThrow(`Could not list Sulla Cloud organizations (${status})`);
      expect(requester).toHaveBeenCalledTimes(1);
      expect(harness.waits).toEqual([]);
    }
  });

  it('fails fast on non-503 transport errors with either status field', async () => {
    // risk: responsiveness — transport status metadata must not let permanent failures enter the retry loop
    const errors = [
      Object.assign(new Error('bad gateway'), { status: 502 }),
      Object.assign(new Error('bad gateway'), { statusCode: 502 }),
      Object.assign(new Error('bad gateway'), { status: 'unknown', statusCode: 502 }),
    ];

    for (const error of errors) {
      const requester = vi.fn(async () => { throw error; });
      const harness = new RetryHarness();
      const source = new CloudOrgMembershipSource(requester, { sleep: harness.sleep });

      await expect(source.organizations()).rejects.toBe(error);
      expect(requester).toHaveBeenCalledTimes(1);
      expect(harness.waits).toEqual([]);
    }
  });

  it('recovers from a 503 and honors numeric Retry-After seconds', async () => {
    // risk: availability — transient D1 overload should recover without losing organization access
    const requester = vi.fn()
      .mockResolvedValueOnce(new Response('busy', { status: 503, headers: { 'Retry-After': '2' } }))
      .mockResolvedValueOnce(new Response(JSON.stringify({ data: { organizations: [{ id: 'team-1', name: 'One' }] } }), { status: 200 }));
    const harness = new RetryHarness();
    const source = new CloudOrgMembershipSource(requester, { sleep: harness.sleep });

    await expect(source.organizations()).resolves.toEqual([{ orgId: 'team-1', name: 'One', slug: undefined, memberCount: 0 }]);
    expect(requester).toHaveBeenCalledTimes(2);
    expect(harness.waits).toEqual([2000]);
  });

  it('parses, caps, and rejects Retry-After values safely', async () => {
    // risk: responsiveness — server-provided retry hints cannot stall the UI or turn malformed hints into distant dates
    const cases = [
      { value: 'Sat, 02 Jan 2027 00:00:03 GMT', now: Date.parse('2027-01-02T00:00:00.500Z'), expected: 2500 },
      { value: '60', expected: 3000 },
      { value: '0', expected: 0 },
      { value: '-0', now: 0, expected: 500 },
      { value: '-5', now: 0, expected: 500 },
      { value: '+2', now: 0, expected: 500 },
      { value: 'not-a-date', expected: 500 },
    ];

    for (const testCase of cases) {
      const requester = vi.fn()
        .mockResolvedValueOnce(new Response('busy', { status: 503, headers: { 'Retry-After': testCase.value } }))
        .mockResolvedValueOnce(new Response(JSON.stringify({ data: { organizations: [] } }), { status: 200 }));
      const harness = new RetryHarness();
      if (testCase.now !== undefined) harness.now = testCase.now;
      await new CloudOrgMembershipSource(requester, { sleep: harness.sleep, now: harness.clock }).organizations();
      expect(harness.waits).toEqual([testCase.expected]);
    }
  });

  it('uses bounded fallback delays when Retry-After is missing', async () => {
    // risk: responsiveness — absent hints retain a short, bounded retry schedule
    const requester = vi.fn()
      .mockResolvedValueOnce(new Response('busy', { status: 503 }))
      .mockResolvedValueOnce(new Response('busy', { status: 503, headers: { 'Retry-After': '' } }))
      .mockResolvedValueOnce(new Response(JSON.stringify({ data: { organizations: [] } }), { status: 200 }));
    const harness = new RetryHarness();

    await new CloudOrgMembershipSource(requester, { sleep: harness.sleep }).organizations();
    expect(harness.waits).toEqual([500, 1500]);
  });

  it('cancels the body of a 503 response before retrying', async () => {
    // risk: resource cleanup — retrying unread response bodies must release their stream
    const cancel = vi.fn();
    const requester = vi.fn()
      .mockResolvedValueOnce(new Response(new ReadableStream({ cancel }), { status: 503 }))
      .mockResolvedValueOnce(new Response(JSON.stringify({ data: { organizations: [] } }), { status: 200 }));
    const harness = new RetryHarness();

    await new CloudOrgMembershipSource(requester, { sleep: harness.sleep }).organizations();
    expect(requester).toHaveBeenCalledTimes(2);
    expect(cancel).toHaveBeenCalledTimes(1);
  });

  it('cancels exhausted 503 response bodies and then reports the final status', async () => {
    // risk: resource cleanup — persistent overload must close every unread response body on the finite failure path
    const cancellations = [vi.fn(), vi.fn(), vi.fn()];
    const requester = vi.fn()
      .mockResolvedValueOnce(new Response(new ReadableStream({ cancel: cancellations[0] }), { status: 503 }))
      .mockResolvedValueOnce(new Response(new ReadableStream({ cancel: cancellations[1] }), { status: 503 }))
      .mockResolvedValueOnce(new Response(new ReadableStream({ cancel: cancellations[2] }), { status: 503 }));
    const harness = new RetryHarness();

    await expect(new CloudOrgMembershipSource(requester, { sleep: harness.sleep }).organizations())
      .rejects.toThrow('Could not list Sulla Cloud organizations (503)');
    expect(requester).toHaveBeenCalledTimes(3);
    expect(cancellations.map(cancel => cancel.mock.calls.length)).toEqual([1, 1, 1]);
    expect(harness.waits).toEqual([500, 1500]);
  });

  it('retries eligible VaultBrokerError transport statuses and recovers', async () => {
    // risk: availability — container-vault transient Cloud failures must recover without retrying arbitrary broker failures
    const retryableErrors = [
      Object.assign(new Error('upstream failed'), { name: 'VaultBrokerError', status: 502, code: 'upstream_failed', retryable: true }),
      Object.assign(new Error('vault busy'), { name: 'VaultBrokerError', status: 503, code: 'VAULT_BUSY', retryable: true }),
      Object.assign(new Error('upstream timeout'), { name: 'VaultBrokerError', status: 504, code: 'upstream_timeout', retryable: true }),
      Object.assign(new Error('database unavailable'), { name: 'VaultBrokerError', status: 503, code: 'database_unavailable', retryable: false }),
    ];

    for (const error of retryableErrors) {
      const requester = vi.fn()
        .mockRejectedValueOnce(error)
        .mockResolvedValueOnce(new Response(JSON.stringify({ data: { organizations: [] } }), { status: 200 }));
      const harness = new RetryHarness();

      await expect(new CloudOrgMembershipSource(requester, { sleep: harness.sleep }).organizations()).resolves.toEqual([]);
      expect(requester).toHaveBeenCalledTimes(2);
      expect(harness.waits).toEqual([500]);
    }
  });

  it('fails fast on VaultBrokerError authentication and permanent statuses', async () => {
    // risk: auth and responsiveness — expired sessions and permanent broker errors must never be retried
    const errors = [
      Object.assign(new Error('expired session'), { name: 'VaultBrokerError', status: 401, code: 'upstream_failed', retryable: true }),
      Object.assign(new Error('forbidden'), { name: 'VaultBrokerError', status: 403, code: 'forbidden', retryable: true }),
      Object.assign(new Error('server error'), { name: 'VaultBrokerError', status: 500, code: 'internal_error', retryable: true }),
      Object.assign(new Error('vault unavailable'), { name: 'VaultBrokerError', status: 503, code: 'vault_unavailable', retryable: false }),
    ];

    for (const error of errors) {
      const requester = vi.fn(async () => { throw error; });
      const harness = new RetryHarness();

      await expect(new CloudOrgMembershipSource(requester, { sleep: harness.sleep }).organizations()).rejects.toBe(error);
      expect(requester).toHaveBeenCalledTimes(1);
      expect(harness.waits).toEqual([]);
    }
  });

  it('fails fast on abort, timeout, and permanent local vault errors', async () => {
    // risk: responsiveness — user cancellation and local trust/configuration failures must not trigger repeated long waits
    const errors = [
      Object.assign(new Error('request aborted'), { name: 'AbortError' }),
      Object.assign(new Error('request timed out'), { name: 'TimeoutError' }),
      ...[
        'OS-protected vault service identity is unavailable',
        'Vault service identity is empty',
        'Vault TLS certificate pin verification failed',
        'Vault control transport only accepts the local vault origin',
        'OS-protected vault broker identity is unavailable',
        'Vault broker endpoint must use HTTPS at the configured Desktop or tools service address',
        'Vault approval service identity is not configured',
        'Not signed in to Sulla Cloud',
        'Waiting for the vault to be unlocked.',
        'Sign in to Sulla Cloud again.',
        'Update Sulla Vault to use Sulla Cloud features.',
        'Desktop vault cloud service is unavailable',
        'Sulla Cloud path must be relative',
        'Slack credential injection requires the Vault broker',
      ].map(message => new Error(message)),
    ];

    for (const error of errors) {
      const requester = vi.fn(async () => { throw error; });
      const harness = new RetryHarness();

      await expect(new CloudOrgMembershipSource(requester, { sleep: harness.sleep }).organizations()).rejects.toBe(error);
      expect(requester).toHaveBeenCalledTimes(1);
      expect(harness.waits).toEqual([]);
    }
  });

  it('retries a transient network TypeError and recovers', async () => {
    // risk: availability — a temporary fetch failure must use the bounded retry path
    const requester = vi.fn()
      .mockRejectedValueOnce(new TypeError('fetch failed'))
      .mockResolvedValueOnce(new Response(JSON.stringify({ data: { organizations: [] } }), { status: 200 }));
    const harness = new RetryHarness();

    await expect(new CloudOrgMembershipSource(requester, { sleep: harness.sleep }).organizations()).resolves.toEqual([]);
    expect(requester).toHaveBeenCalledTimes(2);
    expect(harness.waits).toEqual([500]);
  });

  it('stops after three network failures and rethrows the final error', async () => {
    // risk: correctness — exhausted transport errors must retain their original cause
    const finalError = new Error('last network failure');
    const requester = vi.fn()
      .mockRejectedValueOnce(new Error('first network failure'))
      .mockRejectedValueOnce(new Error('second network failure'))
      .mockRejectedValueOnce(finalError);
    const harness = new RetryHarness();

    await expect(new CloudOrgMembershipSource(requester, { sleep: harness.sleep }).organizations()).rejects.toBe(finalError);
    expect(requester).toHaveBeenCalledTimes(3);
    expect(harness.waits).toEqual([500, 1500]);
  });

  it('fails fast when a 200 response has malformed JSON or a missing organizations array', async () => {
    // risk: data accuracy — malformed success payloads must not be mistaken for an empty membership list
    for (const payload of ['{not-json', '{}']) {
      const requester = vi.fn(async () => new Response(payload, { status: 200 }));
      const harness = new RetryHarness();

      await expect(new CloudOrgMembershipSource(requester, { sleep: harness.sleep }).organizations())
        .rejects.toThrow('Could not list Sulla Cloud organizations (invalid response)');
      expect(requester).toHaveBeenCalledTimes(1);
      expect(harness.waits).toEqual([]);
    }
  });
});
