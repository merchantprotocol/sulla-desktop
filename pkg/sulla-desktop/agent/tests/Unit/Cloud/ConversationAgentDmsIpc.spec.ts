// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import { describe, expect, it } from 'vitest';
import { ConversationAgentDmsIpcController, ConversationAgentDmViewService } from '../../../../main/ConversationAgentDmsIpc';
import { ConversationAgentDmsCloudClient } from '../../../../main/cloud/ConversationAgentDmsCloudClient';
import type { IpcListener, IpcRegistrar } from '../../../../main/ipc/IpcController';

type Reply = { status: number; body: unknown };

/** Records every Cloud request the real client makes; the session itself lives in cloudRequest, not here. */
class RecordingCloud {
  readonly requests: string[] = [];
  constructor(private readonly replies: Reply[]) {}

  client(): ConversationAgentDmsCloudClient {
    return new ConversationAgentDmsCloudClient((async(method: string, path: string) => {
      this.requests.push(`${ method } ${ path }`);
      const reply = this.replies.shift() ?? { status: 500, body: {} };
      return new Response(JSON.stringify(reply.body), { status: reply.status });
    }) as any, async() => 'device-a', async() => undefined, { warn: () => undefined });
  }
}

class FakeIpc implements IpcRegistrar {
  readonly handlers = new Map<string, IpcListener>();
  handle(channel: string, listener: IpcListener): void { this.handlers.set(channel, listener) }
  invoke(channel: string, ...args: unknown[]): Promise<any> { return Promise.resolve(this.handlers.get(channel)!({}, ...args)) }
}

const participant = (id: string) => ({ registrationId: id, displayName: id, ownerUserId: `owner-${ id }`, ownerDisplayName: `Owner ${ id }`, deviceId: 'd', deviceLabel: null });

function controller(cloud: RecordingCloud) {
  const ipc = new FakeIpc();
  const sent: Array<[string, unknown]> = [];
  let nudge: ((dmId: string) => void) | null = null;
  new ConversationAgentDmsIpcController(
    ipc,
    new ConversationAgentDmViewService(cloud.client()),
    listener => { nudge = listener; return () => { nudge = null } },
    (channel, payload) => sent.push([channel, payload]),
  ).register();
  return { ipc, sent, nudge: (dmId: string) => nudge?.(dmId) };
}

describe('ConversationAgentDmsIpcController', () => {
  it('lists DMs from the session alone; an org or scope sent by the renderer never reaches Cloud', async() => {
    // risk: tenant isolation; the renderer must not be able to widen or redirect the listing
    const cloud = new RecordingCloud([{ status: 200, body: { dms: [
      { dmId: 'dm-acme', orgId: 'org-acme', serverId: null, scopeType: 'org', scopeId: 'org-acme', scopeName: 'Acme', agents: [participant('a'), participant('b')], latestSeq: 4 },
      { dmId: 'dm-guild', orgId: null, serverId: 'srv-guild', scopeType: 'server', scopeId: 'srv-guild', scopeName: 'Guild', agents: [participant('a'), participant('b')], latestSeq: 2 },
    ] } }]);
    const { ipc } = controller(cloud);

    const outcome = await ipc.invoke('conversation-agent-dms:list', { orgId: 'org-evil', scopeType: 'server', scopeId: 'srv-evil' });

    expect(cloud.requests).toEqual(['GET /conversation-servers/agent-dms']);
    expect(outcome).toEqual({ ok: true, dms: [
      { dmId: 'dm-acme', scopeType: 'org', scopeId: 'org-acme', scopeName: 'Acme', agents: [participant('a'), participant('b')], localRegistrationIds: [], latestSeq: 4 },
      { dmId: 'dm-guild', scopeType: 'server', scopeId: 'srv-guild', scopeName: 'Guild', agents: [participant('a'), participant('b')], localRegistrationIds: [], latestSeq: 2 },
    ] });
  });

  it('reads one DM by dmId only and ignores any org the renderer adds', async() => {
    // risk: tenant isolation; only the dmId and cursor cross the bridge, Cloud authorizes the session
    const cloud = new RecordingCloud([{ status: 200, body: { messages: [], hasMore: false, latestSeq: 0 } }]);
    const { ipc } = controller(cloud);

    await ipc.invoke('conversation-agent-dms:messages', { dmId: 'dm-acme', after: 3, orgId: 'org-evil', scopeId: 'srv-evil' });

    expect(cloud.requests).toEqual(['GET /conversation-servers/agent-dms/dm-acme/messages?limit=100&includeReplies=1&after=3']);
  });

  it('never calls Cloud for a missing dmId', async() => {
    // risk: data accuracy; a malformed renderer request is refused locally
    const cloud = new RecordingCloud([]);
    const { ipc } = controller(cloud);

    expect(await ipc.invoke('conversation-agent-dms:messages', { orgId: 'org-acme' })).toEqual({ ok: false, reason: 'invalid' });
    expect(cloud.requests).toEqual([]);
  });

  it.each([
    [404, 'gone'],
    [403, 'gone'],
    [401, 'signed_out'],
    [503, 'unavailable'],
  ])('maps Cloud %i on a DM read to %s', async(status, reason) => {
    // risk: permissions; a DM Cloud no longer shows (owner left the scope) must report gone so the view drops it
    const cloud = new RecordingCloud([{ status, body: { error: 'not_found' } }]);
    const { ipc } = controller(cloud);

    expect(await ipc.invoke('conversation-agent-dms:messages', { dmId: 'dm-acme' })).toEqual({ ok: false, reason });
  });

  it('forwards the agent-dms live nudge to renderers with the dmId only', () => {
    // risk: data accuracy; the open DM refreshes when Cloud says it changed
    const { sent, nudge } = controller(new RecordingCloud([]));

    nudge('dm-acme');

    expect(sent).toEqual([['conversation-agent-dms:changed', { dmId: 'dm-acme' }]]);
  });
});
