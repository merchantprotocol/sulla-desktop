// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { chatHeartbeatProvider } from '../../app/Providers/ChatHeartbeatServiceProvider';
import { HeartbeatNoticeBuilder } from '../../services/HeartbeatNoticeBuilder';
import type { ToolResponse } from '../base';
import { ChatHeartbeatTool } from './ChatHeartbeatTool';

export class SetChatHeartbeatWorker extends ChatHeartbeatTool {
  name = '';
  description = '';
  private readonly notices = new HeartbeatNoticeBuilder();

  protected async _validatedCall(input: { intervalMinutes?: number; message?: string }): Promise<ToolResponse> {
    try {
      const { threadId, route } = await this.resolveScope();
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
        // Resolve exact membership at the serialized write boundary, too.
        if (route.target) {
          const current = (await this.resolveScope()).route;
          if (current.target?.jobId !== route.target.jobId || current.target?.taskIndex !== route.target.taskIndex) {
            throw new Error('Delegated task membership changed.');
          }
          return current;
        }
        return { ...await chatHeartbeatProvider.route(threadId, route.channel), minimumMinutes: route.minimumMinutes };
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
