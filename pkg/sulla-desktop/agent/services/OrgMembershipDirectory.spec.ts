// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Praxeic Inc.
// SPDX-License-Identifier: GPL-2.0-or-later

import { describe, expect, it, vi } from 'vitest';
import { CloudOrgMembershipSource } from './OrgMembershipDirectory';

class RetryHarness {
  readonly waits: number[] = [];
  now = Date.parse('2027-01-02T00:00:00.000Z');

  readonly sleep = async (milliseconds: number): Promise<void> => {
    this.waits.push(milliseconds);
  };

  readonly clock = (): number => this.now;
}

describe('CloudOrgMembershipSource', () => {
  it('does not retry non-503 HTTP errors', async () => { // risk: availability — permanent client/server errors must fail promptly
    for (const status of [401, 403, 404, 500]) {
      const requester = vi.fn(async () => new Response('{}', { status }));
      const harness = new RetryHarness();
      const source = new CloudOrgMembershipSource(requester, { sleep: harness.sleep });

      await expect(source.organizations()).rejects.toThrow(`Could not list Sulla Cloud organizations (${status})`);
      expect(requester).toHaveBeenCalledTimes(1);
      expect(harness.waits).toEqual([]);
    }
  });

  it('recovers from 503 and honors numeric Retry-After seconds', async () => { // risk: availability — D1 overload should recover without immediate user failure
    const requester = vi.fn()
      .mockResolvedValueOnce(new Response('busy', { status: 503, headers: { 'Retry-After': '2' } }))
      .mockResolvedValueOnce(new Response(JSON.stringify({ data: { organizations: [{ id: 'team-1', name: 'One' }] } }), { status: 200 }));
    const harness = new RetryHarness();
    const source = new CloudOrgMembershipSource(requester, { sleep: harness.sleep });

    await expect(source.organizations()).resolves.toEqual([{ orgId: 'team-1', name: 'One', slug: undefined, memberCount: 0 }]);
    expect(requester).toHaveBeenCalledTimes(2);
    expect(harness.waits).toEqual([2000]);
  });

  it('caps Retry-After and parses HTTP-date values against the injected clock', async () => { // risk: responsiveness — cloud retry headers cannot stall the UI for more than three seconds
    const cappedRequester = vi.fn()
      .mockResolvedValueOnce(new Response('busy', { status: 503, headers: { 'Retry-After': '60' } }))
      .mockResolvedValueOnce(new Response(JSON.stringify({ data: { organizations: [] } }), { status: 200 }));
    const cappedHarness = new RetryHarness();
    await new CloudOrgMembershipSource(cappedRequester, { sleep: cappedHarness.sleep, now: cappedHarness.clock }).organizations();
    expect(cappedHarness.waits).toEqual([3000]);

    const dateRequester = vi.fn()
      .mockResolvedValueOnce(new Response('busy', { status: 503, headers: { 'Retry-After': 'Sat, 02 Jan 2027 00:00:03 GMT' } }))
      .mockResolvedValueOnce(new Response(JSON.stringify({ data: { organizations: [] } }), { status: 200 }));
    const dateHarness = new RetryHarness();
    dateHarness.now = Date.parse('2027-01-02T00:00:00.500Z');
    await new CloudOrgMembershipSource(dateRequester, { sleep: dateHarness.sleep, now: dateHarness.clock }).organizations();
    expect(dateHarness.waits).toEqual([2500]);
  });

  it('uses bounded fallback delays for missing Retry-After and honors an explicit zero', async () => { // risk: responsiveness — untrusted or missing hints retain a short bounded backoff
    const fallbackRequester = vi.fn()
      .mockResolvedValueOnce(new Response('busy', { status: 503 }))
      .mockResolvedValueOnce(new Response('busy', { status: 503, headers: { 'Retry-After': '' } }))
      .mockResolvedValueOnce(new Response(JSON.stringify({ data: { organizations: [] } }), { status: 200 }));
    const fallbackHarness = new RetryHarness();
    await new CloudOrgMembershipSource(fallbackRequester, { sleep: fallbackHarness.sleep }).organizations();
    expect(fallbackHarness.waits).toEqual([500, 1500]);

    const zeroRequester = vi.fn()
      .mockResolvedValueOnce(new Response('busy', { status: 503, headers: { 'Retry-After': '0' } }))
      .mockResolvedValueOnce(new Response(JSON.stringify({ data: { organizations: [] } }), { status: 200 }));
    const zeroHarness = new RetryHarness();
    await new CloudOrgMembershipSource(zeroRequester, { sleep: zeroHarness.sleep }).organizations();
    expect(zeroHarness.waits).toEqual([0]);

    const negativeZeroRequester = vi.fn()
      .mockResolvedValueOnce(new Response('busy', { status: 503, headers: { 'Retry-After': '-0' } }))
      .mockResolvedValueOnce(new Response(JSON.stringify({ data: { organizations: [] } }), { status: 200 }));
    const negativeZeroHarness = new RetryHarness();
    await new CloudOrgMembershipSource(negativeZeroRequester, { sleep: negativeZeroHarness.sleep }).organizations();
    expect(negativeZeroHarness.waits).toEqual([500]);
  });

  it('recovers from a transient requester network failure', async () => { // risk: availability — temporary transport failures should not lose org access
    const requester = vi.fn()
      .mockRejectedValueOnce(new Error('network unavailable'))
      .mockResolvedValueOnce(new Response(JSON.stringify({ data: { organizations: [] } }), { status: 200 }));
    const harness = new RetryHarness();
    await new CloudOrgMembershipSource(requester, { sleep: harness.sleep }).organizations();

    expect(requester).toHaveBeenCalledTimes(2);
    expect(harness.waits).toEqual([500]);
  });

  it('fails fast on permanent local auth and vault errors', async () => { // risk: responsiveness — local account and vault gates are not transient network failures
    for (const message of [
      'Not signed in to Sulla Cloud',
      'Waiting for the vault to be unlocked.',
      'Sign in to Sulla Cloud again.',
    ]) {
      const requester = vi.fn(async () => { throw new Error(message); });
      const harness = new RetryHarness();
      const source = new CloudOrgMembershipSource(requester, { sleep: harness.sleep });

      await expect(source.organizations()).rejects.toThrow(message);
      expect(requester).toHaveBeenCalledTimes(1);
      expect(harness.waits).toEqual([]);
    }
  });

  it('fails fast on vault broker and non-503 status errors', async () => { // risk: responsiveness — permanent local service errors must not enter network backoff
    const errors = [
      Object.assign(new Error('vault broker unavailable'), { name: 'VaultBrokerError' }),
      Object.assign(new Error('request rejected'), { status: 401 }),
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

  it('stops after three 503 attempts and reports the status', async () => { // risk: responsiveness — persistent overload must have a finite failure path
    const requester = vi.fn(async () => new Response('busy', { status: 503 }));
    const harness = new RetryHarness();
    const source = new CloudOrgMembershipSource(requester, { sleep: harness.sleep });

    await expect(source.organizations()).rejects.toThrow('Could not list Sulla Cloud organizations (503)');
    expect(requester).toHaveBeenCalledTimes(3);
    expect(harness.waits).toEqual([500, 1500]);
  });

  it('stops after three network failures and rethrows the last error', async () => { // risk: correctness — exhausted transport errors must retain their cause
    const finalError = new Error('last network failure');
    const requester = vi.fn()
      .mockRejectedValueOnce(new Error('first network failure'))
      .mockRejectedValueOnce(new Error('second network failure'))
      .mockRejectedValueOnce(finalError);
    const harness = new RetryHarness();
    const source = new CloudOrgMembershipSource(requester, { sleep: harness.sleep });

    await expect(source.organizations()).rejects.toBe(finalError);
    expect(requester).toHaveBeenCalledTimes(3);
    expect(harness.waits).toEqual([500, 1500]);
  });

  it('does not retry invalid JSON or invalid response shapes', async () => { // risk: correctness — malformed success payloads must not be mistaken for transient transport errors
    for (const payload of ['{not-json', '{}']) {
      const requester = vi.fn(async () => new Response(payload, { status: 200 }));
      const harness = new RetryHarness();
      const source = new CloudOrgMembershipSource(requester, { sleep: harness.sleep });

      await expect(source.organizations()).rejects.toThrow('Could not list Sulla Cloud organizations (invalid response)');
      expect(requester).toHaveBeenCalledTimes(1);
      expect(harness.waits).toEqual([]);
    }
  });
});
