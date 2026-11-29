// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import { describe, expect, it } from 'vitest';
import { ConversationChannelAdminCloudClient } from './ConversationChannelAdminCloudClient';
import type { ConversationChannelCreateInput } from '../shared/conversationChannelAdminContract';

const input: ConversationChannelCreateInput = {
  serverId: 'server/1',
  name: '  #help  ',
  kind: 'support',
  private: true,
  memberUserIds: ['member-1', 'member-2'],
};

describe('ConversationChannelAdminCloudClient', () => {
  it('posts the Cloud create-channel body and returns the channel created by the selected server', async () => {
    // risk: tenant isolation and channel access; only the selected server path and explicit private audience may be sent
    const calls: { method: string; path: string; body?: string }[] = [];
    const client = new ConversationChannelAdminCloudClient(async (method, path, init) => {
      calls.push({ method, path, body: init?.body as string | undefined });
      return new Response(JSON.stringify({
        id: 'channel-1', serverId: 'server/1', name: '#help', kind: 'support', private: true,
        memberUserIds: ['member-1', 'member-2', 'signed-in-user'],
      }), { status: 201 });
    });

    await expect(client.createChannel(input)).resolves.toEqual({
      id: 'channel-1', serverId: 'server/1', name: '#help', kind: 'support', private: true,
      memberUserIds: ['member-1', 'member-2', 'signed-in-user'],
    });
    expect(calls).toEqual([{
      method: 'POST',
      path: '/conversation-servers/server%2F1/channels',
      body: JSON.stringify({ name: '#help', kind: 'support', private: true, memberUserIds: ['member-1', 'member-2'] }),
    }]);
  });

  it('accepts every Cloud-supported kind and trims channel names to the API 64-character limit', async () => {
    // risk: data accuracy; locally accepted kinds and normalized names must match Workers validation
    const bodies: Record<string, unknown>[] = [];
    const client = new ConversationChannelAdminCloudClient(async (_method, _path, init) => {
      const body = JSON.parse(init?.body as string) as Record<string, unknown>;
      bodies.push(body);
      return new Response(JSON.stringify({ id: `id-${body.kind}`, serverId: 'server-1', name: body.name, kind: body.kind, private: false, memberUserIds: [] }), { status: 201 });
    });

    for (const kind of ['text', 'a2a', 'announcement', 'support'] as const) {
      await client.createChannel({ serverId: 'server-1', name: ` ${'x'.repeat(64)} `, kind, private: false });
    }

    expect(bodies).toEqual(['text', 'a2a', 'announcement', 'support'].map((kind) => ({ name: 'x'.repeat(64), kind, private: false, memberUserIds: [] })));
  });

  it('rejects malformed names, kinds, private flags and member lists before making a Cloud request', async () => {
    // risk: authorization and tenant isolation; malformed private audiences must never reach the Cloud API
    let requestCount = 0;
    const client = new ConversationChannelAdminCloudClient(async () => {
      requestCount += 1;
      return new Response('{}', { status: 201 });
    });
    const invalidInputs = [
      { ...input, serverId: '  ' },
      { ...input, name: ' \n ' },
      { ...input, name: 'x'.repeat(65) },
      { ...input, kind: 'unknown' as never },
      { ...input, private: 'yes' as never },
      { ...input, memberUserIds: 'member-1' as never },
      { ...input, memberUserIds: ['member-1', 'member-1'] },
      { ...input, memberUserIds: ['  '] },
      { ...input, private: false, memberUserIds: ['member-1'] },
      { ...input, memberUserIds: Array.from({ length: 100 }, (_, index) => `member-${index}`) },
    ];

    for (const invalid of invalidInputs) await expect(client.createChannel(invalid)).rejects.toThrow();
    expect(requestCount).toBe(0);
  });

  it('maps forbidden, duplicate, invalid-member and unavailable-server API errors without exposing response details', async () => {
    // risk: permissions and privacy; known API errors must be actionable without leaking server response bodies
    const cases = [
      { status: 403, error: 'forbidden', message: 'do not have permission' },
      { status: 409, error: 'duplicate_channel', message: 'already exists' },
      { status: 400, error: 'invalid_channel_members', message: 'members are no longer available' },
      { status: 404, error: 'not_found', message: 'unavailable in the selected organization' },
    ];

    for (const item of cases) {
      const client = new ConversationChannelAdminCloudClient(async () => new Response(JSON.stringify({ error: item.error, secret: 'internal detail' }), { status: item.status }));
      const error = await client.createChannel(input).then(() => undefined, (reason: unknown) => reason);
      expect(error).toBeInstanceOf(Error);
      if (!(error instanceof Error)) throw new Error('createChannel should reject for a cloud error');
      expect(error.message).toContain(item.message);
      expect(error.message).not.toContain('internal detail');
    }
  });

  it('preserves transport failures and includes an unclassified Cloud HTTP error', async () => {
    // risk: availability diagnosis; transport failures and Cloud refusals must not be collapsed into a misleading generic error
    const transportCause = Object.assign(new TypeError('fetch failed'), {
      cause: Object.assign(new Error('getaddrinfo EAI_AGAIN cloud.example; Authorization: Bearer do-not-log-this'), { code: 'EAI_AGAIN' }),
    });
    const warnings: unknown[][] = [];
    const networkFailure = new ConversationChannelAdminCloudClient(async () => { throw transportCause; }, {
      warn: (...details: unknown[]) => warnings.push(details),
    });
    await expect(networkFailure.createChannel(input)).rejects.toBe(transportCause);
    expect(warnings).toHaveLength(1);
    expect(warnings[0][1]).toMatchObject({
      name: 'TypeError',
      message: 'fetch failed',
      cause: { name: 'Error', message: expect.stringContaining('EAI_AGAIN'), code: 'EAI_AGAIN' },
    });
    expect(JSON.stringify(warnings[0])).not.toContain('do-not-log-this');

    const cloudRefusal = new ConversationChannelAdminCloudClient(async () => new Response(
      JSON.stringify({ error: 'cross_desktop_a2a_org_disabled' }), { status: 403 },
    ));
    await expect(cloudRefusal.createChannel(input)).rejects.toThrow('cross_desktop_a2a_org_disabled');

    const invalidResponse = new ConversationChannelAdminCloudClient(async () => new Response('not-json', { status: 201 }));
    await expect(invalidResponse.createChannel(input)).rejects.toThrow('invalid channel response');
  });

  it('rejects a success DTO that does not match the requested private scope and audience', async () => {
    // risk: private-channel access; a server response must not silently broaden or redirect a requested channel
    const client = new ConversationChannelAdminCloudClient(async () => new Response(JSON.stringify({
      id: 'channel-1', serverId: 'server/1', name: '#help', kind: 'support', private: false, memberUserIds: [],
    }), { status: 201 }));
    await expect(client.createChannel(input)).rejects.toThrow('invalid channel response');
  });
});
