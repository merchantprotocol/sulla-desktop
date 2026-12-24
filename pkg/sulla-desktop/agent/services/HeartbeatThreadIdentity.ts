// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

/** Narrow capability used by completion delivery to request a normal Heartbeat wake. */
export interface HeartbeatWakeRequester {
  requestWake(reason: string): void;
}

/** Canonical graph identity for Heartbeat and its pre-singleton parent addresses. */
export class HeartbeatThreadIdentity {
  static readonly CHANNEL_ID = 'heartbeat';
  static readonly AGENT_ID = 'heartbeat';
  static readonly THREAD_ID = 'heartbeat';

  private readonly legacyThreadIdPattern = /^heartbeat_\d+$/;

  isHeartbeatChannel(channel: string): boolean {
    return channel === HeartbeatThreadIdentity.CHANNEL_ID;
  }

  isHeartbeatGraphOnChannel(channel: string, metadata: Record<string, unknown> | undefined): boolean {
    return this.isHeartbeatChannel(channel)
      && metadata?.wsChannel === HeartbeatThreadIdentity.CHANNEL_ID
      && metadata?.isSubAgent !== true;
  }

  canonicalizeChannelThreadId(channel: string, threadId: string): string {
    if (!this.isHeartbeatChannel(channel) || !this.isHeartbeatThreadId(threadId)) return threadId;
    return HeartbeatThreadIdentity.THREAD_ID;
  }

  canonicalizeParentThreadId(parentAgentId: string | undefined, parentChannel: string | undefined, parentThreadId: string | undefined): string | undefined {
    if (!parentThreadId) return parentThreadId;
    return this.isHeartbeatParent(parentAgentId, parentChannel, parentThreadId)
      ? HeartbeatThreadIdentity.THREAD_ID
      : parentThreadId;
  }

  isHeartbeatParent(parentAgentId: string | undefined, parentChannel: string | undefined, parentThreadId: string | undefined): boolean {
    return parentAgentId === HeartbeatThreadIdentity.AGENT_ID
      || (parentChannel === HeartbeatThreadIdentity.CHANNEL_ID && Boolean(parentThreadId && this.isHeartbeatThreadId(parentThreadId)));
  }

  private isHeartbeatThreadId(threadId: string): boolean {
    return threadId === HeartbeatThreadIdentity.THREAD_ID || this.legacyThreadIdPattern.test(threadId);
  }
}
