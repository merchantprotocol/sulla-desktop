// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// Retargets the deleted ConversationServersPanel.events.spec.ts to the class that now owns its data flow.

import { describe, expect, it, vi } from 'vitest';
import { ConversationServersController } from './ConversationServersController';
import type { ConversationChannel, ConversationServer } from './ConversationServersData';
import type { ConversationServersIpc } from './ConversationServersIpc';

const publicServer: ConversationServer = { id: 'public', name: 'Public', visibility: 'public', ownerUserId: 'owner', notificationDefault: 'all' };
const orgServer: ConversationServer = { id: 'org', name: 'Organization', visibility: 'organization', orgId: 'org-id', ownerUserId: 'owner', notificationDefault: 'all' };
const secondOrgServer: ConversationServer = { id: 'second-org', name: 'Second', visibility: 'organization', orgId: 'second-org-id', ownerUserId: 'owner', notificationDefault: 'all' };
const channel = (id: string, serverId: string, extra: Partial<ConversationChannel> = {}): ConversationChannel => ({ id, serverId, name: id, kind: 'text', private: false, notificationLevel: 'all', ...extra });

class Deferred<T> {
  promise: Promise<T>;
  resolve!: (value: T) => void;
  constructor() { this.promise = new Promise<T>((resolve) => { this.resolve = resolve; }); }
}

class FakeServersIpc implements ConversationServersIpc {
  organizations = vi.fn(async () => [{ orgId: 'org-id', name: 'Organization' }, { orgId: 'second-org-id', name: 'Second' }]);
  servers = vi.fn(async (orgId?: string) => (orgId === 'org-id' ? [orgServer] : orgId === 'second-org-id' ? [secondOrgServer] : [publicServer]));
  channels = vi.fn(async (serverId: string) => [channel(`${ serverId }-general`, serverId), channel(`${ serverId }-other`, serverId)]);
  members = vi.fn(async (_serverId: string) => [{ userId: 'owner', role: 'owner' }]);
  channelAgents = vi.fn(async () => []);
  channelPreference = vi.fn(async () => ({ level: 'all' as const, preference: null, channelOverride: null }));
  unread = vi.fn(async () => ({ channels: [] }));
  directory = vi.fn(async (_orgId: string) => ({ directory: { people: [] as unknown[] } }));
  memberships = vi.fn(async (_orgId: string) => ({ memberships: [] as { userId: string; role: string; name?: string }[] }));
  createServer = vi.fn(async () => ({ id: 'created', name: 'Created', visibility: 'public' as const, ownerUserId: 'owner', notificationDefault: 'all' as const }));
  setServerDefault = vi.fn(async () => undefined);
  setChannelNotification = vi.fn(async () => undefined);
  setChannelOverride = vi.fn(async () => undefined);
}

const creator = () => ({ createChannel: vi.fn(async (input: { serverId: string; name: string; kind: string }) => ({ id: 'new-channel', serverId: input.serverId, name: input.name, kind: 'text' as const, private: false, memberUserIds: [] })) });
const settle = () => new Promise(resolve => setTimeout(resolve, 0));
const publicCreateInput = (name: string) => ({
  name,
  visibility: 'public' as const,
  description: '',
  category: null,
  discovery: 'listed' as const,
  agentPolicy: 'off' as const,
  a2aEnabled: false,
});

