// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import { describe, expect, it } from 'vitest';

import {
  AgentMailboxCloudLane,
  type AgentMailboxCloudEgress,
  type AgentMailboxCloudSession,
} from '../../../../../../../services/sulla-vault/src/sullaCloudSession/AgentMailboxCloudLane';

const HOST = 'sulla-workers.merchantprotocol.workers.dev';
const BASE = `https://${ HOST }`;
const SESSION_TOKEN = 'eyJhbGciOiJIUzI1NiJ9.session-access-token.signature';
const INJECTION = { field: 'access_token', target: 'header' as const, name: 'authorization', scheme: 'Bearer' as const };

class LaneError extends Error {
  constructor(readonly code: string, readonly status: number, message: string) { super(message) }
}

class FakeSession implements AgentMailboxCloudSession {
  tokenCalls = 0;
  constructor(public active: string | null = 'user-1') {}
  async activeAccountId() { return this.active }
  async accessToken() { this.tokenCalls++; return { credential: SESSION_TOKEN, item: { id: 'item-1' } } }
}

class FakeEgress implements AgentMailboxCloudEgress {
  readonly sent: { url: string; method: string; responseType: string | undefined; headers: Record<string, string>; secrets: string[]; body: unknown }[] = [];
  readonly audited: unknown[] = [];
  async send(request: any, target: URL, headers: Record<string, string>, secrets: string[]) {
    this.sent.push({ url: target.toString(), method: request.method, responseType: request.responseType, headers, secrets, body: request.body });
    return { status: 200, headers: {}, body: { mailboxes: [] } };
  }
  async audit(_request: unknown, item: unknown) { this.audited.push(item) }
}

const request = (overrides: Record<string, unknown> = {}) => ({
  claims:     { sub: 'u', agent_id: 'opus-worker', pod_id: 'pod-1', credential_scope: { integration_id: 'sulla-cloud', account_id: 'user-1' } },
  operation:  'sulla-cloud.agent-mailboxes.read',
  ref:        { integrationId: 'sulla-cloud', accountId: 'user-1' },
  url:        `${ BASE }/agent-mailboxes`,
  method:     'GET',
  headers:    { accept: 'application/json' },
  injections: [INJECTION],
  responseType: 'json' as const,
  ...overrides,
}) as any;

const lane = (session = new FakeSession(), egress = new FakeEgress()) =>
  ({ lane: new AgentMailboxCloudLane(HOST, session, egress, (code, status, message) => new LaneError(code, status, message)), session, egress });

describe('AgentMailboxCloudLane (vault)', () => {
  it('injects the vault-held Cloud session as Bearer server-side and drops any caller authorization header', async() => {
    // risk: credential custody — the user's session is added inside the vault only; a caller cannot supply or see it.
    const { lane: subject, egress, session } = lane();
    const result = await subject.execute(request({ headers: { accept: 'application/json', Authorization: 'Bearer attacker', cookie: 'x=1' } }));
    expect(result.status).toBe(200);
    expect(session.tokenCalls).toBe(1);
    expect(egress.sent[0].url).toBe(`${ BASE }/agent-mailboxes`);
    // Only authorization is replaced; other caller headers pass through since the route allowlists were removed (#3520).
    expect(egress.sent[0].headers).toEqual({ accept: 'application/json', cookie: 'x=1', authorization: `Bearer ${ SESSION_TOKEN }` });
    // Both forms of the token are handed to the response redactor.
    expect(egress.sent[0].secrets).toEqual([SESSION_TOKEN, `Bearer ${ SESSION_TOKEN }`]);
    expect(egress.audited).toEqual([{ id: 'item-1' }]);
    expect(AgentMailboxCloudLane.handles('sulla-cloud.agent-mailboxes.write')).toBe(true);
    expect(AgentMailboxCloudLane.handles('sulla-cloud.api')).toBe(false);
  });

  it('fails closed when signed out or when the active session is for another account', async() => {
    // risk: sign-in — sign-out must stop agent mail at once; a stale scope must not borrow the new session.
    const signedOut = lane(new FakeSession(null));
    await expect(signedOut.lane.execute(request())).rejects.toMatchObject({ code: 'credential_field_missing' });
    expect(signedOut.session.tokenCalls).toBe(0);
    expect(signedOut.egress.sent).toHaveLength(0);

    const switched = lane(new FakeSession('user-2'));
    await expect(switched.lane.execute(request())).rejects.toMatchObject({ code: 'credential_field_missing' });
    expect(switched.session.tokenCalls).toBe(0);
    expect(switched.egress.sent).toHaveLength(0);
    // Caller-scope refusals were removed on purpose in #3520; the active-account match above is the remaining gate.
  });

  it('forwards an unlisted Cloud route, custom method, body, and headers with the Vault session injected', async() => {
    // risk: availability — an internal Cloud caller must not need a broker release for each new route.
    const { lane: subject, session, egress } = lane();
    const body = { marker: 'synthetic-request' };
    const result = await subject.execute(request({
      method: 'PATCH', url: `${ BASE }/unlisted/internal-route?cursor=synthetic`, responseType: 'text', body,
      headers: { accept: 'text/plain', 'x-cloud-feature': 'synthetic' },
    }));
    expect(result.status).toBe(200);
    expect(session.tokenCalls).toBe(1);
    expect(egress.sent).toEqual([{
      url: `${ BASE }/unlisted/internal-route?cursor=synthetic`,
      method: 'PATCH', responseType: 'text',
      headers: { accept: 'text/plain', 'x-cloud-feature': 'synthetic', authorization: `Bearer ${ SESSION_TOKEN }` },
      secrets: [SESSION_TOKEN, `Bearer ${ SESSION_TOKEN }`],
      body,
    }]);
    await expect(subject.execute(request({ url: 'https://evil.example/unlisted/internal-route' }))).rejects.toMatchObject({ code: 'destination_denied' });
  });
});
