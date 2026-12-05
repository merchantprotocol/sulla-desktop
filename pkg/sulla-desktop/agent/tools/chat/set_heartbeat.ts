// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { chatHeartbeatProvider } from '../../app/Providers/ChatHeartbeatServiceProvider';
import { HeartbeatNoticeBuilder } from '../../services/HeartbeatNoticeBuilder';
import type { ToolResult } from '../../types';
import type { ToolResponse } from '../base';
import { ChatHeartbeatTool } from './ChatHeartbeatTool';

export class SetChatHeartbeatWorker extends ChatHeartbeatTool {
  name = '';
  description = '';
  private readonly notices = new HeartbeatNoticeBuilder();

  /** Keep malformed raw numbers from being coerced to zero by BaseTool before this worker sees them. */
  async call(rawInput: unknown): Promise<ToolResult> {
    const interval = this.rawInterval(rawInput);
    if (interval.present && interval.value !== null && typeof interval.value !== 'number') {
      return { toolName: this.name, success: false, error: 'Invalid type for intervalMinutes: expected number' };
    }
    return super.call(rawInput);
  }

  private rawInterval(rawInput: unknown): { present: boolean; value?: unknown } {
    let source: unknown = rawInput;
    if (typeof source === 'string') {
      try { source = JSON.parse(source); } catch { return { present: false }; }
    }
    if (!source || typeof source !== 'object' || Array.isArray(source)) return { present: false };

    const record = source as Record<string, unknown>;
    const nested = record.input;
    if (nested && typeof nested === 'object' && !Array.isArray(nested)) {
      const nestedRecord = nested as Record<string, unknown>;
      const topHasSchemaField = ['intervalMinutes', 'message'].some(key => record[key] !== undefined);
      const nestedHasSchemaField = ['intervalMinutes', 'message'].some(key => nestedRecord[key] !== undefined);
      if (!topHasSchemaField && nestedHasSchemaField) source = nested;
    }

    const interval = (source as Record<string, unknown>).intervalMinutes;
    return interval === undefined ? { present: false } : { present: true, value: interval };
  }

  protected async _validatedCall(input: { intervalMinutes?: number; message?: string }): Promise<ToolResponse> {
    try {
      const { threadId, channel } = this.resolveCaller();
      const service = chatHeartbeatProvider.scheduler();
      if (input.intervalMinutes === undefined) {
        return { successBoolean: true, responseString: this.report(await service.read(threadId)) };
      }
      if (!Number.isFinite(input.intervalMinutes) || input.intervalMinutes < 0) {
        throw new Error('Heartbeat interval must be a finite nonnegative number.');
      }
      const status = await service.configure(threadId, {
        intervalMinutes: input.intervalMinutes, message: input.message, setBy: 'agent',
      }, async() => {
        // Resolve exact task membership from the authenticated caller thread at
        // the serialized write boundary. Persisted delegation metadata can be stale.
        return { ...await chatHeartbeatProvider.route(threadId, channel), minimumMinutes: 1 };
      });
      const notice = status.enabled && status.intervalMinutes !== null && status.startedAt !== null && status.expiresAt !== null
        ? this.notices.buildNotice({
          intervalMinutes: status.intervalMinutes, startedAt: status.changedAt ?? status.startedAt,
          expiresAt: status.expiresAt, setBy: status.setBy,
        }) : '';
      return {
        successBoolean: true,
        responseString: status.enabled
          ? `Heartbeat is on every ${ status.intervalMinutes } minute(s).
${ this.report(status) }

${ notice }`
          : `Heartbeat is off.
${ this.report(status) }`,
      };
    } catch (error) {
      return { successBoolean: false, responseString: error instanceof Error ? error.message : 'Heartbeat could not be saved.' };
    }
  }
}
