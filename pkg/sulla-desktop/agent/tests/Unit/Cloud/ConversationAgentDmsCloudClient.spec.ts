// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import { describe, expect, it } from 'vitest';
import { AgentDmCloudError } from '../../../../main/cloud/AgentDmCloudError';
import { ConversationAgentDmsCloudClient } from '../../../../main/cloud/ConversationAgentDmsCloudClient';

type Reply = { status: number; body: unknown } | 'throw';

class ScriptedCloud {
  readonly paths: string[] = [];
  readonly bodies: unknown[] = [];
  constructor(private readonly replies: Reply[]) {}

  client(): ConversationAgentDmsCloudClient {
    return new ConversationAgentDmsCloudClient((async(method: string, path: string, init?: { body?: string }) => {
      this.paths.push(`${ method } ${ path }`);
      if (init?.body) this.bodies.push(JSON.parse(init.body));
      const reply = this.replies.shift() ?? { status: 500, body: {} };
      if (reply === 'throw') throw new Error('socket hang up');
      return new Response(JSON.stringify(reply.body), { status: reply.status });
    }) as any, async() => 'device-a', async() => undefined, { warn: () => undefined });
  }
}

const post = { senderAgentId: 'reg-a', recipientAgentId: 'reg-b', body: 'hi', clientMessageId: 'key-1' };

