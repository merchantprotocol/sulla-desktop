// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import { describe, expect, it } from 'vitest';
import type { IpcListener, IpcRegistrar } from '../../main/ipc/IpcController';
import { ConversationChannelAdminCloudClient } from '../../main/ConversationChannelAdminCloudClient';
import { OrgConversationsIpcController, type OrgConversationsBackend } from '../../main/orgConversationsIpc';
import type { ConversationChannelCreateInput } from '../../shared/conversationChannelAdminContract';
import { ConversationChannelAdminGateway, type ConversationChannelAdminIpcClient } from './ConversationChannelAdminGateway';

class InMemoryIpc implements IpcRegistrar {
  private readonly handlers = new Map<string, IpcListener>();

  handle(channel: string, listener: IpcListener): void { this.handlers.set(channel, listener); }

  async invoke(channel: string, input: unknown): Promise<unknown> {
    const handler = this.handlers.get(channel);
    if (!handler) throw new Error(`IPC handler not registered: ${channel}`);
    return handler({}, input);
  }
}

describe('ConversationChannelAdminGateway', () => {
  it('registers and invokes the create-channel IPC route through to Cloud, returning the created channel', async () => {
    // risk: data accuracy and private-channel access; renderer input must reach the authenticated Cloud create route exactly once
    const ipc = new InMemoryIpc();
    const requests: { method: string; path: string; body?: string }[] = [];
    const client = new ConversationChannelAdminCloudClient(async (method, path, init) => {
      requests.push({ method, path, body: init?.body as string | undefined });
      return new Response(JSON.stringify({ id: 'created-1', serverId: 'server-1', name: 'private-room', kind: 'a2a', private: true, memberUserIds: ['member-1', 'creator-1'] }), { status: 201 });
    });
    new OrgConversationsIpcController(
      ipc,
      () => ({} as OrgConversationsBackend),
      undefined,
      undefined,
      undefined,
      undefined,
      client,
    ).register();
    const gateway = new ConversationChannelAdminGateway(ipc as ConversationChannelAdminIpcClient);
    const input: ConversationChannelCreateInput = { serverId: 'server-1', name: 'private-room', kind: 'a2a', private: true, memberUserIds: ['member-1'] };

    await expect(gateway.createChannel(input)).resolves.toEqual({
      id: 'created-1', serverId: 'server-1', name: 'private-room', kind: 'a2a', private: true,
      memberUserIds: ['member-1', 'creator-1'],
    });
    expect(requests).toEqual([{
      method: 'POST', path: '/conversation-servers/server-1/channels',
      body: JSON.stringify({ name: 'private-room', kind: 'a2a', private: true, memberUserIds: ['member-1'] }),
    }]);
  });

  it('rejects malformed IPC results instead of exposing an untyped channel to the renderer', async () => {
    // risk: tenant isolation and data accuracy; the gateway must not accept a response for another server
    const gateway = new ConversationChannelAdminGateway({ invoke: async () => ({ id: 'channel-1', serverId: 'server-other', name: 'private-room', kind: 'text', private: false, memberUserIds: [] }) });
    await expect(gateway.createChannel({ serverId: 'server-1', name: 'private-room', kind: 'text' })).rejects.toThrow('response was invalid');
  });
});
