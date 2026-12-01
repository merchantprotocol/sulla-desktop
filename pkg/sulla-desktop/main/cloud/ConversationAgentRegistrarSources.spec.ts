// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import { describe, expect, it } from 'vitest';
import { CloudOrgMembershipSource } from '../../agent/services/OrgMembershipDirectory';
import { ConversationServersCloudClient } from '../ConversationServersCloudClient';
import { AgentDefinitionRoutableAgentSource, CloudOrgMembershipOrgIdSource } from './ConversationAgentRegistrarSources';

describe('AgentDefinitionRoutableAgentSource', () => {
  it('registers enabled non-archived agents with a nonblank normalized slug only', async() => { // risk: permissions; disabled, archived or unaddressable local agents must never receive Cloud registrations
    const source = new AgentDefinitionRoutableAgentSource({
      list: async() => [
        { slug: ' enabled-agent ', name: '  Enabled Agent ', enabled: true, status: 'production' },
        { slug: 'disabled-agent', name: 'Disabled Agent', enabled: false, status: 'production' },
        { slug: 'archived-agent', name: 'Archived Agent', enabled: true, status: 'archive' },
        { slug: '  ', name: 'Blank Slug', enabled: true, status: 'production' },
      ] as any,
    });

    await expect(source.listEnabledRoutableAgents()).resolves.toEqual([
      { localAgentId: 'enabled-agent', displayName: 'Enabled Agent' },
    ]);
  });
});

describe('CloudOrgMembershipOrgIdSource', () => {
  it('derives unique org ids from member organizations instead of public-only server inventory', async() => { // risk: tenant coverage; public server inventory must never cause member orgs to be skipped
    const publicServerInventory = new ConversationServersCloudClient(async(_method, path) => {
      expect(path).toBe('/conversation-servers?scope=joined');
      return new Response(JSON.stringify({ servers: [{
        id: 'public-server', name: 'Public', visibility: 'public', ownerUserId: 'owner', notificationDefault: 'all',
      }] }), { status: 200 });
    });
    const legacyInventory = await publicServerInventory.list();
    expect(legacyInventory.map(server => server.orgId).filter(Boolean)).toEqual([]);

    const requests: Array<{ method: string; path: string }> = [];
    const memberships = new CloudOrgMembershipSource(async(method, path) => {
      requests.push({ method, path });
      return new Response(JSON.stringify({ data: { organizations: [
        { id: ' org-one ', name: 'One', memberCount: 1 },
        { id: 'org-one', name: 'One', memberCount: 1 },
        { id: 'org-two', name: 'Two', memberCount: 3 },
      ] } }), { status: 200 });
    });
    const source = new CloudOrgMembershipOrgIdSource(memberships);

    await expect(source.listOrgIds()).resolves.toEqual(['org-one', 'org-two']);
    expect(requests).toEqual([{ method: 'GET', path: '/cloud-dashboard/v1/organizations' }]);
  });

  it('propagates membership lookup errors instead of converting them into no orgs', async() => { // risk: availability; Cloud failures must trigger the registrar retry path rather than archive all registrations
    const source = new CloudOrgMembershipOrgIdSource(new CloudOrgMembershipSource(async() => new Response('{}', { status: 503 })));

    await expect(source.listOrgIds()).rejects.toThrow('Could not list Sulla Cloud organizations (503)');
  });
});
