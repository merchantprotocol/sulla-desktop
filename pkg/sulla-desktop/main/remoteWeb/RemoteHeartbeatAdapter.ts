// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { chatHeartbeatProvider } from '@pkg/agent/app/Providers/ChatHeartbeatServiceProvider';
import { ConversationHistoryModel } from '@pkg/agent/database/models/ConversationHistoryModel';
import { DEFAULT_CHAT_HEARTBEAT_MESSAGE } from '@pkg/shared/chatHeartbeat';
import type { RemoteHeartbeatStatus, RemoteHeartbeatUpdateInput } from '@pkg/shared/remoteAccess';

export interface RemoteHeartbeatController {
  get(threadId: string, fallbackIds?: string[]): Promise<RemoteHeartbeatStatus>;
  set(threadId: string, input: RemoteHeartbeatUpdateInput): Promise<RemoteHeartbeatStatus>;
}

/**
 * Production heartbeat adapter backed directly by Desktop's ChatHeartbeatAuthority
 * so changes from the PWA persist to Postgres and live-sync to open Desktop tabs.
 */
export class DesktopRemoteHeartbeatController implements RemoteHeartbeatController {
  async get(threadId: string, fallbackIds: string[] = []): Promise<RemoteHeartbeatStatus> {
    const scheduler = chatHeartbeatProvider.scheduler();
    const candidates = [...new Set([threadId, ...fallbackIds].filter(Boolean))];
    for (const id of candidates) {
      const status = await scheduler.read(id);
      if (status.enabled || status.revision) return this.formatStatus(status);
    }
    const primary = await this.resolveCanonicalThreadId(threadId);
    return this.formatStatus(await scheduler.read(primary));
  }

  async set(threadId: string, input: RemoteHeartbeatUpdateInput): Promise<RemoteHeartbeatStatus> {
    const canonical = await this.resolveCanonicalThreadId(threadId);
    const scheduler = chatHeartbeatProvider.scheduler();
    const status = await scheduler.configure(
      canonical,
      {
        intervalMinutes: input.intervalMinutes,
        ...(typeof input.message === 'string' ? { message: input.message } : {}),
        ...(Object.prototype.hasOwnProperty.call(input, 'expiresAt') ? { expiresAt: input.expiresAt ?? null } : {}),
        setBy:           'human',
      },
      async() => ({ ...await chatHeartbeatProvider.route(canonical, 'sulla-desktop'), minimumMinutes: 0.1 }),
    );
    return this.formatStatus(status);
  }

  private async resolveCanonicalThreadId(threadId: string): Promise<string> {
    try {
      const row = await ConversationHistoryModel.getById(threadId);
      if (row?.thread_id) return row.thread_id;
    } catch { /* ignore */ }
    return threadId;
  }

  private formatStatus(status: any): RemoteHeartbeatStatus {
    return {
      threadId:        String(status.threadId ?? ''),
      enabled:         Boolean(status.enabled),
      intervalMinutes: typeof status.intervalMinutes === 'number' ? status.intervalMinutes : null,
      message:         typeof status.message === 'string' && status.message.trim() ? status.message : DEFAULT_CHAT_HEARTBEAT_MESSAGE,
      nextAt:          typeof status.nextAt === 'number' ? status.nextAt : null,
      startedAt:       typeof status.startedAt === 'number' ? status.startedAt : null,
      expiresAt:       typeof status.expiresAt === 'number' ? status.expiresAt : null,
      paused:          Boolean(status.paused),
      actor:           typeof status.actor === 'string' ? status.actor : null,
      defaultMessage:  DEFAULT_CHAT_HEARTBEAT_MESSAGE,
    };
  }
}
