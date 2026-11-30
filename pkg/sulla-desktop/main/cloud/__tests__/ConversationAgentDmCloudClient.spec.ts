// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import { describe, expect, it } from 'vitest';
import { ConversationAgentDmCloudClient } from '../ConversationAgentDmCloudClient';

type Call = { method: string; path: string; headers: Record<string, string> | undefined };

function client(respond: (path: string) => Response) {
  const calls: Call[] = [];
  const cloud = async(method: string, path: string, options: { headers?: Record<string, string> } = {}) => {
    calls.push({ method, path, headers: options.headers });
    return respond(path);
  };
  return { calls, client: new ConversationAgentDmCloudClient(cloud as any, async() => 'device-123') };
}

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

describe('ConversationAgentDmCloudClient', () => {
  it('lists DMs with the device header so Cloud scopes them to this device owner', async() => { // risk: privacy (D12); the device assertion must reach Cloud on every DM read
    const { calls, client: dmClient } = client(() => json({ dms: [{ dmId: 'dm-1', orgId: 'org-1', latestSeq: 4, agents: [{ registrationId: 'a' }, { registrationId: 'b' }] }] }));

    const dms = await dmClient.listDms();

    expect(dms).toEqual([{ dmId: 'dm-1', orgId: 'org-1', latestSeq: 4, agents: [{ registrationId: 'a' }, { registrationId: 'b' }] }]);
    expect(calls).toEqual([{ method: 'GET', path: '/conversation-servers/agent-dms', headers: { accept: 'application/json', 'X-Sulla-Device-Id': 'device-123' } }]);
  });

  it('pages one DM after the cursor with replies included, encoding the DM id', async() => { // risk: data accuracy; thread replies must be read or the recipient never sees them
    const { calls, client: dmClient } = client(() => json({ messages: [{ id: 'm1', seq: 5 }], hasMore: false, latestSeq: 5 }));

    const page = await dmClient.listMessagesAfter('dm/1', 4, 100);

    expect(page).toEqual({ messages: [{ id: 'm1', seq: 5 }], hasMore: false, latestSeq: 5 });
    expect(calls[0].path).toBe('/conversation-servers/agent-dms/dm%2F1/messages?after=4&limit=100&includeReplies=1');
  });

  it('fails instead of returning an empty result when Cloud refuses or returns a malformed body', async() => { // risk: silent message loss; a 404/503 or bad page must be retried, never read as "no messages"
    await expect(client(() => json({ error: 'not_found' }, 404)).client.listMessagesAfter('dm-1', 0, 100)).rejects.toThrow('Agent DMs unavailable (404)');
    await expect(client(() => json({ error: 'unavailable' }, 503)).client.listDms()).rejects.toThrow('Agent DMs unavailable (503)');
    await expect(client(() => json({ messages: [], latestSeq: 1 })).client.listMessagesAfter('dm-1', 0, 100)).rejects.toThrow('invalid agent DM message page');
    await expect(client(() => json({ dms: [{ dmId: 'dm-1', orgId: 'org-1', latestSeq: -1, agents: [] }] })).client.listDms()).rejects.toThrow('invalid agent DM');
    await expect(client(() => json({ dms: 'nope' })).client.listDms()).rejects.toThrow('invalid agent DM list');
  });

  it('refuses out-of-range cursors and page sizes before calling Cloud', async() => { // risk: data accuracy; a corrupt cursor must not page from an arbitrary point
    const { calls, client: dmClient } = client(() => json({ messages: [], hasMore: false, latestSeq: 0 }));

    await expect(dmClient.listMessagesAfter('dm-1', -1, 100)).rejects.toThrow('non-negative');
    await expect(dmClient.listMessagesAfter('dm-1', 0, 101)).rejects.toThrow('between 1 and 100');
    await expect(dmClient.listMessagesAfter('', 0, 100)).rejects.toThrow('required');
    expect(calls).toHaveLength(0);
  });
});
