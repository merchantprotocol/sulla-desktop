// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import { ConversationServersA2aRegistrarNotReadyError } from './ConversationServersA2aOwnDevicePolicy';

export interface ConversationServersWatchServer { id: string; visibility?: string; orgId?: string | null }
export interface ConversationServersWatchChannel { id: string; kind: string }

/** Decides which discovered channels the listener pages. Public servers are never watched. */
export interface ConversationServersChannelWatchPolicy {
  watches(server: ConversationServersWatchServer, channel: ConversationServersWatchChannel): boolean;
}

/** v1: agent-to-agent channels only (also the agent-DM listener, whose DMs present as `a2a`). */
export class ConversationServersA2aChannelWatchPolicy implements ConversationServersChannelWatchPolicy {
  watches(server: ConversationServersWatchServer, channel: ConversationServersWatchChannel): boolean {
    return server.visibility !== 'public' && channel.kind === 'a2a';
  }
}

/** This device's registrations per org; `ready` is false until the registrar's snapshot loaded. */
export interface ConversationServersOrgRegistrations {
  isReady(): boolean;
  registrationsInOrg(orgId: string): ReadonlyArray<{ registrationId: string }>;
}

/**
 * Human messages: every channel (any kind) of a non-public organization server where a local agent
 * registration is in scope, plus every a2a channel. Before the registrar is ready discovery throws, so the
 * listener's discovery retry runs again instead of silently watching nothing.
 */
export class ConversationServersHumanScopeWatchPolicy implements ConversationServersChannelWatchPolicy {
  constructor(private readonly registrations: ConversationServersOrgRegistrations) {}

  watches(server: ConversationServersWatchServer, channel: ConversationServersWatchChannel): boolean {
    if (server.visibility === 'public') return false;
    if (channel.kind === 'a2a') return true;
    if (!server.orgId) return false;
    if (!this.registrations.isReady()) throw new ConversationServersA2aRegistrarNotReadyError();
    return this.registrations.registrationsInOrg(server.orgId).length > 0;
  }
}
