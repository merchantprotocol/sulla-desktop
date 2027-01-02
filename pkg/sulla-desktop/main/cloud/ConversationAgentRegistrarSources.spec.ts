// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2026 Praxeic Inc.
// SPDX-License-Identifier: GPL-2.0-or-later

import { describe, expect, it } from 'vitest';
import { CloudOrgMembershipSource } from '../../agent/services/OrgMembershipDirectory';
import { ConversationServersCloudClient } from '../ConversationServersCloudClient';
import { ConversationAgentRegistrar } from './ConversationAgentRegistrar';
import { AgentDefinitionRoutableAgentSource, BuiltInSullaRoutableAgentSource, CloudOrgMembershipOrgIdSource } from './ConversationAgentRegistrarSources';

const definitions = (list: Array<{ slug: string; name: string; enabled: boolean; status: string }>) =>
  new BuiltInSullaRoutableAgentSource(new AgentDefinitionRoutableAgentSource({ list: async() => list as any }));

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

describe('BuiltInSullaRoutableAgentSource', () => {
  it('adds the built-in Sulla when no sulla definition exists', async() => { // risk: availability; a Desktop without a sulla definition (the iMac) must still register its default chat
    await expect(definitions([{ slug: 'builder', name: 'Builder', enabled: true, status: 'production' }]).listEnabledRoutableAgents()).resolves.toEqual([
      { localAgentId: 'builder', displayName: 'Builder' },
      { localAgentId: 'sulla', displayName: 'Sulla' },
    ]);
  });

  it('keeps one Sulla when an enabled sulla or sulla-desktop definition exists, using the definition name', async() => { // risk: duplicate registrations; one Sulla per org
    await expect(definitions([
      { slug: 'sulla', name: 'Sulla Prime', enabled: true, status: 'production' },
      { slug: 'sulla-desktop', name: 'Shadow', enabled: true, status: 'production' },
    ]).listEnabledRoutableAgents()).resolves.toEqual([{ localAgentId: 'sulla', displayName: 'Sulla Prime' }]);
  });

  it('still adds the built-in Sulla when the sulla definition is disabled', async() => { // risk: availability; the built-in route is always on even if a same-named persona is off
    await expect(definitions([{ slug: 'sulla', name: 'Off Sulla', enabled: false, status: 'production' }]).listEnabledRoutableAgents()).resolves.toEqual([
      { localAgentId: 'sulla', displayName: 'Sulla' },
    ]);
  });

  it('makes the registrar register Sulla once per org, reuse it on resync, and resolve sulla-desktop to it', async() => {
    // risk: duplicate registrations and sender identity; one Cloud registration per org, found again from the default chat graph id
    const registered: Array<{ orgId: string; localAgentId: string; displayName: string }> = [];
    const registrar = new ConversationAgentRegistrar({
      registerAgent: async(orgId, localAgentId, displayName) => {
        registered.push({ orgId, localAgentId, displayName });
        return { registrationId: `${ orgId }::${ localAgentId }`, orgId, ownerUserId: 'user-1', deviceId: 'device-1', localAgentId, displayName, status: 'active' } as any;
      },
      archiveAgent: async() => { throw new Error('nothing should be archived') },
    }, definitions([{ slug: 'sulla', name: 'Sulla', enabled: true, status: 'production' }]), { listOrgIds: async() => ['org-1', 'org-2'] }, { warn: () => undefined });

    await registrar.syncAll();
    await registrar.syncAll();
    const fromDefaultChat = await registrar.ensureRegistration('org-1', 'sulla-desktop');

    expect(registered).toEqual([
      { orgId: 'org-1', localAgentId: 'sulla', displayName: 'Sulla' },
      { orgId: 'org-2', localAgentId: 'sulla', displayName: 'Sulla' },
    ]);
    expect(fromDefaultChat?.registrationId).toBe('org-1::sulla');
    await expect(registrar.lookup('org-2::sulla')).resolves.toEqual({ status: 'mine', localAgentId: 'sulla' });
  });
});

describe('CloudOrgMembershipOrgIdSource', () => {
  it('derives unique org ids from member organizations instead of public-only server inventory', async() => { // risk: tenant coverage; public server inventory must never cause member orgs to be skipped
    const publicServerInventory = new ConversationServersCloudClient(async(_method, path) => {
      expect(path).toBe('/conversation-servers');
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
    const source = new CloudOrgMembershipOrgIdSource(new CloudOrgMembershipSource(async() => new Response('{}', { status: 503 }), { sleep: async() => undefined }));

    await expect(source.listOrgIds()).rejects.toThrow('Could not list Sulla Cloud organizations (503)');
  });
});
