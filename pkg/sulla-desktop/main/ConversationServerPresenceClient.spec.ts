// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import { describe, expect, it } from 'vitest';
import { ConversationServerPresenceClient } from './ConversationServerPresenceClient';

type Call = { method: string; path: string; body?: string };
const LEASE = 'lease-0123456789';

function client(respond: (call: Call) => Response | Promise<Response>) {
  const calls: Call[] = [];
  const presence = new ConversationServerPresenceClient(async(method, path, init) => {
    const call = { method, path, body: init?.body as string | undefined };
    calls.push(call);
    return respond(call);
  });
  return { presence, calls };
}

describe('ConversationServerPresenceClient', () => {
  it('renews the lease with PUT /conversation-servers/:id/presence and reads Cloud\'s renew interval', async() => {
    // risk: data accuracy; the heartbeat must match Cloud's CLOUD-3 contract exactly or the viewer is never counted
    const { presence, calls } = client(() => new Response(JSON.stringify({ serverId: 'srv-a', onlineCount: 3, leaseTtlSeconds: 90, renewIntervalSeconds: 30 }), { status: 200 }));
    await expect(presence.heartbeat('srv-a', LEASE)).resolves.toEqual({ ok: true, renewIntervalSeconds: 30 });
    expect(calls).toEqual([{ method: 'PUT', path: '/conversation-servers/srv-a/presence', body: JSON.stringify({ leaseId: LEASE }) }]);
  });

  it('releases only this window\'s lease, never all of the account\'s leases', async() => {
    // risk: data accuracy; leaving a server in one window must not drop the user's other devices
    const { presence, calls } = client(() => new Response('{}', { status: 200 }));
    await expect(presence.release('srv-a', LEASE)).resolves.toEqual({ ok: true, renewIntervalSeconds: null });
    expect(calls).toEqual([{ method: 'DELETE', path: `/conversation-servers/srv-a/presence?leaseId=${ LEASE }`, body: undefined }]);
  });

  it('maps every failure to a reason without throwing, so an older Cloud is silent', async() => {
    // risk: reliability; a Cloud without the route (404), a non-member (403) or an outage must never surface an error
    const cases: [number, string][] = [[404, 'unsupported'], [405, 'unsupported'], [400, 'unsupported'], [403, 'forbidden'], [401, 'signed_out'], [503, 'unavailable'], [500, 'unavailable']];
    for (const [status, reason] of cases) {
      const { presence } = client(() => new Response(JSON.stringify({ error: 'x' }), { status }));
      await expect(presence.heartbeat('srv-a', LEASE)).resolves.toEqual({ ok: false, reason });
    }
    const offline = client(() => { throw new Error('fetch failed'); });
    await expect(offline.presence.heartbeat('srv-a', LEASE)).resolves.toEqual({ ok: false, reason: 'unavailable' });
    const signedOut = client(() => { throw new Error('Not signed in to Sulla Cloud'); });
    await expect(signedOut.presence.release('srv-a', LEASE)).resolves.toEqual({ ok: false, reason: 'signed_out' });
  });

  it('never sends a malformed server id or lease id to Cloud', async() => {
    // risk: input validation; renderer input must not reach Cloud paths or bodies unchecked
    const { presence, calls } = client(() => new Response('{}', { status: 200 }));
    await expect(presence.heartbeat('../admin', LEASE)).resolves.toEqual({ ok: false, reason: 'invalid' });
    await expect(presence.heartbeat('srv-a', 'short')).resolves.toEqual({ ok: false, reason: 'invalid' });
    await expect(presence.release('srv-a', 'bad lease id!')).resolves.toEqual({ ok: false, reason: 'invalid' });
    await expect(presence.heartbeat(undefined, undefined)).resolves.toEqual({ ok: false, reason: 'invalid' });
    expect(calls).toEqual([]);
  });

  it('falls back to the default renew interval when Cloud omits or garbles it', async() => {
    // risk: cost; a missing interval must not become 0 (a tight loop)
    const { presence } = client(() => new Response(JSON.stringify({ onlineCount: 1, renewIntervalSeconds: 'soon' }), { status: 200 }));
    await expect(presence.heartbeat('srv-a', LEASE)).resolves.toEqual({ ok: true, renewIntervalSeconds: null });
  });
});
