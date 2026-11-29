// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

export type AgentContainerReplyDispositionValue = 'interim' | 'final';

/** Tracks container stream closures so a successful process promotes only its last settled segment. */
export class AgentContainerReplyDisposition {
  private lastClosedReplyStreamId?: string;

  constructor(
    private readonly emitDisposition: (replyStreamId: string, disposition: AgentContainerReplyDispositionValue) => void,
  ) {}

  closeStreamingSegment(replyStreamId: string): void {
    this.lastClosedReplyStreamId = replyStreamId;
    this.emitDisposition(replyStreamId, 'interim');
  }

  streamMetadata(replyStreamId: string, replyDisposition?: AgentContainerReplyDispositionValue) {
    return {
      replyStreamId,
      replySegment: 0,
      ...(replyDisposition ? { replyDisposition } : {}),
    };
  }

  finish(successful: boolean): void {
    const lastClosedReplyStreamId = this.lastClosedReplyStreamId;
    this.lastClosedReplyStreamId = undefined;
    if (successful && lastClosedReplyStreamId) this.emitDisposition(lastClosedReplyStreamId, 'final');
  }
}