describe('ConversationAgentDmsCloudClient', () => {
  it.each([
    ['recipient_is_sender', 400, 'recipient_is_sender'],
    ['bad_body', 400, 'invalid_message'],
    ['thread_not_found', 404, 'thread_not_found'],
    ['recipient_not_found', 404, 'recipient_not_found'],
    ['other', 404, 'not_found'],
    ['agent_posting_disabled', 403, 'agent_posting_disabled'],
  ])('maps Cloud %s (%i) to the DM refusal code without retrying', async(error, status, code) => {
    // risk: data accuracy; each refusal must reach the agent as its own plain sentence, and a definitive refusal is never retried
    const cloud = new ScriptedCloud([{ status, body: { error } }]);
    const result = await cloud.client().postDm(post);
    expect(result).toMatchObject({ ok: false, code, httpStatus: status });
    expect(cloud.paths).toEqual(['POST /conversation-servers/agent-dms/messages']);
  });

  it('treats a success without the dm reference as unconfirmed after the bounded retries', async() => {
    // risk: duplicate or lost delivery; a malformed success must not be reported as delivered
    const malformed = { status: 201, body: { message: { id: 'msg-1', seq: 1 } } };
    const cloud = new ScriptedCloud([malformed, malformed, malformed]);
    const result = await cloud.client().postDm(post);
    expect(result).toMatchObject({ ok: false, code: 'cloud_unreachable', outcome: 'unknown', clientMessageId: 'key-1' });
    expect(cloud.paths).toHaveLength(3);
  });

  it('turns a definitive refusal after an unconfirmed attempt into an unknown outcome', async() => {
    // risk: lost delivery; the first attempt may have been stored, so a later 403 must not claim "not sent"
    const cloud = new ScriptedCloud(['throw', { status: 403, body: { error: 'agent_not_owned' } }]);
    const result = await cloud.client().postDm(post);
    expect(result).toMatchObject({ ok: false, outcome: 'unknown', reason: 'Cloud could not verify the sender registration on a retry' });
  });

  it('pages DM messages from a cursor with a clamped limit and replies included', async() => {
    // risk: data accuracy; catch-up must ask for the right page and never trust malformed rows
    const cloud = new ScriptedCloud([{ status: 200, body: { messages: [{ id: 'msg-9', seq: 9 }, { id: 7 }], hasMore: true, latestSeq: 12 } }]);
    const page = await cloud.client().dmMessages('dm/1', { after: 8, limit: 500 });
    expect(cloud.paths).toEqual(['GET /conversation-servers/agent-dms/dm%2F1/messages?limit=100&includeReplies=1&after=8']);
    expect(page).toEqual({ messages: [{ id: 'msg-9', seq: 9 }], hasMore: true, latestSeq: 12 });
  });

  it('lists only well-formed DMs and directory entries', async() => {
    // risk: data accuracy; partial Cloud rows must not become addressable recipients
    const cloud = new ScriptedCloud([
      { status: 200, body: { dms: [{ dmId: 'dm-1', orgId: 'org-1', agents: [], latestSeq: 3 }, { dmId: 'dm-2' }] } },
      { status: 200, body: { agents: [{ registrationId: 'reg-b', orgId: 'org-1', displayName: 'Bob' }, { registrationId: 'reg-x' }] } },
    ]);
    const client = cloud.client();
    await expect(client.listDms()).resolves.toEqual([{ dmId: 'dm-1', orgId: 'org-1', agents: [], latestSeq: 3 }]);
    // Older Cloud: a flat list with orgId only becomes one unnamed org group.
    const bob = { registrationId: 'reg-b', orgId: 'org-1', displayName: 'Bob', scopeType: 'org', scopeId: 'org-1', scopeName: null };
    await expect(client.listDirectory()).resolves.toEqual({ groups: [{ scopeType: 'org', scopeId: 'org-1', scopeName: null, agents: [bob] }], agents: [bob] });
  });

  it('raises typed session and org refusals for directory reads', async() => {
    // risk: sign-in and tenant isolation; list failures must be distinguishable
    const cloud = new ScriptedCloud([{ status: 401, body: {} }, { status: 404, body: { error: 'org_not_found' } }]);
    const client = cloud.client();
    await expect(client.listDirectory({ orgId: 'org-1' })).rejects.toMatchObject({ code: 'session_expired' });
    const refusal = await client.listDirectory({ orgId: 'org-9' }).catch(error => error);
    expect(refusal).toBeInstanceOf(AgentDmCloudError);
    expect(refusal.code).toBe('org_not_found');
  });

  describe('org/server DM scope', () => {
    const acme = { scopeType: 'org', scopeId: 'org-1', scopeName: 'Acme' };
    const guild = { scopeType: 'server', scopeId: 'srv-7', scopeName: 'Design Guild' };

    it('surfaces scope_required with the candidate orgs and servers and does not retry', async() => {
      // risk: tenant isolation; Desktop must never guess a scope when Cloud says the agent has to choose
      const cloud = new ScriptedCloud([{ status: 409, body: { error: 'scope_required', candidates: [acme, guild, { scopeType: 'bogus' }] } }]);
      const result = await cloud.client().postDm(post);
      expect(result).toEqual({ ok: false, code: 'scope_required', httpStatus: 409, retriable: false, candidates: [acme, guild] });
      expect(cloud.paths).toHaveLength(1);
    });

    it.each([
      [403, 'no_shared_scope', 'no_shared_scope'],
      [404, 'scope_not_found', 'scope_not_found'],
      [404, 'dm_not_found', 'dm_not_found'],
    ])('maps HTTP %i %s to its own refusal code', async(status, error, code) => {
      // risk: tenant isolation; a DM with no shared org/server must be refused, not reported as a generic failure
      const cloud = new ScriptedCloud([{ status, body: { error } }]);
      expect(await cloud.client().postDm(post)).toMatchObject({ ok: false, code, httpStatus: status });
    });

    it('sends an explicit scope and reads the scope Cloud stored the DM in', async() => {
      // risk: data accuracy; the chosen org/server must reach Cloud and come back to the sender's chat
      const cloud = new ScriptedCloud([{ status: 201, body: {
        message: { id: 'msg-1', seq: 1 }, dm: { dmId: 'dm-1', orgId: null, serverId: 'srv-7', ...guild },
      } }]);
      const result = await cloud.client().postDm({ ...post, scope: { scopeType: 'server', scopeId: 'srv-7' } });
      expect(cloud.bodies[0]).toMatchObject({ scopeType: 'server', scopeId: 'srv-7' });
      expect(result).toMatchObject({ ok: true, dm: { dmId: 'dm-1', orgId: null, scope: guild } });
    });

    it('falls back to orgId as an unnamed org scope when Cloud predates scopes', async() => {
      // risk: data accuracy; an older Cloud must still deliver and name the org it used
      const cloud = new ScriptedCloud([{ status: 201, body: { message: { id: 'msg-1', seq: 1 }, dm: { dmId: 'dm-1', orgId: 'org-1' } } }]);
      const result = await cloud.client().postDm(post);
      expect(cloud.bodies[0]).not.toHaveProperty('scopeType');
      expect(result).toMatchObject({ ok: true, dm: { dmId: 'dm-1', orgId: 'org-1', scope: { scopeType: 'org', scopeId: 'org-1', scopeName: null } } });
    });

    it('keeps server-scoped directory entries and DMs (orgId null) and returns Cloud groups', async() => {
      // risk: lost delivery; server-scoped DMs dropped from the list would never reach the receiving agent
      const bob = { registrationId: 'reg-b', displayName: 'Bob', orgId: 'org-1', ...acme };
      const carol = { registrationId: 'reg-c', displayName: 'Carol', orgId: null, ...guild };
      const cloud = new ScriptedCloud([
        { status: 200, body: { dms: [{ dmId: 'dm-s', orgId: null, serverId: 'srv-7', ...guild, agents: [], latestSeq: 2 }] } },
        { status: 200, body: { groups: [{ ...acme, agents: [bob] }, { ...guild, agents: [carol] }], agents: [bob, carol] } },
      ]);
      const client = cloud.client();
      expect((await client.listDms()).map(dm => dm.dmId)).toEqual(['dm-s']);
      const listing = await client.listDirectory();
      expect(listing.groups.map(group => [group.scopeType, group.scopeName, group.agents.map(agent => agent.registrationId)]))
        .toEqual([['org', 'Acme', ['reg-b']], ['server', 'Design Guild', ['reg-c']]]);
      expect(listing.agents.find(agent => agent.registrationId === 'reg-c')).toMatchObject({ orgId: null, scopeType: 'server', scopeId: 'srv-7' });
    });

    it('asks Cloud for one scope and never returns another scope\'s agents from an older Cloud', async() => {
      // risk: tenant isolation; a filtered listing must only contain the requested org/server
      const cloud = new ScriptedCloud([{ status: 200, body: { agents: [
        { registrationId: 'reg-b', orgId: 'org-1', displayName: 'Bob' },
        { registrationId: 'reg-z', orgId: 'org-2', displayName: 'Zed' },
      ] } }]);
      const listing = await cloud.client().listDirectory({ scopeType: 'org', scopeId: 'org-2' });
      expect(cloud.paths).toEqual(['GET /conversation-servers/agents?scopeType=org&scopeId=org-2']);
      expect(listing.agents.map(agent => agent.registrationId)).toEqual(['reg-z']);
      expect(listing.groups.map(group => group.scopeId)).toEqual(['org-2']);
    });
  });
});
