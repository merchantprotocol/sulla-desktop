// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import { describe, expect, it } from 'vitest';
import { AgentDmCloudError } from '../../../../main/cloud/AgentDmCloudError';
import { ConversationAgentDmsCloudClient } from '../../../../main/cloud/ConversationAgentDmsCloudClient';

type Reply = { status: number; body: unknown } | 'throw';

class ScriptedCloud {
  readonly paths: string[] = [];
  constructor(private readonly replies: Reply[]) {}

  client(): ConversationAgentDmsCloudClient {
    return new ConversationAgentDmsCloudClient((async(method: string, path: string) => {
      this.paths.push(`${ method } ${ path }`);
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
    await expect(client.listDirectory()).resolves.toEqual([{ registrationId: 'reg-b', orgId: 'org-1', displayName: 'Bob' }]);
  });

  it('raises typed session and org refusals for directory reads', async() => {
    // risk: sign-in and tenant isolation; list failures must be distinguishable
    const cloud = new ScriptedCloud([{ status: 401, body: {} }, { status: 404, body: { error: 'org_not_found' } }]);
    const client = cloud.client();
    await expect(client.listDirectory('org-1')).rejects.toMatchObject({ code: 'session_expired' });
    const refusal = await client.listDirectory('org-9').catch(error => error);
    expect(refusal).toBeInstanceOf(AgentDmCloudError);
    expect(refusal.code).toBe('org_not_found');
  });
});
