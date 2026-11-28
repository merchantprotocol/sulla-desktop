// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import { describe, expect, it } from 'vitest';
import { ConversationServersCloudClient } from '../ConversationServersCloudClient';
import { ConversationAgentRegistrar } from './ConversationAgentRegistrar';

describe('ConversationAgentRegistrar', () => {
  it('isolates refused org registrations, logs the failed pair, and summarizes later successful pairs', async() => {
    // risk: org separation; a disabled org flag must not prevent other organization registrations from completing
    const calls: Array<{ method: string; path: string }> = [];
    const warnings: string[] = [];
    const client = new ConversationServersCloudClient(async(method, path, init) => {
      calls.push({ method, path });
      const body = JSON.parse(String(init?.body)) as Record<string, string>;
      if (body.orgId === 'org-disabled') return new Response('{"error":"not_found"}', { status: 404 });
      return new Response(JSON.stringify({ registration: {
        registrationId: `${ body.orgId }::${ body.localAgentId }`, orgId: body.orgId, ownerUserId: 'user-1', deviceId: 'device-1',
        localAgentId: body.localAgentId, displayName: body.displayName, status: 'active',
      } }), { status: 200 });
    }, async() => 'device-1', async() => undefined);
    const registrar = new ConversationAgentRegistrar(client, {
      listEnabledRoutableAgents: async() => [{ localAgentId: 'agent-1', displayName: 'Agent One' }],
    }, { listOrgIds: async() => ['org-disabled', 'org-enabled'] }, { warn: message => warnings.push(message) });

    const results = await registrar.syncAll();
    expect(results).toEqual([
      { orgId: 'org-disabled', localAgentId: 'agent-1', status: 'failed', error: 'not_found' },
      { orgId: 'org-enabled', localAgentId: 'agent-1', status: 'registered' },
    ]);
    expect(warnings).toHaveLength(1);
    expect(registrar.registrationFor('org-disabled', 'agent-1')).toBeNull();
    expect(registrar.registrationFor('org-enabled', 'agent-1')?.registrationId).toBe('org-enabled::agent-1');
    expect(calls).toEqual([
      { method: 'PUT', path: '/conversation-servers/agent-registrations' },
      { method: 'PUT', path: '/conversation-servers/agent-registrations' },
    ]);
  });

  it('caches registrations per organization and local agent, reuses them on sync, and removes stale lookup entries', async() => {
    // risk: authorization/identity isolation; only current local agents in current orgs may be addressed as local recipients
    const calls: Array<{ method: string; path: string; body?: Record<string, unknown> }> = [];
    const client = new ConversationServersCloudClient(async(method, path, init) => {
      const body = typeof init?.body === 'string' ? JSON.parse(init.body) as Record<string, unknown> : undefined;
      calls.push({ method, path, body });
      if (method === 'PUT') {
        const orgId = String(body?.orgId);
        const localAgentId = String(body?.localAgentId);
        return new Response(JSON.stringify({ registration: {
          registrationId: `${ orgId }::${ localAgentId }`, orgId, ownerUserId: 'user-1', deviceId: 'device-1', localAgentId,
          displayName: String(body?.displayName), status: 'active',
        } }), { status: 200 });
      }
      return new Response(null, { status: 204 });
    }, async() => 'device-1', async() => undefined);

    let agents = [
      { localAgentId: 'agent-1', displayName: 'Agent One' },
      { localAgentId: 'agent-2', displayName: 'Agent Two' },
    ];
    let orgIds = ['org-1', 'org-2'];
    const registrar = new ConversationAgentRegistrar(client, {
      listEnabledRoutableAgents: async() => agents,
    }, {
      listOrgIds: async() => orgIds,
    });

    await registrar.syncAll();
    await registrar.syncAll();
    expect(calls.filter(call => call.method === 'PUT')).toHaveLength(4);
    expect(registrar.registrationFor('org-1', 'agent-1')).toMatchObject({ registrationId: 'org-1::agent-1' });
    expect(registrar.registrationFor('org-2', 'agent-1')).toMatchObject({ registrationId: 'org-2::agent-1' });
    expect(registrar.localAgentForRegistration('org-1::agent-2')).toEqual({ orgId: 'org-1', localAgentId: 'agent-2' });
    expect(registrar.isLocalRegistration('org-2::agent-2')).toBe(true);

    agents = [{ localAgentId: 'agent-1', displayName: 'Agent One' }];
    orgIds = ['org-2'];
    await registrar.syncAll();
    expect(registrar.registrationFor('org-1', 'agent-1')).toBeNull();
    expect(registrar.localAgentForRegistration('org-1::agent-2')).toBeNull();
    expect(registrar.isLocalRegistration('org-2::agent-1')).toBe(true);
    expect(calls.filter(call => call.method === 'DELETE').map(call => call.path)).toEqual([
      '/conversation-servers/agent-registrations/org-1%3A%3Aagent-1',
      '/conversation-servers/agent-registrations/org-1%3A%3Aagent-2',
      '/conversation-servers/agent-registrations/org-2%3A%3Aagent-2',
    ]);
  });

  it('updates a Cloud label when an enabled local agent is renamed without changing its pair identity', async() => {
    // risk: data accuracy; names shown to remote senders must match the current enabled local agent label
    const labels: string[] = [];
    const client = new ConversationServersCloudClient(async(_method, _path, init) => {
      const body = JSON.parse(String(init?.body)) as Record<string, string>;
      labels.push(body.displayName);
      return new Response(JSON.stringify({ registration: {
        registrationId: 'stable-registration', orgId: body.orgId, ownerUserId: 'user-1', deviceId: 'device-1',
        localAgentId: body.localAgentId, displayName: body.displayName, status: 'active',
      } }), { status: 200 });
    }, async() => 'device-1', async() => undefined);
    let displayName = 'Before';
    const registrar = new ConversationAgentRegistrar(client, {
      listEnabledRoutableAgents: async() => [{ localAgentId: 'agent', displayName }],
    }, { listOrgIds: async() => ['org'] });

    await registrar.syncAll();
    displayName = 'After';
    await registrar.syncAll();
    expect(labels).toEqual(['Before', 'After']);
    expect(registrar.registrationFor('org', 'agent')).toMatchObject({ registrationId: 'stable-registration', displayName: 'After' });
  });
});
