// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Praxeic Inc.
// SPDX-License-Identifier: GPL-2.0-or-later

/** Identifies the synthetic lifecycle id used for non-delegated chat turns. */
export class DecisionAskerJobId {
  static readonly TOP_LEVEL_CHAT_JOB_ID_PREFIX = 'chat-';

  static forTopLevelChat(threadId: string): string {
    return `${ DecisionAskerJobId.TOP_LEVEL_CHAT_JOB_ID_PREFIX }${ threadId }`;
  }

  static isTopLevelChatJobId(jobId: unknown): jobId is string {
    return typeof jobId === 'string' && jobId.startsWith(DecisionAskerJobId.TOP_LEVEL_CHAT_JOB_ID_PREFIX);
  }

  static isDelegatedJobId(jobId: unknown): jobId is string {
    return typeof jobId === 'string' && jobId.trim().length > 0 && !DecisionAskerJobId.isTopLevelChatJobId(jobId);
  }
}
