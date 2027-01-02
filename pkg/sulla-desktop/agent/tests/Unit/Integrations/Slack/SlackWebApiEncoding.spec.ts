// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Praxeic Inc.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { describe, expect, it, vi } from 'vitest';
import { BrokerSlackApiTransport } from '../../../../integrations/slack/BrokerSlackApiTransport';
import { SlackWebApiEncodingPolicy } from '../../../../integrations/slack/SlackWebApiEncodingPolicy';
import { SlackWebApiRequestSerializer } from '../../../../integrations/slack/SlackWebApiRequestSerializer';
import type { SlackApiTransportRequest } from '../../../../integrations/slack/SlackApiTransport';
import { SlackAccountResolver } from '../../../../integrations/slack/SlackAccountResolver';
import { SlackWebApiClient } from '../../../../integrations/slack/SlackWebApiClient';
import { SlackWorkspaceAccountRegistry } from '../../../../channels/SlackWorkspaceAccountRegistry';
import { SlackWorkspaceRegistrar } from '../../../../../main/cloud/slack/SlackWorkspaceRegistrar';
import { BrokerHttpBody } from '../../../../../../../services/sulla-vault/src/localAuthority/BrokerHttpBody.js';
import { LocalAuthorityCrypto } from '../../../../../../../services/sulla-vault/src/localAuthority/LocalAuthorityCrypto.js';

const context = {
  thread_id: 'thread-test',
  credential_scope: { integration_id: 'slack', account_id: 'account-test' },
} as SlackApiTransportRequest['executionContext'];

function transportHarness() {
  const calls: Array<Record<string, unknown>> = [];
  const broker = {
    requestFor: vi.fn((_ctx: unknown, request: Record<string, unknown>) => {
      calls.push(request);
      return request;
    }),
    execute: vi.fn(async() => ({ status: 200, body: { ok: true } })),
  };
  const transport = new BrokerSlackApiTransport(
    { requireConfiguredCredentialBroker: () => broker } as never,
    () => ({ getAccounts: async() => [{ account_id: 'account-test' }] }) as never,
    { executeWithApproval: async(input: { execute: (approvalId?: string) => Promise<unknown> }) => input.execute() } as never,
  );
  return { transport, calls };
}

