// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import { describe, expect, it, vi } from 'vitest';
import type { ConversationServerProfileUpdateResult } from '../../shared/conversationServerProfileContract';
import { ConversationServerProfileController } from './ConversationServerProfileController';
import type { ConversationServerProfileIpc } from './ConversationServerProfileGateway';
import type { ConversationServer } from './ConversationServersData';

const server: ConversationServer = { id: 'srv-1', name: 'Recipes', visibility: 'public', ownerUserId: 'owner', notificationDefault: 'all' };

/** Fakes the IPC port and the servers controller; owner/admin is decided by the supplied manager ids. */
const setup = (result: ConversationServerProfileUpdateResult = { ok: true, profile: { name: 'Recipes', description: '', agentPolicy: 'free', a2aEnabled: true } }, managers = ['owner']) => {
  const ipc: ConversationServerProfileIpc = { support: vi.fn(async() => true), update: vi.fn(async() => result) };
  const servers = { server, canManage: (userId: string) => managers.includes(userId), load: vi.fn(async() => undefined) };
  return { ipc, servers, controller: new ConversationServerProfileController(ipc, servers) };
};

describe('ConversationServerProfileController', () => {
  it('lets only owners and admins edit, and never calls Cloud for a member', async() => {
    // risk: permissions; a non-owner must not see the editor nor be able to send a profile write
    const { ipc, controller } = setup(undefined, ['owner', 'admin-1']);
    expect([controller.canEdit('owner'), controller.canEdit('admin-1'), controller.canEdit('member-1'), controller.canEdit('')]).toEqual([true, true, false, false]);
    expect(await controller.save({ agentPolicy: 'free' }, 'member-1')).toBe(false);
    expect(ipc.update).not.toHaveBeenCalled();
    expect(controller.state.error).toContain('owner or an admin');
  });

  it('saves for the open server, reloads it, and reports success only when Cloud confirmed', async() => {
    // risk: data accuracy; the write targets exactly the open server and the rail shows Cloud's stored values
    const { ipc, servers, controller } = setup();
    expect(await controller.save({ agentPolicy: 'free' }, 'owner')).toBe(true);
    expect(ipc.update).toHaveBeenCalledWith({ serverId: 'srv-1', changes: { agentPolicy: 'free' } });
    expect(servers.load).toHaveBeenCalledTimes(1);
    expect(controller.state.error).toBe('');
  });

  it('turns Cloud refusals into honest errors and never reloads as if saved', async() => {
    // risk: permissions/data accuracy; a 403 or an unconfirmed write must read as not saved
    for (const [code, text] of [['forbidden', 'owner or an admin'], ['unconfirmed', 'may not have been saved'], ['unsupported', 'does not store server profiles']] as const) {
      const { servers, controller } = setup({ ok: false, code });
      expect(await controller.save({ agentPolicy: 'free' }, 'owner')).toBe(false);
      expect(controller.state.error).toContain(text);
      expect(servers.load).not.toHaveBeenCalled();
    }
  });

  it('hides editing entirely when the build has no profile IPC and reports support honestly', async() => {
    // risk: honest degradation; without the IPC nobody gets an editor that cannot save
    const servers = { server, canManage: () => true, load: vi.fn(async() => undefined) };
    const offline = new ConversationServerProfileController(null, servers);
    expect(offline.canEdit('owner')).toBe(false);
    await offline.checkSupport();
    expect(offline.state.support).toBe('unsupported');

    const { controller } = setup();
    await controller.checkSupport();
    expect(controller.state.support).toBe('supported');
  });

  it('explains a create whose profile Cloud did not store, and stays quiet when it did', () => {
    // risk: data accuracy; the owner must learn the settings were not saved instead of assuming they were
    const { controller } = setup();
    expect(controller.createNotice('not_supported')).toContain('were not saved');
    expect(controller.createNotice('unconfirmed')).toContain('did not confirm');
    expect(controller.createNotice('saved')).toBe('');
    expect(controller.createNotice('not_applicable')).toBe('');
  });
});
