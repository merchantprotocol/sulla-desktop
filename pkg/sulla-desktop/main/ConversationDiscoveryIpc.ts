// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import {
  ConversationServerMembershipError,
  ConversationServersCloudClient,
  type ConversationServerMembershipResult,
} from './ConversationServersCloudClient';
import type { ConversationDiscoveryMembershipOutcome } from '../shared/conversationDiscoveryContract';
import type { IpcController, IpcRegistrar } from './ipc/IpcController';

type DiscoveryServers = Pick<ConversationServersCloudClient, 'discover' | 'join' | 'acceptInvite'>;
type ServersChangedNotifier = () => void;

/** Renderer bridge for Discover: listed public servers, self-join, and invite redemption. */
export class ConversationDiscoveryIpcController implements IpcController {
  constructor(
    private readonly ipc: IpcRegistrar,
    private readonly servers: DiscoveryServers = new ConversationServersCloudClient(),
    private readonly notifyServersChanged: ServersChangedNotifier = () => {
      void import('./cloud/liveEventsClient')
        .then(({ conversationServersLiveEventBridge }) => conversationServersLiveEventBridge.notifyServersChanged())
        .catch(() => undefined);
    },
  ) {}

  register(): void {
    this.ipc.handle('conversation-servers:discover', () => this.servers.discover());
    this.ipc.handle('conversation-servers:join', (_event, serverId: unknown) => this.membership(
      typeof serverId === 'string' && serverId.trim() ? () => this.servers.join(serverId) : null,
    ));
    this.ipc.handle('conversation-servers:accept-invite', (_event, token: unknown) => this.membership(
      typeof token === 'string' ? () => this.servers.acceptInvite(token) : null,
    ));
  }

  private async membership(request: (() => Promise<ConversationServerMembershipResult>) | null): Promise<ConversationDiscoveryMembershipOutcome> {
    if (!request) return { ok: false, reason: 'invalid' };
    try {
      const result = await request();
      this.notifyServersChanged();
      return { ok: true, serverId: result.serverId };
    } catch (error) {
      const status = error instanceof ConversationServerMembershipError ? error.status : undefined;
      if (status === 400 || status === 404) return { ok: false, reason: 'invalid' };
      if (status === 401) return { ok: false, reason: 'not_signed_in' };
      return { ok: false, reason: 'unavailable' };
    }
  }
}
