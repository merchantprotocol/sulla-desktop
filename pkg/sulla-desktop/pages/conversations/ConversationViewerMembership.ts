// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import type { ConversationServer, ConversationServerMember } from './ConversationServersData';

/** What the screen knows about one server when deciding whether the viewer belongs to it. */
export interface ConversationViewerMembershipInput {
  server: ConversationServer;
  /** The server's members route. */
  members: readonly ConversationServerMember[];
  /** The organization directory; counts only for organization servers. */
  people?: readonly { userId: string }[];
  viewerUserId: string;
}

/**
 * Decides whether the signed-in viewer is part of a server from what Cloud already told the screen:
 * Cloud's `joined: true`, owning the server, or appearing in its member list with any role. A refused
 * or empty history read is never evidence on its own; only these facts say "joined".
 */
export class ConversationViewerMembership {
  isJoined(input: ConversationViewerMembershipInput): boolean {
    const { server, viewerUserId } = input;
    if (server.joined === true) return true;
    if (!viewerUserId) return false;
    if (server.ownerUserId === viewerUserId) return true;
    if (input.members.some(member => member.userId === viewerUserId)) return true;
    return server.visibility === 'organization' && (input.people ?? []).some(person => person.userId === viewerUserId);
  }

  /** Servers in the rail the viewer is known to belong to without loading their member lists. */
  knownJoinedServerIds(servers: readonly ConversationServer[], viewerUserId: string): string[] {
    return servers
      .filter(server => server.joined === true || (!!viewerUserId && server.ownerUserId === viewerUserId))
      .map(server => server.id);
  }
}
