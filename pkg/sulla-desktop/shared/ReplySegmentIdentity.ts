// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

/** Shared fields used to recognize one assistant text segment across live and stored messages. */
export interface ReplySegmentMessage {
  id?: string;
  kind?: string;
  role?: string;
  replyStreamId?: unknown;
  replySegment?: unknown;
}

/** Owns the canonical identity rules for one assistant reply segment. */
export class ReplySegmentIdentity {
  key(message: unknown): string | undefined {
    if (!message || typeof message !== 'object') return undefined;
    const candidate = message as ReplySegmentMessage;
    if ((candidate.kind !== 'sulla' && candidate.kind !== 'streaming') ||
      typeof candidate.replyStreamId !== 'string' || !Number.isInteger(candidate.replySegment)) return undefined;

    return `reply:${ JSON.stringify([candidate.replyStreamId, candidate.replySegment]) }`;
  }

  collectionKey(message: ReplySegmentMessage & { id: string }): string {
    return this.key(message) ?? `id:${ JSON.stringify(message.id) }`;
  }

  messageId(agentId: string, threadId: string, replyStreamId: string, replySegment: number): string {
    return `ws_streaming_${ encodeURIComponent(JSON.stringify([agentId, threadId, replyStreamId, replySegment])) }`;
  }

  /** Legacy packets omit segment numbers; resolve the current open segment or its next sequence position. */
  segment(
    messages: readonly (ReplySegmentMessage & { channelId?: string; threadId?: string; _completed?: boolean })[],
    agentId: string,
    threadId: string,
    replyStreamId: string | undefined,
    requestedSegment: unknown,
  ): number | undefined {
    if (!replyStreamId) return undefined;
    if (Number.isInteger(requestedSegment)) return requestedSegment as number;

    const sameReply = messages.filter(message => message.kind === 'streaming' &&
      message.channelId === agentId && message.threadId === threadId && message.replyStreamId === replyStreamId);
    const lastSameIndex = messages.findLastIndex(message => message.kind === 'streaming' &&
      message.channelId === agentId && message.threadId === threadId && message.replyStreamId === replyStreamId);
    const lastSame = lastSameIndex === -1 ? undefined : messages[lastSameIndex];
    const boundaryAfter = lastSameIndex !== -1 && messages.slice(lastSameIndex + 1).some(message =>
      message.role === 'user' || message.kind === 'tool_approval' || message.kind === 'tool_question' ||
      (message.threadId && message.threadId !== threadId));
    if (lastSame && lastSame._completed !== true && !boundaryAfter) {
      return Number.isInteger(lastSame.replySegment) ? lastSame.replySegment as number : 0;
    }

    const previousSegments = sameReply.map(message => message.replySegment)
      .filter((segment): segment is number => Number.isInteger(segment));
    return previousSegments.length ? Math.max(...previousSegments) + 1 : 0;
  }
}
