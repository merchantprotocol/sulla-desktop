// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import { describe, expect, it, vi } from 'vitest';
import { ConversationChannelMessageNormalizer } from './ConversationChannelMessageNormalizer';
import { DesktopConversationServerChannelViewGateway } from './ConversationServerChannelViewGateway';
import type { ConversationChannelInteractionsGateway } from './ConversationChannelInteractionsGateway';

describe('DesktopConversationServerChannelViewGateway', () => {
  it('forwards org scope to the existing send IPC and omits it for public servers', async () => {
    // risk: tenant isolation; organization message sends must retain their selected org binding at the renderer boundary
    const invoke = vi.fn(async () => undefined);
    const gateway = new DesktopConversationServerChannelViewGateway(
      { invoke } as never,
      {} as ConversationChannelInteractionsGateway,
      new ConversationChannelMessageNormalizer(),
    );

    await gateway.sendMessage({ orgId: 'org-a', serverId: 'server-a', channelId: 'channel-a', body: 'Hello org' });
    await gateway.sendMessage({ orgId: null, serverId: 'public-server', channelId: 'lobby', body: 'Hello public' });

    expect(invoke).toHaveBeenNthCalledWith(1, 'conversation-servers:send-message', {
      orgId: 'org-a', serverId: 'server-a', channelId: 'channel-a', body: 'Hello org',
    });
    expect(invoke).toHaveBeenNthCalledWith(2, 'conversation-servers:send-message', {
      serverId: 'public-server', channelId: 'lobby', body: 'Hello public',
    });
  });
});
