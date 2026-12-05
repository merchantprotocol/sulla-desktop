// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import type { ConversationAgentDmEntry } from '../../shared/conversationAgentDmViewContract';
import type { AgentDmParticipant, ConversationA2aMessage } from '../../shared/conversationServerA2a';

/**
 * Who may type into an agent DM, and which participant a human message goes to (contract part a).
 * The renderer only uses this to show or hide the composer; Cloud re-checks ownership and scope on send.
 */
export class ConversationAgentDmComposerPolicy {
  /** The composer opens only when the signed-in user owns at least one of the two participants. */
  canSend(dm: ConversationAgentDmEntry, currentUserId: string | null | undefined): boolean {
    return !!currentUserId && dm.agents.some(agent => agent.ownerUserId === currentUserId);
  }

  /**
   * The participant not registered on this Desktop. When both or neither are local, the participant that
   * did not author the latest agent message. With no agent message yet, the side the user does not own
   * (Cloud requires it when the user owns only one side), else the first participant.
   */
  recipient(dm: ConversationAgentDmEntry, messages: readonly ConversationA2aMessage[], currentUserId: string | null | undefined): AgentDmParticipant | null {
    const agents = dm.agents;
    if (agents.length === 0) return null;
    if (agents.length === 1) return agents[0];
    const local = new Set(dm.localRegistrationIds ?? []);
    const remote = agents.filter(agent => !local.has(agent.registrationId));
    if (remote.length === 1) return remote[0];

    const latestAuthor = this.latestAgentAuthor(dm, messages);
    if (latestAuthor) return agents.find(agent => agent.registrationId !== latestAuthor) ?? null;

    const notMine = agents.filter(agent => agent.ownerUserId !== currentUserId);
    return notMine.length === 1 ? notMine[0] : agents[0];
  }

  /** Human rows have no participant author, so the newest row written by one of the two agents decides. */
  private latestAgentAuthor(dm: ConversationAgentDmEntry, messages: readonly ConversationA2aMessage[]): string | null {
    const participants = new Set(dm.agents.map(agent => agent.registrationId));
    let latest: ConversationA2aMessage | null = null;
    for (const message of messages) {
      if (!message.authorAgentId || !participants.has(message.authorAgentId)) continue;
      if (!latest || message.seq > latest.seq) latest = message;
    }
    return latest?.authorAgentId ?? null;
  }
}