describe('ConversationServersController', () => {
  it('fills the rail with public and organization servers, once each, without opening any server', async () => {
    // risk: navigation; an organization server must not appear as public, and entry stays on the DM home
    const ipc = new FakeServersIpc();
    ipc.servers.mockImplementation(async (orgId?: string) => (orgId === 'org-id' ? [orgServer, publicServer] : orgId ? [] : [publicServer]));
    const controller = new ConversationServersController(ipc, creator());
    controller.setInboxContext('org-id', []);
    await settle();
    expect(controller.state.servers.map(server => server.id)).toEqual(['public', 'org']);
    expect(controller.state.selectedServerId).toBe('');
    expect(ipc.channels).not.toHaveBeenCalled();
  });

  it('still publishes the rail when DMs is chosen while the first load is in flight', async () => {
    // risk: navigation; returning to DMs mid-load must not discard the only response that fills the rail
    const ipc = new FakeServersIpc();
    const organizations = new Deferred<{ orgId: string; name: string }[]>();
    ipc.organizations.mockReturnValue(organizations.promise);
    const controller = new ConversationServersController(ipc, creator());
    controller.setInboxContext('org-id', []);
    controller.showHome();
    organizations.resolve([{ orgId: 'org-id', name: 'Organization' }]);
    await settle();
    expect(controller.state.servers.map(server => server.id)).toEqual(['public', 'org']);
  });

  it('never keeps members or names from the previous organization after switching servers mid-request', async () => {
    // risk: tenant isolation; a late org A response must not render once org B is open
    const ipc = new FakeServersIpc();
    const oldMembers = new Deferred<{ userId: string; role: string }[]>();
    const oldDirectory = new Deferred<{ directory: { people: unknown[] } }>();
    ipc.members.mockImplementation(async (serverId: string) => (serverId === 'org' ? oldMembers.promise : [{ userId: 'second-owner', role: 'owner' }]));
    ipc.directory.mockImplementation(async (orgId: string) => (orgId === 'org-id'
      ? oldDirectory.promise
      : { directory: { people: [{ userId: 'second-owner', displayName: 'Second owner' }] } }));
    const controller = new ConversationServersController(ipc, creator());
    controller.setInboxContext('inbox-org', []);
    await settle();
    controller.selectServer('org');
    await settle();
    controller.selectServer('second-org');
    await vi.waitFor(() => expect(controller.state.channels.map(item => item.id)).toEqual(['second-org-general', 'second-org-other']));
    oldMembers.resolve([{ userId: 'old-member', role: 'member' }]);
    oldDirectory.resolve({ directory: { people: [{ userId: 'old-member', displayName: 'Old member' }] } });
    await settle();
    expect(controller.state.members).toEqual([{ userId: 'second-owner', role: 'owner' }]);
    expect(controller.state.people.map(person => person.displayName)).toEqual(['Second owner']);
  });

  it('uses org membership names for members the directory does not list', async () => {
    // risk: data accuracy; a member missing from the directory must still get their real name, not their id
    const ipc = new FakeServersIpc();
    ipc.directory.mockResolvedValue({ directory: { people: [{ userId: 'a', displayName: 'Ada Lovelace' }] } });
    ipc.memberships.mockResolvedValue({ memberships: [{ userId: 'a', role: 'owner' }, { userId: 'b', role: 'member', name: 'Grace Hopper' }] });
    const controller = new ConversationServersController(ipc, creator());
    controller.setInboxContext('inbox-org', []);
    await settle();
    controller.selectServer('org');
    await vi.waitFor(() => expect(controller.state.people).toHaveLength(2));
    expect(controller.state.people).toEqual([
      { userId: 'a', displayName: 'Ada Lovelace', role: 'owner' },
      { userId: 'b', displayName: 'Grace Hopper', role: 'member' },
    ]);
  });

  it('returns to the DM home with a notice when the open server disappears', async () => {
    // risk: navigation/access; a server you were removed from must close instead of showing stale channels
    const ipc = new FakeServersIpc();
    const controller = new ConversationServersController(ipc, creator());
    controller.setInboxContext('org-id', []);
    await settle();
    controller.selectServer('org');
    await vi.waitFor(() => expect(controller.state.channels).toHaveLength(2));
    ipc.servers.mockImplementation(async (orgId?: string) => (orgId ? [] : [publicServer]));
    await controller.load();
    expect(controller.state.selectedServerId).toBe('');
    expect(controller.state.channels).toEqual([]);
    expect(controller.state.notice).toBe('This server is no longer available to you.');
  });

  it('moves to the first channel with a notice when the open channel is deleted', async () => {
    // risk: navigation; a deleted channel must not stay selected with a dead composer
    const ipc = new FakeServersIpc();
    const controller = new ConversationServersController(ipc, creator());
    controller.setInboxContext('org-id', []);
    await settle();
    controller.selectServer('org');
    await vi.waitFor(() => expect(controller.state.channels).toHaveLength(2));
    controller.selectChannel('org-other');
    ipc.channels.mockResolvedValue([channel('org-general', 'org')]);
    await controller.load();
    expect(controller.state.selectedChannelId).toBe('org-general');
    expect(controller.state.notice).toBe('This channel was deleted or you no longer have access to it.');
  });

  it('explains that membership is required when a public server refuses its channel list', async () => {
    // risk: access control; a refused public server must not look like a broken one or imply access
    const ipc = new FakeServersIpc();
    ipc.channels.mockRejectedValue(new Error('Request failed (403)'));
    const controller = new ConversationServersController(ipc, creator());
    controller.setInboxContext('org-id', []);
    await settle();
    controller.selectServer('public');
    await vi.waitFor(() => expect(controller.state.error).toBe('Membership is required to open this public server.'));
  });

  it('creates a public server without an orgId and opens it', async () => {
    // risk: tenant isolation; public creation must not inherit or send an organization scope
    const ipc = new FakeServersIpc();
    const created: ConversationServer = { id: 'created', name: 'Created', visibility: 'public', ownerUserId: 'owner', notificationDefault: 'all' };
    ipc.servers.mockImplementation(async (orgId?: string) => (orgId ? [] : [publicServer, created]));
    const controller = new ConversationServersController(ipc, creator());
    const input = publicCreateInput('Open community');
    await expect(controller.createServer(input)).resolves.toBe(true);
    expect(ipc.createServer).toHaveBeenCalledWith(input);
    await vi.waitFor(() => expect(controller.state.channels).toHaveLength(2));
    expect(controller.state.selectedServerId).toBe('created');
  });

  it('keeps the create dialog open with the error when creation fails, and allows a retry', async () => {
    // risk: duplicate writes; a failed create must not close the dialog or leave the busy flag stuck
    const ipc = new FakeServersIpc();
    ipc.createServer.mockRejectedValueOnce(new Error('Server name taken'));
    const controller = new ConversationServersController(ipc, creator());
    await expect(controller.createServer(publicCreateInput('Taken'))).resolves.toBe(false);
    expect(controller.state.createServerError).toBe('Server name taken');
    expect(controller.state.creatingServer).toBe(false);
    await expect(controller.createServer(publicCreateInput('Free'))).resolves.toBe(true);
  });

  it('creates a channel only in the selected server and only for an owner or admin', async () => {
    // risk: permissions/tenant isolation; members may not create channels, and never in another server
    const ipc = new FakeServersIpc();
    const channels = creator();
    const controller = new ConversationServersController(ipc, channels);
    controller.setInboxContext('org-id', []);
    await settle();
    controller.selectServer('org');
    await vi.waitFor(() => expect(controller.state.channels).toHaveLength(2));
    await expect(controller.createChannel({ serverId: 'org', name: 'roadmap', kind: 'text' }, 'not-a-manager')).resolves.toBe(false);
    await expect(controller.createChannel({ serverId: 'public', name: 'roadmap', kind: 'text' }, 'owner')).resolves.toBe(false);
    expect(channels.createChannel).not.toHaveBeenCalled();
    ipc.channels.mockResolvedValue([channel('org-general', 'org'), channel('new-channel', 'org')]);
    await expect(controller.createChannel({ serverId: 'org', name: 'roadmap', kind: 'text' }, 'owner')).resolves.toBe(true);
    expect(channels.createChannel).toHaveBeenCalledWith({ serverId: 'org', name: 'roadmap', kind: 'text' });
    expect(controller.state.selectedChannelId).toBe('new-channel');
  });

  it('applies a notification preference to a non-selected channel without switching channels', async () => {
    // risk: navigation/data accuracy; a row's bell must not change the open channel
    const ipc = new FakeServersIpc();
    const controller = new ConversationServersController(ipc, creator());
    controller.setInboxContext('org-id', []);
    await settle();
    controller.selectServer('org');
    await vi.waitFor(() => expect(controller.state.selectedChannelId).toBe('org-general'));
    await controller.setChannelNotification('org-other', 'nothing');
    expect(ipc.setChannelNotification).toHaveBeenCalledWith('org', 'org-other', 'nothing');
    expect(controller.state.selectedChannelId).toBe('org-general');
  });

  it('lets only owners and admins change the server default or a channel default', async () => {
    // risk: permissions; Workers refuses these for members, so the page must not send them
    const ipc = new FakeServersIpc();
    const controller = new ConversationServersController(ipc, creator());
    controller.setInboxContext('org-id', []);
    await settle();
    controller.selectServer('org');
    await vi.waitFor(() => expect(controller.state.channels).toHaveLength(2));
    await controller.setServerDefault('mentions', 'member-user');
    await controller.setChannelOverride('org-general', 'nothing', 'member-user');
    expect(ipc.setServerDefault).not.toHaveBeenCalled();
    expect(ipc.setChannelOverride).not.toHaveBeenCalled();
    await controller.setServerDefault('mentions', 'owner');
    await controller.setChannelOverride('org-general', null, 'owner');
    expect(ipc.setServerDefault).toHaveBeenCalledWith('org', 'mentions');
    expect(ipc.setChannelOverride).toHaveBeenCalledWith('org', 'org-general', null);
  });

  it('keeps a public channel visible with notifications unavailable when its preference read is 404', async () => {
    // risk: data integrity; a missing preference must not hide the channel or offer a bell that fails
    const ipc = new FakeServersIpc();
    ipc.channelPreference.mockRejectedValue(new Error('Request failed (404)'));
    const controller = new ConversationServersController(ipc, creator());
    controller.setInboxContext('org-id', []);
    await settle();
    controller.selectServer('public');
    await vi.waitFor(() => expect(controller.state.channels).toHaveLength(2));
    expect(controller.state.channels.every(item => item.notificationAvailable === false)).toBe(true);
    await controller.setChannelNotification('public-general', 'all');
    expect(ipc.setChannelNotification).not.toHaveBeenCalled();
  });

  it('drops a late agent roster from the previous channel', async () => {
    // risk: data accuracy; agents from one channel must not be listed in another
    const ipc = new FakeServersIpc();
    const late = new Deferred<never[]>();
    const agent = { registrationId: 'r', localAgentId: 'l', displayName: 'Helper', ownerUserId: 'owner', ownerDisplayName: 'Owner', deviceId: 'd', deviceLabel: null, isSelfDevice: false };
    ipc.channelAgents.mockImplementationOnce(() => late.promise).mockResolvedValueOnce([agent] as never);
    const controller = new ConversationServersController(ipc, creator());
    controller.setInboxContext('org-id', []);
    await settle();
    controller.selectServer('org');
    await vi.waitFor(() => expect(controller.state.channels).toHaveLength(2));
    const first = controller.loadChannelAgents();
    controller.selectChannel('org-other');
    await controller.loadChannelAgents();
    late.resolve([]);
    await first;
    expect(controller.state.agents.map(item => item.displayName)).toEqual(['Helper']);
  });

  it('lets an owner or admin manage the server even when Cloud sends the role in upper case', async () => {
    // risk: permissions; an 'OWNER'/'ADMIN' role from Cloud hid the cog, bells and Create channel
    for (const role of ['OWNER', 'ADMIN']) {
      const ipc = new FakeServersIpc();
      ipc.members.mockResolvedValue([{ userId: 'viewer', role }, { userId: 'other', role: 'MEMBER' }]);
      const controller = new ConversationServersController(ipc, creator());
      controller.setInboxContext('org-id', []);
      await settle();
      controller.selectServer('public');
      await settle();
      expect(controller.canManage('viewer')).toBe(true);
      expect(controller.canManage('other')).toBe(false);
    }
  });
});

