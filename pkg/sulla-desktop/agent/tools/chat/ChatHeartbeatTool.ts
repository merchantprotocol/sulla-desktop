// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { BaseTool } from '../base';
import type { ChatHeartbeatStatus } from '@pkg/shared/chatHeartbeat';

export abstract class ChatHeartbeatTool extends BaseTool {
  protected resolveCaller(): { threadId: string; channel: string } {
    const metadata = (this.state as any)?.metadata as Record<string, unknown> | undefined;
    const stateThread = String(metadata?.threadId || '').trim();
    const executionThread = String(this.executionContext?.thread_id || '').trim();
    if (stateThread && executionThread && stateThread !== executionThread) {
      throw new Error('Heartbeat tool thread context does not match.');
    }
    // The signed execution context wins when present; ordinary Desktop runs use
    // the graph's trusted thread metadata. Never accept a thread from tool input.
    const threadId = executionThread || stateThread;
    if (!threadId) {
      throw new Error('This tool must be called from a chat thread or delegated agent task.');
    }

    return {
      threadId,
      channel: String(metadata?.wsChannel || '').trim() || 'sulla-desktop',
    };
  }

  protected report(status: ChatHeartbeatStatus): string {
    const now = Date.now();
    const timeLeftMinutes = status.enabled && status.expiresAt !== null
      ? Math.max(0, Math.round((status.expiresAt - now) / 60_000)) : null;
    return JSON.stringify({
      enabled: status.enabled, intervalMinutes: status.intervalMinutes, nextAt: status.nextAt,
      paused: status.paused ?? false, actor: status.actor ?? null, changedAt: status.changedAt ?? null,
      startedAt: status.enabled ? status.startedAt : null,
      expiresAt: status.enabled ? status.expiresAt : null,
      timeLeftMinutes,
      timeLeft: timeLeftMinutes === null ? null : this.formatMinutes(timeLeftMinutes),
      message: status.enabled ? (status.message ?? null) : null,
      contract: status.contract ?? null,
      stopReason: status.enabled ? null : (status.stopReason ?? null),
      stopNote: status.enabled ? null : (status.stopNote ?? null),
      stoppedAt: status.enabled ? null : (status.stoppedAt ?? null),
    });
  }

  private formatMinutes(total: number): string {
    const hours = Math.floor(total / 60);
    const rest = total % 60;
    if (!hours) return `${ rest }m`;
    return rest ? `${ hours }h ${ rest }m` : `${ hours }h`;
  }
}
