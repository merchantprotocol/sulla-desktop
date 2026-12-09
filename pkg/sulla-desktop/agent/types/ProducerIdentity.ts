// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

/** Identifies one provider attempt within a stable logical assistant reply. */
export interface ProducerIdentity {
  readonly producerKind: 'assistant_reply';
  readonly runId: string;
  readonly replyId: string;
  readonly attempt: number;
  readonly streamId: string;
  readonly segment: number;
}

/** Payload emitted once per visible failed attempt; it supersedes every segment with the same replyId, attempt, and streamId. Consumers match by replyId + attempt/streamId and ignore segment. */
export interface ReplyAttemptSupersededEventPayload {
  /** Stable logical reply shared by the failed and replacement attempts. */
  readonly replyId: string;
  /** Identity of the failed attempt whose every segment is no longer active. */
  readonly producerId: ProducerIdentity;
  /** Identity of the attempt that replaces the failed attempt. */
  readonly supersededBy: ProducerIdentity;
}

/** Wire event emitted before a retry replaces a failed, already-visible attempt. */
export interface ReplyAttemptSupersededEvent extends ReplyAttemptSupersededEventPayload {
  readonly type: 'reply_attempt_superseded';
}