describe('Slack Web API encoding', () => {
  // Story: Jonathon can read and look up Slack Web API data so Slack receives the parameters in form-urlencoded requests.
  // Asked: 2027-01-01 · Source: Slack Web API form-encoding epic brief
  // Catches: lookup calls being sent as JSON or with an incorrect URL, method, content type, or encoded body.
  it('sends read and lookup methods as exact POST form requests, including an empty auth.test body', async() => {
    const { transport, calls } = transportHarness();
    const cases: Array<{ method: string; body: Record<string, unknown>; encoded: string }> = [
      { method: 'bots.info', body: { bot: 'B123' }, encoded: 'bot=B123' },
      { method: 'users.info', body: { user: 'U123' }, encoded: 'user=U123' },
      { method: 'users.list', body: { limit: 200 }, encoded: 'limit=200' },
      { method: 'users.lookupByEmail', body: { email: 'person%40example.test' }, encoded: 'email=person%2540example.test' },
      { method: 'conversations.list', body: { types: 'public_channel,private_channel' }, encoded: 'types=public_channel%2Cprivate_channel' },
      { method: 'conversations.replies', body: { channel: 'C123', ts: '1.2' }, encoded: 'channel=C123&ts=1.2' },
      { method: 'conversations.history', body: { channel: 'C123' }, encoded: 'channel=C123' },
      { method: 'auth.test', body: {}, encoded: '' },
    ];
    for (const entry of cases) {
      await transport.call({ accountId: 'account-test', method: entry.method, body: entry.body, executionContext: context });
      expect(calls.at(-1)).toEqual(expect.objectContaining({
        method: 'POST', url: `https://slack.com/api/${ entry.method }`,
        headers: { 'content-type': 'application/x-www-form-urlencoded; charset=utf-8' }, body: entry.encoded,
      }));
    }
  });

  // Story: Jonathon can make structured Slack writes while preserving meaningful falsey values.
  // Asked: 2027-01-01 · Source: Slack Web API form-encoding epic brief
  // Catches: structured write requests being form-encoded or dropping null, false, zero, or empty string fields.
  it('sends structured write methods as JSON with only undefined fields removed', async() => {
    const { transport, calls } = transportHarness();
    const methods = ['chat.postMessage', 'chat.update', 'reactions.remove', 'reactions.add', 'canvases.sections.lookup', 'lists.items.list', 'slackLists.items.list', 'views.open'];
    for (const method of methods) {
      await transport.call({ accountId: 'account-test', method, body: { keepNull: null, keepFalse: false, keepZero: 0, keepEmpty: '', omit: undefined }, executionContext: context });
      expect(calls.at(-1)).toEqual(expect.objectContaining({
        method: 'POST', url: `https://slack.com/api/${ method }`,
        headers: { 'content-type': 'application/json; charset=utf-8' },
        body: { keepNull: null, keepFalse: false, keepZero: 0, keepEmpty: '' },
      }));
    }
  });

  // Story: Jonathon can call Slack Web API methods safely without ambiguous or path-smuggled method names.
  // Asked: 2027-01-01 · Source: Slack Web API form-encoding epic brief
  // Catches: a method alias changing encoding unexpectedly or an invalid method escaping the Slack API path.
  it('validates methods, preserves exact-case policy, and serializes form values without invalid entries', () => {
    const policy = new SlackWebApiEncodingPolicy();
    const serializer = new SlackWebApiRequestSerializer(policy);
    expect(policy.resolve(' chat.postMessage ')).toBe('json');
    expect(policy.resolve('chat.postmessage')).toBe('form');
    expect(policy.validateMethod(' users.info ')).toBe('users.info');
    for (const invalid of ['', ' ', '../foo', 'users.info?x=1', 'a/b', '.', '..', '.foo', 'foo.', 'a..b']) {
      expect(() => policy.resolve(invalid)).toThrow();
    }
    expect(serializer.serialize('users.info', {
      absent: undefined, nil: null, nan: Number.NaN, infinity: Number.POSITIVE_INFINITY, invalidDate: new Date(Number.NaN),
      enabled: false, count: 0, big: 12n, when: new Date('2025-01-02T03:04:05.000Z'), nested: { a: 1 }, values: [1, 'x'],
    }).body).toBe('enabled=false&count=0&big=12&when=2025-01-02T03%3A04%3A05.000Z&nested=%7B%22a%22%3A1%7D&values=%5B1%2C%22x%22%5D');
    expect(serializer.serialize('auth.test', null).body).toBe('');
    expect(serializer.serialize('auth.test', undefined).body).toBe('');
    expect(serializer.serialize('auth.test', [] as never).body).toBe('');
  });

  // Story: Jonathon can use Slack Web API methods safely without malformed runtime method values or unsafe JSON fields.
  // Asked: 2027-01-01 · Source: Slack Web API form-encoding epic brief and Opus review follow-up
  // Catches: malformed method values escaping validation or unsafe values reaching Slack in structured JSON bodies.
  it('rejects non-string and dot-segment methods and removes unsafe JSON entries', () => {
    const policy = new SlackWebApiEncodingPolicy();
    const serializer = new SlackWebApiRequestSerializer(policy);
    for (const invalid of [null, undefined, 123] as never[]) {
      for (const operation of [() => policy.validateMethod(invalid), () => policy.resolve(invalid)]) {
        let thrown: unknown;
        try { operation(); } catch (error) { thrown = error; }
        expect(thrown).toBeInstanceOf(Error);
        expect(thrown).not.toBeInstanceOf(TypeError);
      }
    }
    for (const invalid of ['.', '..', '.foo', 'foo.', 'a..b']) {
      expect(() => policy.validateMethod(invalid)).toThrow();
      expect(() => policy.resolve(invalid)).toThrow();
    }

    const unsafeBody: Record<string, unknown> = { keepNull: null, keepFalse: false, keepZero: 0, keepEmpty: '' };
    Object.defineProperty(unsafeBody, '__proto__', { value: 'unsafe', enumerable: true });
    unsafeBody.callback = () => undefined;
    unsafeBody.marker = Symbol('unsafe');
    expect(serializer.serialize('chat.postMessage', unsafeBody).body).toEqual({
      keepNull: null, keepFalse: false, keepZero: 0, keepEmpty: '',
    });
  });

  // Story: Jonathon can use existing broker transport constructor call shapes while Slack requests remain correctly serialized.
  // Asked: 2027-01-01 · Source: Slack Web API form-encoding epic brief
  // Catches: adding serializer injection breaking existing zero-argument or three-argument transport construction.
  it('keeps zero-argument and three-argument transport construction compatible', () => {
    expect(() => new BrokerSlackApiTransport()).not.toThrow();
    expect(() => new BrokerSlackApiTransport({} as never, () => ({ getAccounts: async() => [] }) as never, {} as never)).not.toThrow();
  });

  // Story: Jonathon can register a Slack workspace after bots.info returns its app_id through the real Web API client and broker transport.
  // Asked: 2027-01-01 · Source: Slack Web API form-encoding epic brief
  // Catches: bot metadata being lost because bots.info parameters are not form-encoded, causing Cloud registration to be skipped.
  it('registers the app id returned by bots.info after sending bot as a form field', async() => {
    const requests: Array<Record<string, unknown>> = [];
    const broker = {
      requestFor: (_ctx: unknown, request: Record<string, unknown>) => { requests.push(request); return request; },
      execute: async(request: Record<string, unknown>) => ({ status: 200, body: request.url === 'https://slack.com/api/auth.test'
        ? { ok: true, team_id: 'T123', user_id: 'U123', bot_id: 'B123' }
        : { ok: true, bot: { app_id: 'A123' } } }),
    };
    const transport = new BrokerSlackApiTransport(
      { requireConfiguredCredentialBroker: () => broker } as never,
      () => ({ getAccounts: async() => [{ account_id: 'account-test', credentialRequired: true }] }) as never,
      { executeWithApproval: async(input: { execute: () => Promise<unknown> }) => input.execute() } as never,
    );
    const api = new SlackWebApiClient(transport, new SlackAccountResolver({ getActiveAccountId: async() => 'account-test', getAccounts: async() => [{ account_id: 'account-test' }] } as never));
    const cloud = { registerWorkspace: vi.fn(async() => ({ ok: true, signingSecretStored: true, claimStatus: 'pending' })) };
    const registrar = new SlackWorkspaceRegistrar(cloud as never, new SlackWorkspaceAccountRegistry(), {
      getAccounts: async() => [{ account_id: 'account-test', credentialRequired: true }],
    } as never, { issue: async() => context as never }, api, { warn: vi.fn(), info: vi.fn() });
    await registrar.registerConnectedWorkspaces();
    expect(requests[1]).toEqual(expect.objectContaining({ url: 'https://slack.com/api/bots.info', method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded; charset=utf-8' }, body: 'bot=B123' }));
    expect(cloud.registerWorkspace).toHaveBeenCalledWith('A123', 'T123', 'account-test');
  });

  // Story: Jonathon can send form bodies through Vault without changing their bytes, including empty auth.test bodies.
  // Asked: 2027-01-01 · Source: Slack Web API form-encoding epic brief
  // Catches: raw form data being JSON-quoted or an empty request receiving nonzero body bytes/content length.
  it('passes raw and empty form strings to Vault as exact UTF-8 bytes', () => {
    const raw = BrokerHttpBody.serializeBrokerBody('bot=B123&team_id=T123');
    const empty = BrokerHttpBody.serializeBrokerBody('');
    expect(raw.toString('utf8')).toBe('bot=B123&team_id=T123');
    expect(raw[0]).not.toBe(0x22);
    expect(empty).toHaveLength(0);
    const headers: Record<string, string> = { 'content-type': 'application/x-www-form-urlencoded; charset=utf-8' };
    headers['content-length'] = String(empty.byteLength);
    expect(headers).toEqual({ 'content-type': 'application/x-www-form-urlencoded; charset=utf-8', 'content-length': '0' });
  });

  // Story: Jonathon can retry an askFirst Slack form request after approval without changing the operation digest.
  // Asked: 2027-01-01 · Source: Slack Web API form-encoding epic brief
  // Catches: the initial request and approvalId retry diverging in the serialized operation digest seen by Vault.
  it('keeps the Vault operation digest stable across the approvalId retry', async() => {
    const requests: Array<Record<string, unknown>> = [];
    const broker = {
      requestFor: (_ctx: unknown, request: Record<string, unknown>) => {
        const withClaims = { ...request, claims: { userId: 'synthetic-user', agentId: 'synthetic-agent' } };
        requests.push(structuredClone(withClaims));
        return withClaims;
      },
      execute: vi.fn(async(request: Record<string, unknown>) => ({ status: 200, body: { ok: true, request } })),
    };
    const transport = new BrokerSlackApiTransport(
      { requireConfiguredCredentialBroker: () => broker } as never,
      () => ({ getAccounts: async() => [{ account_id: 'account-test' }] }) as never,
      { executeWithApproval: async(input: { execute: (approvalId?: string) => Promise<unknown> }) => {
        await input.execute(); // Simulate the pre-approval execution; the retry must reuse this operation.
        return input.execute('synthetic-approval-id');
      } } as never,
    );
    await transport.call({ accountId: 'account-test', method: 'users.info', body: { user: 'U123' }, executionContext: context });
    expect(requests).toHaveLength(2);
    expect(requests[0]).toMatchObject({ body: 'user=U123', headers: { 'content-type': 'application/x-www-form-urlencoded; charset=utf-8' } });
    expect(requests[1]).toMatchObject({ ...requests[0], approvalId: 'synthetic-approval-id' });
    expect(LocalAuthorityCrypto.operationDigest(requests[0] as never)).toBe(LocalAuthorityCrypto.operationDigest(requests[1] as never));
  });
});
