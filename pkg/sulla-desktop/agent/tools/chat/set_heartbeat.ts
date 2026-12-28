// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { chatHeartbeatProvider } from '../../app/Providers/ChatHeartbeatServiceProvider';
import { HeartbeatNoticeBuilder } from '../../services/HeartbeatNoticeBuilder';
import type { ToolResult } from '../../types';
import type { ToolResponse } from '../base';
import { ChatHeartbeatInputValidator, type ValidatedChatHeartbeatInput } from './ChatHeartbeatInputValidator';
import { ChatHeartbeatTool } from './ChatHeartbeatTool';

export class SetChatHeartbeatWorker extends ChatHeartbeatTool {
  name = '';
  description = '';

  constructor(
    private readonly validator: ChatHeartbeatInputValidator = new ChatHeartbeatInputValidator(),
    private readonly notices: HeartbeatNoticeBuilder = new HeartbeatNoticeBuilder(),
  ) {
    super();
  }

  /** Validate raw input strictly before BaseTool.parseInput can strip unknown keys or coerce bad values. */
  async call(rawInput: unknown): Promise<ToolResult> {
    const validation = this.validator.validate(rawInput);
    if (!validation.valid) {
      return { toolName: this.name, success: false, error: validation.error };
    }
    return super.call(validation.input);
  }

  /**
   * call() already ran the strict validator and handed over its normalized output
   * (contract, stopReason, stopNote). Re-parsing through the public schemaDef would
   * strip the internal stopReason/stopNote keys, so contractMet would record
   * turned_off instead of contract_met. Pass the validated object through untouched.
   */
  protected parseInput(raw: unknown): Record<string, unknown> {
    return raw && typeof raw === 'object' && !Array.isArray(raw) ? { ...(raw as Record<string, unknown>) } : {};
  }

  protected async _validatedCall(input: ValidatedChatHeartbeatInput): Promise<ToolResponse> {
    try {
      const { threadId, channel } = this.resolveCaller();
      const service = chatHeartbeatProvider.scheduler();
      if (input.intervalMinutes === undefined) {
        return { successBoolean: true, responseString: this.report(await service.read(threadId)) };
      }
      if (!Number.isFinite(input.intervalMinutes) || input.intervalMinutes < 0) {
        throw new Error('Heartbeat interval must be a finite nonnegative number.');
      }
      const before = input.intervalMinutes === 0 ? await service.read(threadId) : null;
      const status = await service.configure(threadId, {
        intervalMinutes: input.intervalMinutes, message: input.message, setBy: 'agent',
        contract: input.contract, stopReason: input.stopReason, stopNote: input.stopNote,
      }, async() => {
        // Resolve exact task membership from the authenticated caller thread at
        // the serialized write boundary. Persisted delegation metadata can be stale.
        return { ...await chatHeartbeatProvider.route(threadId, channel), minimumMinutes: 1 };
      });
      if (status.enabled && status.intervalMinutes !== null && status.startedAt !== null) {
        const notice = this.notices.buildNotice({
          intervalMinutes: status.intervalMinutes, startedAt: status.changedAt ?? status.startedAt,
          expiresAt: status.expiresAt, setBy: status.setBy, contract: status.contract,
        });
        return {
          successBoolean: true,
          responseString: `Heartbeat is on every ${ status.intervalMinutes } minute(s) until its contract is met or it auto-offs.
${ this.report(status) }

${ notice }`,
        };
      }
      const why = before?.enabled
        ? `Heartbeat is off (${ status.stopReason === 'contract_met' ? 'contract met' : 'turned off' }${ status.stopNote ? `: ${ status.stopNote }` : '' }).`
        : 'Heartbeat is off (it was already off).';
      return { successBoolean: true, responseString: `${ why }
${ this.report(status) }` };
    } catch (error) {
      return { successBoolean: false, responseString: error instanceof Error ? error.message : 'Heartbeat could not be saved.' };
    }
  }
}
