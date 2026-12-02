// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import { describe, expect, it } from 'vitest';
import { ConversationAgentDmsIpcController, ConversationAgentDmViewService } from '../../../../main/ConversationAgentDmsIpc';
import { ConversationAgentDmsCloudClient } from '../../../../main/cloud/ConversationAgentDmsCloudClient';
import type { IpcListener, IpcRegistrar } from '../../../../main/ipc/IpcController';

type Reply = { status: number; body: unknown };

/** The real Cloud client over a scripted transport that records method, path and JSON body. */
class ScriptedCloud {
  readonly calls: Array<{ path: string; body: unknown }> = [];
  constructor(private readonly replies: Reply[]) {}

  client(deviceId = 'device-a'): ConversationAgentDmsCloudClient {
    return new ConversationAgentDmsCloudClient((async(method: string, path: string, init?: { body?: string }) => {
      this.calls.push({ path: `${ method } ${ path }`, body: init?.body ? JSON.parse(init.body) : undefined });
      const reply = this.replies.shift() ?? { status: 500, body: {} };
      return new Response(JSON.stringify(reply.body), { status: reply.status });
    }) as any, async() => deviceId, async() => undefined, { warn: () => undefined });
  }
}

class FakeIpc implements IpcRegistrar {
  readonly handlers = new Map<string, IpcListener>();
  handle(channel: string, listener: IpcListener): void { this.handlers.set(channel, listener) }
  invoke(channel: string, ...args: unknown[]): Promise<any> { return Promise.resolve(this.handlers.get(channel)!({}, ...args)) }
}

const participant = (id: string, deviceId: string) => ({ registrationId: id, displayName: id, ownerUserId: `owner-${ id }`, ownerDisplayName: `Owner ${ id }`, deviceId, deviceLabel: null });
const stored = { id: 'msg-1', seq: 7, authorUserId: 'user-ann', authorAgentId: null, authorKind: 'human', kind: 'text', body: 'hello', recipientAgentId: 'reg-imac', clientMessageId: 'key-1' };
const send = { dmId: 'dm-acme', recipientAgentId: 'reg-imac', body: 'hello', clientMessageId: 'key-1' };

function bridge(cloud: ScriptedCloud, deviceId = 'device-a') {
  const ipc = new FakeIpc();
  new ConversationAgentDmsIpcController(
    ipc,
    new ConversationAgentDmViewService(cloud.client(deviceId)),
    () => () => undefined,
    () => undefined,
  ).register();
  return ipc;
}

describe('agent DM human send (main)', () => {
  it('posts only recipient, text and idempotency key to the human-messages route; renderer-supplied identity never reaches Cloud', async() => {
    // risk: permissions; the human author must come from the Cloud session, never from the renderer
    const cloud = new ScriptedCloud([{ status: 201, body: { message: stored, replayed: false } }]);
    const ipc = bridge(cloud);

    const outcome = await ipc.invoke('conversation-agent-dms:send', { ...send, authorUserId: 'user-evil', ownerUserId: 'user-evil', orgId: 'org-evil' });

    expect(cloud.calls).toEqual([{ path: 'POST /conversation-servers/agent-dms/dm-acme/human-messages', body: { recipientAgentId: 'reg-imac', body: 'hello', clientMessageId: 'key-1' } }]);
    expect(outcome).toEqual({ ok: true, message: stored, replayed: false });
  });

  it.each([
    ['an empty body', { ...send, body: '' }],
    ['a whitespace body', { ...send, body: '   ' }],
    ['a body over 4000 characters', { ...send, body: 'x'.repeat(4001) }],
    ['no clientMessageId', { ...send, clientMessageId: undefined }],
    ['no recipient', { ...send, recipientAgentId: '' }],
    ['no dmId', { ...send, dmId: undefined }],
    ['a non-object', 'hello'],
  ])('refuses %s in main without calling Cloud', async(_label, input) => {
    // risk: data accuracy; malformed or over-limit sends are stopped before they leave the device
    const cloud = new ScriptedCloud([]);
    const outcome = await bridge(cloud).invoke('conversation-agent-dms:send', input);
    expect(outcome).toEqual({ ok: false, code: 'invalid_message', retriable: false });
    expect(cloud.calls).toEqual([]);
  });

  it('accepts a body of exactly 4000 characters', async() => {
    // risk: data accuracy; the upper bound itself is a valid message
    const cloud = new ScriptedCloud([{ status: 201, body: { message: stored, replayed: false } }]);
    const outcome = await bridge(cloud).invoke('conversation-agent-dms:send', { ...send, body: 'x'.repeat(4000) });
    expect(outcome.ok).toBe(true);
    expect((cloud.calls[0].body as { body: string }).body).toHaveLength(4000);
  });

  it.each([
    [403, 'not_owner'],
    [403, 'not_member'],
    [400, 'invalid_recipient'],
    [400, 'body_length'],
    [404, 'dm_not_found'],
  ])('maps Cloud %i %s to its own refusal code and does not retry', async(status, error) => {
    // risk: permissions; each Cloud refusal reaches the composer as itself, and a definitive refusal is never resent
    const cloud = new ScriptedCloud([{ status, body: { error } }]);
    const outcome = await bridge(cloud).invoke('conversation-agent-dms:send', send);
    expect(outcome).toEqual({ ok: false, code: error, httpStatus: status, retriable: false });
    expect(cloud.calls).toHaveLength(1);
  });

  it('does not restore the obsolete public-scope refusal from an older Cloud response', async() => { // risk: permissions; an obsolete visibility rule must not be treated as a Desktop policy
    const cloud = new ScriptedCloud([{ status: 403, body: { error: 'public_scope' } }]);
    const outcome = await bridge(cloud).invoke('conversation-agent-dms:send', send);
    expect(outcome).toEqual({ ok: false, code: 'unknown', httpStatus: 403, retriable: false });
  });

  it('retries a Cloud 5xx with the same clientMessageId so Cloud can return the stored row', async() => {
    // risk: duplicate side effect; a retried human message must not be stored (and answered) twice
    const cloud = new ScriptedCloud([{ status: 503, body: {} }, { status: 200, body: { message: stored, replayed: true } }]);
    const outcome = await bridge(cloud).invoke('conversation-agent-dms:send', send);
    expect(outcome).toEqual({ ok: true, message: stored, replayed: true });
    expect(cloud.calls.map(call => (call.body as { clientMessageId: string }).clientMessageId)).toEqual(['key-1', 'key-1']);
  });

  it('marks the participants registered on this device from the trusted device id', async() => {
    // risk: data accuracy; the recipient rule depends on knowing which side is local
    const cloud = new ScriptedCloud([{ status: 200, body: { dms: [
      { dmId: 'dm-acme', orgId: 'org-acme', scopeType: 'org', scopeId: 'org-acme', scopeName: 'Acme', agents: [participant('reg-mac', 'device-a'), participant('reg-imac', 'device-b')], latestSeq: 1 },
    ] } }]);
    const outcome = await bridge(cloud, 'device-a').invoke('conversation-agent-dms:list');
    expect(outcome.dms[0].localRegistrationIds).toEqual(['reg-mac']);
  });
});
