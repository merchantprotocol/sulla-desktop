// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import { describe, expect, it } from 'vitest';
import { ConversationServerProfileCloudClient } from './ConversationServerProfileCloudClient';
import type { CreatePublicConversationServerInput } from '../shared/conversationServerProfileContract';

type Call = { method: string; path: string; body: unknown };
type Route = (call: Call) => Response;

/** A fake Cloud at the transport boundary: records every request and answers per route. */
class FakeCloud {
  readonly calls: Call[] = [];
  constructor(private readonly routes: Record<string, Route>) {}
  readonly request = async(method: string, path: string, init?: { body?: unknown }): Promise<Response> => {
    const call = { method, path, body: typeof init?.body === 'string' ? JSON.parse(init.body) : undefined };
    this.calls.push(call);
    const route = this.routes[`${ method } ${ path.split('?')[0] }`];
    if (!route) throw new Error(`unexpected ${ method } ${ path }`);
    return route(call);
  };
  writes(): Call[] { return this.calls.filter(call => call.method !== 'GET'); }
}

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });
const listing = (profiles: boolean) => () => json({ servers: [], ...(profiles ? { conversationServerProfiles: true } : {}) });
const echo = (call: Call) => json({ id: 'srv-new', visibility: 'public', ...(call.body as object) }, 201);
const client = (cloud: FakeCloud) => new ConversationServerProfileCloudClient(cloud.request as never, async() => 'device-1');
const publicInput: CreatePublicConversationServerInput = {
  name: 'Recipes', visibility: 'public', description: 'Swap recipes', category: 'small_business', discovery: 'listed', agentPolicy: 'mention', a2aEnabled: true,
};

describe('ConversationServerProfileCloudClient.create', () => {
  it('sends every profile field and reports saved when Cloud advertises profiles and echoes them', async() => {
    // risk: data accuracy; the owner's choices must reach Cloud verbatim and be confirmed from Cloud's response
    const cloud = new FakeCloud({ 'GET /conversation-servers': listing(true), 'POST /conversation-servers': echo });
    const result = await client(cloud).create(publicInput);
    expect(cloud.writes().map(call => call.body)).toEqual([publicInput]);
    expect(result.profile).toBe('saved');
  });

  it('falls back to name and visibility only, and reports not_supported, on a Cloud without the profile capability', async() => {
    // risk: honest degradation; an older Cloud must not get unknown fields, and the UI must not claim they were saved
    const cloud = new FakeCloud({
      'GET /conversation-servers':  listing(false),
      'POST /conversation-servers': () => json({ id: 'srv-old', name: 'Recipes', visibility: 'public', ownerUserId: 'u', notificationDefault: 'all' }, 201),
    });
    const result = await client(cloud).create(publicInput);
    expect(cloud.writes().map(call => call.body)).toEqual([{ name: 'Recipes', visibility: 'public' }]);
    expect(result).toEqual({ server: expect.objectContaining({ id: 'srv-old' }), profile: 'not_supported' });
  });

  it('aborts the create and POSTs nothing when the capability probe answers 503 or 401', async() => {
    // risk: data accuracy; a failed probe is not "Cloud has no profiles", so no server may be made with dropped settings
    for (const status of [503, 401, 500]) {
      const cloud = new FakeCloud({ 'GET /conversation-servers': () => json({ error: 'x' }, status), 'POST /conversation-servers': echo });
      await expect(client(cloud).create(publicInput)).rejects.toThrow('Sulla Cloud is unreachable. Nothing was created.');
      expect(cloud.writes()).toEqual([]);
    }
  });

  it('aborts the create and POSTs nothing when the capability probe hits a network error or timeout', async() => {
    // risk: irreversible side effect; an offline probe must not fall through to a stripped-down create
    const cloud = new FakeCloud({
      'GET /conversation-servers':  () => { throw new Error('The operation was aborted due to timeout'); },
      'POST /conversation-servers': echo,
    });
    await expect(client(cloud).create(publicInput)).rejects.toThrow('Nothing was created');
    expect(cloud.writes()).toEqual([]);
  });

  it('shows an honest owner-only message when Cloud refuses an organization create with organization_owner_required', async() => {
    // risk: permissions; a non-owner must learn why, not see a generic outage
    const cloud = new FakeCloud({ 'POST /conversation-servers': () => json({ error: 'organization_owner_required' }, 409) });
    await expect(client(cloud).create({ name: 'Ops', visibility: 'organization', orgId: 'org-1' })).rejects.toThrow('only an organization owner can create it');
  });

  it('reports unconfirmed when Cloud accepts the create but does not echo a requested value', async() => {
    // risk: data accuracy; a silently dropped field must never be shown as saved
    const cloud = new FakeCloud({
      'GET /conversation-servers':  listing(true),
      'POST /conversation-servers': call => json({ ...(call.body as object), id: 'srv', discovery: 'unlisted', agentPolicy: 'off' }, 201),
    });
    expect((await client(cloud).create(publicInput)).profile).toBe('unconfirmed');
  });

  it('never sends profile fields for an organization create and refuses an invalid payload before any request', async() => {
    // risk: tenant isolation; Create must not write a profile onto the org singleton, and bad input never reaches Cloud
    const cloud = new FakeCloud({ 'GET /conversation-servers': listing(true), 'POST /conversation-servers': () => json({ id: 'org-srv', visibility: 'organization' }) });
    const org = await client(cloud).create({ name: 'Ops', visibility: 'organization', orgId: 'org-1' });
    expect(org.profile).toBe('not_applicable');
    expect(cloud.writes().map(call => call.body)).toEqual([{ name: 'Ops', visibility: 'organization', orgId: 'org-1' }]);
    await expect(client(cloud).create({ ...publicInput, category: null })).rejects.toThrow('Check the server details');
    expect(cloud.writes()).toHaveLength(1);
  });

  it('surfaces a Cloud 400 as an error instead of creating a server with fewer settings', async() => {
    // risk: data accuracy; a refused profile must not silently become a server with defaults
    const cloud = new FakeCloud({ 'GET /conversation-servers': listing(true), 'POST /conversation-servers': () => json({ error: 'invalid_server_profile' }, 400) });
    await expect(client(cloud).create(publicInput)).rejects.toThrow('rejected these server details');
    expect(cloud.writes()).toHaveLength(1);
  });
});

