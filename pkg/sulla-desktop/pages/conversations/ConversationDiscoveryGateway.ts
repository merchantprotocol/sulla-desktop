// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import { ConversationServerIdRule, type ConversationDiscoveryMembershipOutcome } from '../../shared/conversationDiscoveryContract';
import { ConversationInviteTokenParser } from './ConversationInviteTokenParser';

type DiscoveryIpcChannel = 'conversation-servers:discover' | 'conversation-servers:join' | 'conversation-servers:accept-invite';

export interface ConversationDiscoveryIpcClient {
  invoke(channel: DiscoveryIpcChannel, ...args: unknown[]): Promise<unknown>;
}

/** Invite input that never reached Cloud because it is not a Sulla invite link or code. */
export type ConversationInviteRedeemOutcome = ConversationDiscoveryMembershipOutcome | { ok: false; reason: 'malformed' };

/** Renderer bridge for Discover. Validates every IPC response before the UI trusts it. */
export class ConversationDiscoveryGateway {
  constructor(
    private readonly ipc: ConversationDiscoveryIpcClient,
    private readonly invites: ConversationInviteTokenParser = new ConversationInviteTokenParser(),
    private readonly serverIds: ConversationServerIdRule = new ConversationServerIdRule(),
  ) {}

  /** Raw listed rows; DiscoveryDirectoryModel.load validates each one. */
  async discover(): Promise<unknown[]> {
    const rows = await this.ipc.invoke('conversation-servers:discover');
    if (!Array.isArray(rows)) throw new Error('Discover response was invalid.');
    return rows;
  }

  async join(serverId: string): Promise<ConversationDiscoveryMembershipOutcome> {
    if (!this.serverIds.accepts(serverId)) return { ok: false, reason: 'invalid' };
    return this.outcome(await this.ipc.invoke('conversation-servers:join', serverId), serverId);
  }

  /** Parses the pasted link first; malformed input is never sent to Cloud. */
  async redeemInvite(input: string): Promise<ConversationInviteRedeemOutcome> {
    const token = this.invites.parse(input);
    if (!token) return { ok: false, reason: 'malformed' };
    return this.outcome(await this.ipc.invoke('conversation-servers:accept-invite', token));
  }

  private outcome(value: unknown, expectedServerId?: string): ConversationDiscoveryMembershipOutcome {
    const result = value && typeof value === 'object' ? value as Record<string, unknown> : {};
    if (result.ok === true) {
      const serverId = this.serverIds.accepts(result.serverId) ? result.serverId : '';
      if (serverId && (expectedServerId === undefined || serverId === expectedServerId)) return { ok: true, serverId };
      return { ok: false, reason: 'unavailable' };
    }
    const reason = result.reason === 'invalid' || result.reason === 'not_signed_in' ? result.reason : 'unavailable';
    return { ok: false, reason };
  }
}
