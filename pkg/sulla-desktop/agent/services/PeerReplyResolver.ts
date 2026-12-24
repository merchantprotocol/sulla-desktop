// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

interface PeerReplyMessage {
  role?: string;
  content?: unknown;
  metadata?: Record<string, any>;
}

/**
 * Finds the peer message a sender is answering. A turn whose latest input
 * was a peer inbox message is a reply to it; a turn started (or steered) by
 * a human, manager, decision, wait or any other input is not, so that input
 * starts a fresh exchange on the receive side.
 */
export class PeerReplyResolver {
  inReplyTo(messages: readonly PeerReplyMessage[] | undefined): string | undefined {
    if (!Array.isArray(messages)) return undefined;
    for (let index = messages.length - 1; index >= 0; index--) {
      const message = messages[index];
      if (!this.isInput(message)) continue;
      return this.peerMessageId(message.metadata);
    }
    return undefined;
  }

  /** A user-role input, not a provider tool-result block list. */
  private isInput(message: PeerReplyMessage | undefined): message is PeerReplyMessage {
    if (!message || message.role !== 'user') return false;
    return typeof message.metadata?.source === 'string' || typeof message.content === 'string';
  }

  private peerMessageId(metadata: Record<string, any> | undefined): string | undefined {
    if (metadata?.source !== 'agent_inbox') return undefined;
    const ids = Array.isArray(metadata.inboxMessageIds) ? metadata.inboxMessageIds : [];
    const kinds = Array.isArray(metadata.inboxMessageKinds) ? metadata.inboxMessageKinds : [];
    for (let index = ids.length - 1; index >= 0; index--) {
      if (kinds[index] === 'peer' && typeof ids[index] === 'string' && ids[index]) return ids[index];
    }
    return undefined;
  }
}
