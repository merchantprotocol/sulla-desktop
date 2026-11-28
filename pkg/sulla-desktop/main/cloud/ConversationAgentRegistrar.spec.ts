// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import { describe, expect, it } from 'vitest';
import { ConversationServersCloudClient } from '../ConversationServersCloudClient';
import { ConversationAgentRegistrar } from './ConversationAgentRegistrar';

describe('ConversationAgentRegistrar', () => {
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
