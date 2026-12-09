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

/** Payload carried when a visible provider attempt is superseded by its retry. */
export interface ReplyAttemptSupersededEventPayload {
  /** Stable logical reply shared by the failed and replacement attempts. */
  readonly replyId: string;
  /** Identity of the failed attempt whose partial output is no longer active. */
  readonly producerId: ProducerIdentity;
  /** Identity of the attempt that replaces the failed attempt. */
  readonly supersededBy: ProducerIdentity;
}

/** Wire event emitted before a retry replaces a failed, already-visible attempt. */
export interface ReplyAttemptSupersededEvent extends ReplyAttemptSupersededEventPayload {
  readonly type: 'reply_attempt_superseded';
}
