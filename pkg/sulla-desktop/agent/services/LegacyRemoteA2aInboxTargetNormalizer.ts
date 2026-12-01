// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import { LocalA2aAgentIdentity } from './LocalA2aAgentIdentity';
import type { AgentInboxEntry, AgentInboxTarget } from './AgentInbox';

/** Normalizes only persisted remote-A2A rows using the retired Sulla channel id. */
export class LegacyRemoteA2aInboxTargetNormalizer {
  constructor(private readonly identity = new LocalA2aAgentIdentity()) {}

  normalize(target: AgentInboxTarget, entry: AgentInboxEntry): AgentInboxTarget {
    // Stop rows persist only RemoteA2aStopMetadata (no local agent id), so their recipient comes from the stored target.
    const stopAgentId = entry.envelope.ids.remoteA2aStop ? target.agentId ?? target.channel : undefined;
    const remoteAgentId = entry.envelope.ids.remoteA2a?.recipientLocalAgentId
      ?? entry.envelope.ids.remoteA2aSkip?.localAgentId;
    const recipientId = remoteAgentId ?? stopAgentId;
    if (recipientId !== LocalA2aAgentIdentity.SULLA_AGENT_ID) return target;

    const legacyAgentId = this.identity.registrableId(recipientId);
    if (target.channel !== legacyAgentId && target.agentId !== legacyAgentId) return target;

    const route = this.identity.inboxRoute(recipientId);
    if (target.channel === route.channel && target.agentId === route.graphAgentId) return target;
    return { ...target, channel: route.channel, agentId: route.graphAgentId };
  }
}
