// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import type { BaseThreadState } from '../nodes/Graph';
import type { MemoryWaitReason } from '@pkg/shared/agentReadinessStatus';
import { MemoryWaitNoticeStatus } from '@pkg/shared/agentReadinessStatus';
import { getWebSocketClientService } from './WebSocketClientService';

interface NoticeTarget {
  channel: string;
  threadId: string;
}

/** Sends the keyed memory-wait status without entering the provider-streaming/BaseNode path. */
export class MemoryAdmissionNoticePublisher {
  constructor(private readonly getMessageBus: typeof getWebSocketClientService = getWebSocketClientService) {}

  update(state: BaseThreadState | undefined, waiting: boolean, noticeToken: string, reason?: MemoryWaitReason): void {
    if (!state) return;
    const metadata = state.metadata as BaseThreadState['metadata'] & Record<string, unknown>;
    if (metadata.subconsciousSilent === true || metadata._muteWsChat === true) return;

    const targets = this.targets(metadata);
    const memoryWaitNoticeState = waiting ? 'waiting' : 'cleared';
    const timestamp = Date.now();
    for (const target of targets) {
      const data = {
        role: 'assistant',
        kind: 'notice',
        thread_id: target.threadId,
        timestamp,
        memoryWaitNoticeId: MemoryWaitNoticeStatus.key(target.channel, target.threadId, noticeToken),
        memoryWaitNoticeState,
        ...(waiting ? {
          content: MemoryWaitNoticeStatus.waitingText(reason),
          ...(reason ? { memoryWaitNoticeReason: reason } : {}),
        } : {}),
      };
      try {
        const sent = this.getMessageBus().send(target.channel, { type: 'assistant_message', data });
        void Promise.resolve(sent).catch(() => {});
      } catch { /* A status update must never block or fail an agent start. */ }
    }
  }

  private targets(metadata: BaseThreadState['metadata'] & Record<string, unknown>): NoticeTarget[] {
    const threadId = metadata.threadId;
    if (typeof threadId !== 'string' || !threadId) return [];

    const channel = metadata.wsChannel || 'heartbeat';
    const targets: NoticeTarget[] = [{ channel, threadId }];
    const parentChannel = metadata.parentWsChannel ?? metadata.workflowParentChannel;
    const parentThreadId = metadata.parentConversationId ?? metadata.managerThreadId ?? metadata.parentThreadId;
    if (metadata.isSubAgent === true && typeof parentChannel === 'string' && parentChannel) {
      if (typeof parentThreadId === 'string' && parentThreadId && (parentChannel !== channel || parentThreadId !== threadId)) {
        targets.push({ channel: parentChannel, threadId: parentThreadId });
      }
    }
    return targets;
  }
}
