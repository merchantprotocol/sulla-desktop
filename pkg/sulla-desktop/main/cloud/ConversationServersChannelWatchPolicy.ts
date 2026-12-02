// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import { ConversationServersA2aRegistrarNotReadyError } from './ConversationServersA2aOwnDevicePolicy';

export interface ConversationServersWatchServer { id: string; visibility?: string; orgId?: string | null; joined?: boolean }
export interface ConversationServersWatchChannel { id: string; kind: string }

/** Decides which accessible channels the listener pages. */
export interface ConversationServersChannelWatchPolicy {
  watches(server: ConversationServersWatchServer, channel: ConversationServersWatchChannel): boolean;
}

/** v1: agent-to-agent channels only (also the agent-DM listener, whose DMs present as `a2a`). */
export class ConversationServersA2aChannelWatchPolicy implements ConversationServersChannelWatchPolicy {
  watches(_server: ConversationServersWatchServer, channel: ConversationServersWatchChannel): boolean {
    return channel.kind === 'a2a';
  }
}

/** This device's registrations per org; `ready` is false until the registrar's snapshot loaded. */
export interface ConversationServersOrgRegistrations {
  isReady(): boolean;
  registrationsInOrg(orgId: string): ReadonlyArray<{ registrationId: string }>;
  registrationsAcrossOrgs?(): ReadonlyArray<{ registrationId: string }>;
}

/**
 * Human messages: every channel (any kind) of a server with a local agent in scope. Public servers
 * count only when the owner has joined them. Before the registrar is ready discovery throws, so the
 * listener's discovery retry runs again instead of silently watching nothing.
 */
export class ConversationServersHumanScopeWatchPolicy implements ConversationServersChannelWatchPolicy {
  constructor(private readonly registrations: ConversationServersOrgRegistrations) {}

  watches(server: ConversationServersWatchServer, channel: ConversationServersWatchChannel): boolean {
    const publicServer = server.visibility === 'public';
    if (publicServer && server.joined !== true) return false;
    if (!publicServer && channel.kind === 'a2a') return true;
    if (!this.registrations.isReady()) throw new ConversationServersA2aRegistrarNotReadyError();
    if (server.orgId) return this.registrations.registrationsInOrg(server.orgId).length > 0;
    return publicServer && (this.registrations.registrationsAcrossOrgs?.().length ?? 0) > 0;
  }
}
