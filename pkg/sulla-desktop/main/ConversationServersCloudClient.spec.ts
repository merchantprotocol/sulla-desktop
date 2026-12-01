// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import { describe, expect, it } from 'vitest';
import { ConversationServersCloudClient } from './ConversationServersCloudClient';
import { VaultBrokerError } from '../vault-broker/VaultBrokerError';

const deviceId = async() => 'device-test-1';
const noDelay = async() => undefined;

describe('ConversationServersCloudClient', () => {
  it('uses the documented per-member preference contract, including null to inherit', async() => {
    // risk: permissions and data accuracy; notification choices must be persisted only through the scoped API contract
    const calls: { method: string; path: string; body?: string }[] = [];
    const client = new ConversationServersCloudClient(async(method, path, init) => {
      calls.push({ method, path, body: init?.body as string | undefined });
      return new Response(JSON.stringify({ level: 'mentions', preference: null, channelOverride: 'mentions', serverDefault: 'all' }), { status: 200 });
    }, deviceId, noDelay);

    const preference = await client.channelPreference('server/1', 'channel 2');
    await client.setChannelPreference('server/1', 'channel 2', 'nothing');
    await client.setChannelPreference('server/1', 'channel 2', null);

    expect(preference).toMatchObject({ level: 'mentions', preference: null, channelOverride: 'mentions', serverDefault: 'all' });
    expect(calls.map(({ method, path }) => [method, path])).toEqual([
      ['GET', '/conversation-servers/server%2F1/channels/channel%202/notification-preference'],
      ['PUT', '/conversation-servers/server%2F1/channels/channel%202/notification-preference'],
      ['PUT', '/conversation-servers/server%2F1/channels/channel%202/notification-preference'],
    ]);
    expect(calls.slice(1).map(call => JSON.parse(call.body ?? 'null'))).toEqual([{ level: 'nothing' }, { level: null }]);
  });

  it('writes and clears a channel override only through the PATCH override route', async() => {
    // risk: authorization/policy; channel defaults are distinct from per-member preference controls
    const calls: { method: string; path: string; body?: string }[] = [];
    const client = new ConversationServersCloudClient(async(method, path, init) => { calls.push({ method, path, body: init?.body as string | undefined }); return new Response('{}', { status: 200 }); }, deviceId, noDelay);
    await client.setChannelOverride('s1', 'c1', 'mentions'); await client.setChannelOverride('s1', 'c1', null);
    expect(calls.map(call => [call.method, call.path, JSON.parse(call.body ?? 'null')])).toEqual([
      ['PATCH', '/conversation-servers/s1/channels/c1/notification-override', { level: 'mentions' }],
      ['PATCH', '/conversation-servers/s1/channels/c1/notification-override', { level: null }],
    ]);
  });

  it('gives the rail only joined public servers, leaves list() and Discover on the browse scope, and adds a server once joined', async() => {
    // risk: membership/data accuracy; a listed-but-not-joined public server must never appear on the rail as if joined
    const members = new Set(['joined-srv', 'unlisted-srv']);
    const rows = [
      { id: 'listed-srv', name: 'Listed', visibility: 'public', discovery: 'listed' },
      { id: 'joined-srv', name: 'Joined', visibility: 'public', discovery: 'listed' },
      { id: 'unlisted-srv', name: 'Invite only', visibility: 'public', discovery: 'unlisted' },
    ];
    const paths: string[] = [];
    // A Cloud fake with the production contract: scope=joined returns memberships, the default scope returns listed rows.
    const cloud = async(method: string, path: string) => {
      paths.push(`${method} ${path}`);
      if (path.endsWith('/join')) { members.add(path.split('/')[2]); return new Response(JSON.stringify({ serverId: path.split('/')[2], joined: true }), { status: 200 }); }
      const joinedOnly = path.endsWith('?scope=joined');
      const servers = rows.filter(row => joinedOnly ? members.has(row.id) : row.discovery === 'listed').map(row => ({ ...row, joined: members.has(row.id) }));
      return new Response(JSON.stringify({ servers }), { status: 200 });
    };
    const client = new ConversationServersCloudClient(cloud, deviceId, noDelay);

    expect((await client.listJoined()).map(server => server.id)).toEqual(['joined-srv', 'unlisted-srv']);
    expect((await client.list()).map(server => server.id)).toEqual(['listed-srv', 'joined-srv']);
    expect((await client.discover()).map(server => [server.id, server.joined])).toEqual([['listed-srv', false], ['joined-srv', true]]);
    await client.join('listed-srv');
    expect((await client.listJoined()).map(server => server.id)).toEqual(['listed-srv', 'joined-srv', 'unlisted-srv']);
    expect(paths).toEqual([
      'GET /conversation-servers?scope=joined', 'GET /conversation-servers', 'GET /conversation-servers',
      'POST /conversation-servers/listed-srv/join', 'GET /conversation-servers?scope=joined',
    ]);
  });

  it('passes a real Discover member count through and drops a malformed one', async() => {
    // risk: data accuracy; Discover must show Cloud's real member count or none, never a made-up or garbled number
    const client = new ConversationServersCloudClient(async() => new Response(JSON.stringify({ servers: [
      { id: 'counted', name: 'Counted', visibility: 'public', discovery: 'listed', joined: false, memberCount: 4812 },
      { id: 'text', name: 'Text', visibility: 'public', discovery: 'listed', joined: false, memberCount: '4812' },
      { id: 'none', name: 'None', visibility: 'public', discovery: 'listed', joined: false },
    ] }), { status: 200 }), deviceId, noDelay);
    expect((await client.discover()).map(server => [server.id, server.memberCount])).toEqual([['counted', 4812], ['text', undefined], ['none', undefined]]);
  });

  it('passes the server profile and a present online count through to Discover, and nothing it cannot validate', async() => {
    // risk: data accuracy; Discover must show Cloud's real profile and presence, and never invent an online count
    const client = new ConversationServersCloudClient(async() => new Response(JSON.stringify({ servers: [
      { id: 'full', name: 'Full', visibility: 'public', discovery: 'listed', joined: false, ownerUserId: 'owner-secret', notificationDefault: 'all',
        description: ' Shop with agents ', category: 'small_business', agentPolicy: 'mention', a2aEnabled: true, memberCount: 2340, onlineCount: 140 },
      { id: 'zero', name: 'Zero', visibility: 'public', discovery: 'listed', joined: true, onlineCount: 0, a2aEnabled: false },
      { id: 'legacy', name: 'Legacy', visibility: 'public', discovery: 'listed', joined: false },
      { id: 'bad', name: 'Bad', visibility: 'public', discovery: 'listed', joined: false, onlineCount: '12', category: 'local', agentPolicy: 'always', a2aEnabled: 1, description: 7 },
    ] }), { status: 200 }), deviceId, noDelay);
    const rows = await client.discover();
    expect(rows[0]).toEqual({ id: 'full', name: 'Full', visibility: 'public', discovery: 'listed', joined: false,
      description: 'Shop with agents', category: 'small_business', agentPolicy: 'mention', a2aEnabled: true, memberCount: 2340, onlineCount: 140 });
    expect(rows[1]).toMatchObject({ id: 'zero', onlineCount: 0, a2aEnabled: false });
    expect(Object.keys(rows[2]).sort()).toEqual(['discovery', 'id', 'joined', 'name', 'visibility']);
    expect(Object.keys(rows[3]).sort()).toEqual(['discovery', 'id', 'joined', 'name', 'visibility']);
  });

  it('puts nothing on the rail when Cloud ignores scope=joined and omits the joined flag', async() => {
    // risk: membership; an older Cloud answering with its browse list must fail closed, not leak non-members onto the rail
    const client = new ConversationServersCloudClient(async() => new Response(JSON.stringify({ servers: [
      { id: 'community', name: 'Sulla Community', visibility: 'public', discovery: 'listed' },
      { id: 'makers', name: 'Makers', visibility: 'public', discovery: 'listed' },
    ] }), { status: 200 }), deviceId, noDelay);
    expect(await client.listJoined()).toEqual([]);
  });

  it('keeps only joined, public, non-organization rows on the rail', async() => {
    // risk: membership/tenant isolation; joined:false, organization and org-scoped rows never enter the public rail
    const client = new ConversationServersCloudClient(async() => new Response(JSON.stringify({ servers: [
      { id: 'mine', name: 'Mine', visibility: 'public', joined: true },
      { id: 'theirs', name: 'Theirs', visibility: 'public', joined: false },
      { id: 'org-row', name: 'Org', visibility: 'organization', orgId: 'org-1', joined: true },
      { id: 'scoped', name: 'Scoped', visibility: 'public', orgId: 'org-1', joined: true },
    ] }), { status: 200 }), deviceId, noDelay);
    expect((await client.listJoined()).map(server => server.id)).toEqual(['mine']);
  });

  it('surfaces failed API reads instead of presenting fabricated empty server data', async() => {
    // risk: data accuracy; a denied/failed Cloud read must not look like an actually empty public server list
    const client = new ConversationServersCloudClient(async() => new Response('{}', { status: 503 }), deviceId, noDelay);
    await expect(client.list()).rejects.toThrow('Conversation servers unavailable (503)');
  });

  it('maps an unauthorized server list to session_expired', async() => {
    // risk: sign-in and delivery; an expired session must not be misreported as a network outage
    const client = new ConversationServersCloudClient(async() => new Response('{}', { status: 401 }), deviceId, noDelay);
    await expect(client.list()).rejects.toMatchObject({ name: 'A2aCloudError', code: 'session_expired', httpStatus: 401 });
  });

  it('maps a not-signed-in transport error to session_expired on server listing', async() => {
    // risk: sign-in and delivery; missing Cloud authentication must request sign-in rather than an unreachable retry
    const client = new ConversationServersCloudClient(async() => { throw new Error('Not signed in to Sulla Cloud'); }, deviceId, noDelay);
    await expect(client.list()).rejects.toMatchObject({ name: 'A2aCloudError', code: 'session_expired' });
  });

  it('keeps cloud_unreachable while retaining safe cause metadata for a local broker policy denial', async() => {
    // risk: registrations; a vault allowlist denial must be diagnosable without logging a Cloud HTTP status or payload
    const brokerFailure = new VaultBrokerError('policy_denied', 'Sulla Cloud request path or method is not allowlisted', 403);
    const client = new ConversationServersCloudClient(async() => { throw brokerFailure; }, deviceId, noDelay, { warn: () => undefined });

    await expect(client.registerAgent('org-legacy-32hex', 'agent-1', 'Agent One')).rejects.toMatchObject({
      name: 'A2aCloudError',
      code: 'cloud_unreachable',
      httpStatus: undefined,
      diagnosticCause: { name: 'VaultBrokerError', message: 'Sulla Cloud request path or method is not allowlisted' },
    });
  });

  it('uses the channel message, cursor and unread contracts without accepting invalid sends or cursors', async() => {
    // risk: message delivery and read-state accuracy; sends must be scoped and invalid cursors must never advance read state
    const calls: { method: string; path: string; body?: string; headers?: HeadersInit }[] = [];
    const client = new ConversationServersCloudClient(async(method, path, init) => {
      calls.push({ method, path, body: init?.body as string | undefined, headers: init?.headers });
      return new Response(JSON.stringify({ messages: [{ id: 'm1', seq: 9, body: 'hello' }], latestSeq: 9 }), { status: 200 });
    }, deviceId, noDelay);
    await client.messages('server/1', 'channel 2', 12, 7);
    await client.sendMessage('server/1', 'channel 2', ' hello ');
    await client.markRead('server/1', 'channel 2', 9);
    await client.unread('server/1');
    expect(calls.map(({ method, path }) => [method, path])).toEqual([
      ['GET', '/conversation-servers/server%2F1/channels/channel%202/messages?limit=50&before=12&after=7'],
      ['POST', '/conversation-servers/server%2F1/channels/channel%202/messages'],
      ['POST', '/conversation-servers/server%2F1/channels/channel%202/read'],
      ['GET', '/conversation-servers/server%2F1/unread'],
    ]);
    expect(JSON.parse(calls[1].body ?? 'null')).toEqual({ body: 'hello', kind: 'text' });
    expect(JSON.parse(calls[2].body ?? 'null')).toEqual({ seq: 9 });
    expect(calls.every(call => new Headers(call.headers).get('X-Sulla-Device-Id') === 'device-test-1')).toBe(true);
    expect(() => client.sendMessage('s', 'c', '   ')).toThrow('between 1 and 4000');
    expect(() => client.markRead('s', 'c', -1)).toThrow('Invalid read cursor');
  });

  it('adds includeReplies=1 only when requested while preserving after pagination', async() => {
    // risk: data accuracy; catch-up must include A2A thread replies after the persisted cursor
    const paths: string[] = [];
    const client = new ConversationServersCloudClient(async(_method, path) => { paths.push(path); return new Response('{"messages":[]}', { status: 200 }); }, deviceId, noDelay);
    await client.messages('s1', 'c1', undefined, 18, { includeReplies: true });
    await client.messages('s1', 'c1', undefined, 19);
    expect(paths).toEqual([
      '/conversation-servers/s1/channels/c1/messages?limit=50&after=18&includeReplies=1',
      '/conversation-servers/s1/channels/c1/messages?limit=50&after=19',
    ]);
  });

  it('registers, archives and lists channel agents with the shared route contract and device header', async() => {
    // risk: authorization and identity isolation; registrations must be scoped to this Desktop device and channel
    const calls: { method: string; path: string; body?: string; headers?: HeadersInit }[] = [];
    const registration = { registrationId: 'reg-1', orgId: 'org-1', ownerUserId: 'user-1', deviceId: 'device-test-1', localAgentId: 'agent-1', displayName: 'Agent One', status: 'active' };
    const agent = { registrationId: 'reg-1', localAgentId: 'agent-1', displayName: 'Agent One', ownerUserId: 'user-1', ownerDisplayName: 'Person One', deviceId: 'device-test-1', deviceLabel: 'MacBook', isSelfDevice: true };
    const client = new ConversationServersCloudClient(async(method, path, init) => {
      calls.push({ method, path, body: init?.body as string | undefined, headers: init?.headers });
      if (method === 'PUT') return new Response(JSON.stringify({ registration }), { status: 200 });
      if (method === 'GET') return new Response(JSON.stringify({ agents: [agent] }), { status: 200 });
      return new Response(null, { status: 204 });
    }, deviceId, noDelay);

    await expect(client.registerAgent('org/1', 'agent/1', 'Agent One')).resolves.toMatchObject({ registrationId: 'reg-1' });
    await expect(client.listChannelAgents('server 1', 'channel 1')).resolves.toEqual([agent]);
    await client.archiveAgent('reg/1');
    expect(calls.map(call => [call.method, call.path])).toEqual([
      ['PUT', '/conversation-servers/agent-registrations'],
      ['GET', '/conversation-servers/server%201/channels/channel%201/agents'],
      ['DELETE', '/conversation-servers/agent-registrations/reg%2F1'],
    ]);
    expect(JSON.parse(calls[0].body ?? 'null')).toEqual({ orgId: 'org/1', localAgentId: 'agent/1', displayName: 'Agent One' });
    expect(calls.every(call => new Headers(call.headers).get('X-Sulla-Device-Id') === 'device-test-1')).toBe(true);
  });

  it.each([
    [400, { error: 'invalid_message' }, 'invalid_message'],
    [401, { error: 'session_expired' }, 'session_expired'],
    [403, { error: 'agent_not_owned' }, 'agent_not_owned'],
    [403, { error: 'agent_posting_disabled' }, 'agent_posting_disabled'],
    [404, { error: 'not_found' }, 'not_found'],
    [404, { error: 'recipient_not_found' }, 'recipient_not_found'],
    [409, { error: 'client_message_id_reused' }, 'client_message_id_reused'],
    [409, { error: 'a2a_hop_limit_reached', maxHops: 10 }, 'a2a_hop_limit_reached'],
    [429, { error: 'rate_limited' }, 'rate_limited'],
    [422, { error: 'unprocessable_entity' }, 'unknown'],
  ] as const)('maps HTTP %i body %j to A2A code %s', async(status, body, code) => {
    // risk: authorization and delivery; every refusal must remain distinguishable so the tool never reports false success
    const client = new ConversationServersCloudClient(async() => new Response(JSON.stringify(body), { status }), deviceId, noDelay);
    const result = await client.postA2a({ serverId: 's', channelId: 'c', body: 'hello', senderAgentId: 'sender', recipientAgentId: 'recipient', clientMessageId: 'same-id' });
    expect(result).toMatchObject({ ok: false, code, httpStatus: status, retriable: false });
    if (code === 'a2a_hop_limit_reached') expect(result).toMatchObject({ maxHops: 10 });
  });

  it('retries only transient failures twice using the same idempotency key and returns that key if confirmation stays unknown', async() => {
    // risk: duplicate/lost sends; all attempts must use one key and exhaustion must give the agent a safe retry id
    const calls: { path: string; body: string; header: string | null }[] = [];
    const client = new ConversationServersCloudClient(async(_method, path, init) => {
      calls.push({ path, body: String(init?.body), header: new Headers(init?.headers).get('X-Sulla-Device-Id') });
      return new Response('{"error":"temporarily_unavailable"}', { status: 503 });
    }, deviceId, noDelay);
    const result = await client.postA2a({ serverId: 's', channelId: 'c', body: 'hello', senderAgentId: 'sender', recipientAgentId: 'recipient', clientMessageId: 'fixed-key' });

    expect(result).toMatchObject({ ok: false, code: 'cloud_unreachable', retriable: true, clientMessageId: 'fixed-key' });
    expect(calls).toHaveLength(3);
    expect(new Set(calls.map(call => call.body)).size).toBe(1);
    expect(JSON.parse(calls[0].body).clientMessageId).toBe('fixed-key');
    expect(calls.every(call => call.header === 'device-test-1')).toBe(true);
  });

  it('preserves unknown delivery state when a lost first response is followed by a session-expired refusal', async() => {
    // risk: duplicate/lost sends; a late 401 cannot prove that the earlier request was not committed
    let attempts = 0;
    const client = new ConversationServersCloudClient(async() => {
      attempts++;
      if (attempts === 1) throw new Error('socket closed after request write');
      return new Response('{"error":"session_expired"}', { status: 401 });
    }, deviceId, noDelay);
    const result = await client.postA2a({ serverId: 's', channelId: 'c', body: 'hello', senderAgentId: 'sender', recipientAgentId: 'recipient', clientMessageId: 'safe-key' });
    expect(result).toMatchObject({ ok: false, code: 'cloud_unreachable', retriable: true, clientMessageId: 'safe-key', outcome: 'unknown', reason: 'the Cloud session expired during a retry' });
    expect(attempts).toBe(2);
  });

  it('preserves unknown delivery state when a lost first response is followed by rate limiting', async() => {
    // risk: duplicate/lost sends; a 429 after a lost response does not establish that the earlier request was not accepted
    let attempts = 0;
    const client = new ConversationServersCloudClient(async() => {
      attempts++;
      if (attempts === 1) throw new Error('socket closed after request write');
      return new Response('{"error":"rate_limited"}', { status: 429 });
    }, deviceId, noDelay);
    const result = await client.postA2a({ serverId: 's', channelId: 'c', body: 'hello', senderAgentId: 'sender', recipientAgentId: 'recipient', clientMessageId: 'safe-key' });
    expect(result).toMatchObject({ ok: false, code: 'cloud_unreachable', retriable: true, clientMessageId: 'safe-key', outcome: 'unknown', reason: 'Cloud rate-limited a retry' });
    expect(attempts).toBe(2);
  });

  it('treats a malformed 2xx response as an unknown outcome with the retry key', async() => {
    // risk: duplicate/lost sends; a success status without a valid message DTO may follow a committed post
    let attempts = 0;
    const client = new ConversationServersCloudClient(async() => { attempts++; return new Response('{}', { status: 200 }); }, deviceId, noDelay);
    const result = await client.postA2a({ serverId: 's', channelId: 'c', body: 'hello', senderAgentId: 'sender', recipientAgentId: 'recipient', clientMessageId: 'safe-key' });
    expect(result).toMatchObject({ ok: false, code: 'cloud_unreachable', retriable: true, clientMessageId: 'safe-key', outcome: 'unknown', reason: 'Cloud returned an invalid success response (HTTP 200)' });
    expect(attempts).toBe(3);
  });

  it('reuses one idempotency key on the safe retry that receives Cloud replay', async() => {
    // risk: duplicate sends after a response is lost; a retry must replay rather than create a second message
    const ids: string[] = [];
    let attempt = 0;
    const client = new ConversationServersCloudClient(async(_method, _path, init) => {
      ids.push(JSON.parse(String(init?.body)).clientMessageId);
      attempt++;
      if (attempt === 1) throw new Error('socket closed after request write');
      return new Response(JSON.stringify({ message: { id: 'm1', seq: 4, body: 'hello' }, replayed: true }), { status: 200 });
    }, deviceId, noDelay);
    const result = await client.postA2a({ serverId: 's', channelId: 'c', body: 'hello', senderAgentId: 'sender', recipientAgentId: 'recipient', clientMessageId: 'retry-key' });
    expect(result).toMatchObject({ ok: true, message: { id: 'm1', seq: 4 }, replayed: true });
    expect(ids).toEqual(['retry-key', 'retry-key']);
  });

  it('does not retry a 4xx refusal', async() => {
    // risk: permissions; a deterministic refusal must not be replayed as if the request were transient
    let calls = 0;
    const client = new ConversationServersCloudClient(async() => { calls++; return new Response('{"error":"agent_posting_disabled"}', { status: 403 }); }, deviceId, noDelay);
    const result = await client.postA2a({ serverId: 's', channelId: 'c', body: 'hello', senderAgentId: 'sender', recipientAgentId: 'recipient', clientMessageId: 'fixed-key' });
    expect(result).toMatchObject({ ok: false, code: 'agent_posting_disabled' });
    expect(calls).toBe(1);
  });

  it('posts A2A at the root or thread route and returns replay metadata', async() => {
    // risk: thread accuracy; replies must stay in the Cloud root thread and expose replay state
    const calls: { path: string; body: string }[] = [];
    const client = new ConversationServersCloudClient(async(_method, path, init) => {
      calls.push({ path, body: String(init?.body) });
      return new Response(JSON.stringify({ message: { id: 'reply-2', seq: 8, body: 'response' }, replayed: false }), { status: 200 });
    }, deviceId, noDelay);
    const result = await client.postA2a({ serverId: 's/1', channelId: 'c 1', threadRootId: 'root/1', body: 'response', senderAgentId: 'sender-reg', recipientAgentId: 'recipient-reg', clientMessageId: 'key-2' });
    expect(calls[0].path).toBe('/conversation-servers/s%2F1/channels/c%201/messages/root%2F1/thread');
    expect(JSON.parse(calls[0].body)).toEqual({ kind: 'a2a', body: 'response', agentId: 'sender-reg', recipientAgentId: 'recipient-reg', clientMessageId: 'key-2' });
    expect(result).toMatchObject({ ok: true, message: { id: 'reply-2', seq: 8 }, replayed: false });
  });
});