describe('ConversationServerProfileCloudClient.update', () => {
  const patchEcho = (call: Call) => json({ id: 'srv-1', name: 'Recipes', visibility: 'public', description: 'Old', category: 'creators', discovery: 'invite_only', agentPolicy: 'off', a2aEnabled: true, ...(call.body as object) });

  it('PATCHes only the changed fields to the server path and returns Cloud\'s confirmed profile', async() => {
    // risk: data accuracy; only what the owner changed is written, to exactly the open server
    const cloud = new FakeCloud({ 'GET /conversation-servers': listing(true), 'PATCH /conversation-servers/srv-1': patchEcho });
    const result = await client(cloud).update({ serverId: 'srv-1', changes: { agentPolicy: 'free', description: ' New ' } });
    expect(cloud.writes()).toEqual([{ method: 'PATCH', path: '/conversation-servers/srv-1', body: { agentPolicy: 'free', description: 'New' } }]);
    expect(result).toEqual({ ok: true, profile: expect.objectContaining({ agentPolicy: 'free', description: 'New' }) });
  });

  it('maps Cloud\'s refusals: 403 for a member who is not owner/admin, 404 for a hidden server, 401 for an expired session', async() => {
    // risk: permissions; Cloud is the authority, and its refusal must reach the UI as a refusal, never as success
    for (const [status, code] of [[403, 'forbidden'], [404, 'not_found'], [401, 'session_expired'], [400, 'invalid'], [500, 'unavailable']] as const) {
      const cloud = new FakeCloud({ 'GET /conversation-servers': listing(true), 'PATCH /conversation-servers/srv-1': () => json({ error: 'x' }, status) });
      expect(await client(cloud).update({ serverId: 'srv-1', changes: { agentPolicy: 'free' } })).toEqual({ ok: false, code });
    }
  });

  it('maps Cloud\'s profile error codes: conflict, listing rule, invite-only transition and owner-only discovery', async() => {
    // risk: permissions/data accuracy; each refusal must reach the UI as the specific reason, never as success
    const cases = [
      [409, 'server_profile_conflict', { name: 'X' }, 'conflict'],
      [400, 'listing_profile_required', { description: '' }, 'listing_required'],
      [400, 'invalid_discovery_transition', { discovery: 'listed' }, 'invalid_transition'],
      [403, 'forbidden', { discovery: 'listed' }, 'discovery_owner_only'],
      [403, 'forbidden', { agentPolicy: 'free' }, 'forbidden'],
    ] as const;
    for (const [status, error, changes, code] of cases) {
      const cloud = new FakeCloud({ 'GET /conversation-servers': listing(true), 'PATCH /conversation-servers/srv-1': () => json({ error }, status) });
      expect(await client(cloud).update({ serverId: 'srv-1', changes })).toEqual({ ok: false, code });
    }
  });

  it('does not PATCH, and reports unavailable rather than unsupported, when the capability probe fails', async() => {
    // risk: honest degradation; an outage must not be described as "this Cloud does not store profiles"
    const cloud = new FakeCloud({ 'GET /conversation-servers': () => json({}, 503) });
    expect(await client(cloud).update({ serverId: 'srv-1', changes: { agentPolicy: 'free' } })).toEqual({ ok: false, code: 'unavailable' });
    expect(cloud.writes()).toEqual([]);
  });

  it('does not PATCH a Cloud without profiles, and refuses an unconfirmed or malformed update', async() => {
    // risk: honest degradation; no write on an old Cloud, and no "saved" without Cloud echoing the value
    const old = new FakeCloud({ 'GET /conversation-servers': listing(false) });
    expect(await client(old).update({ serverId: 'srv-1', changes: { agentPolicy: 'free' } })).toEqual({ ok: false, code: 'unsupported' });
    expect(old.writes()).toEqual([]);

    const dropping = new FakeCloud({ 'GET /conversation-servers': listing(true), 'PATCH /conversation-servers/srv-1': () => patchEcho({ method: 'PATCH', path: '', body: {} }) });
    expect(await client(dropping).update({ serverId: 'srv-1', changes: { agentPolicy: 'free' } })).toEqual({ ok: false, code: 'unconfirmed' });

    const strict = new FakeCloud({});
    expect(await client(strict).update({ serverId: 'srv-1', changes: { role: 'owner' } } as never)).toEqual({ ok: false, code: 'invalid' });
    expect(strict.calls).toEqual([]);
  });
});
