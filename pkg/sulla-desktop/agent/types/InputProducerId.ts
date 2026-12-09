// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

/** Builds stable input keys for user, agent inbox, completion, and relay turns. */
export class InputProducerId {
  private constructor() {}

  static user(messageId: string): string { return `user:${ messageId }`; }

  static agentInbox(messageId: string): string { return `agent-inbox:${ messageId }`; }

  static completion(jobId: string, taskIndex: number): string { return `completion:${ jobId }:${ taskIndex }`; }

  static relay(conversationId: string, clientRunId: string): string { return `relay:${ conversationId }:${ clientRunId }`; }
}
