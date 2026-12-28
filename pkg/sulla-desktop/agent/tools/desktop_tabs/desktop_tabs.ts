// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { BaseTool, type ToolResponse } from '../base';

import { TabCaller } from '@pkg/main/browserTabs/TabCaller';
import type { DesktopTabService } from '@pkg/main/desktopTabs/DesktopTabService';
import { DesktopTabServiceRegistry } from '@pkg/main/desktopTabs/DesktopTabServiceRegistry';

/**
 * desktop_tabs/* — list, focus, restore, close and read Sulla Desktop tabs.
 * Thin: identity and input handling only; DesktopTabService holds the rules.
 */
export class DesktopTabsWorker extends BaseTool {
  name = '';
  description = '';

  /** Test seam: the service the tool calls. */
  protected service(): DesktopTabService {
    return DesktopTabServiceRegistry.get();
  }

  /**
   * Stable caller id used as the foreground lease holder and in the audit log.
   * Must match spawn_agent, AgentTabPromoter, AgentChatTabCloser and
   * BrowserTabForegroundPolicy (holderId = jobId), so a job's return/stop frees
   * a slot it took through focus_tab and one job's leases interoperate.
   */
  protected callerId(): string {
    const caller = TabCaller.fromToolState(this.state);
    return caller.jobId || caller.executionThreadId || caller.threadId;
  }

  protected async _validatedCall(input: Record<string, unknown>): Promise<ToolResponse> {
    try {
      const result = await this.dispatch(input ?? {});
      const { message, ...rest } = result as { message?: string } & Record<string, unknown>;
      const ok = (result as { ok?: boolean }).ok !== false;
      return { successBoolean: ok, responseString: `${ message ?? '' }\n${ JSON.stringify(rest, null, 2) }`.trim(), ...rest } as ToolResponse;
    } catch (error) {
      return { successBoolean: false, responseString: `${ this.name } failed: ${ error instanceof Error ? error.message : String(error) }` };
    }
  }

  private async dispatch(input: Record<string, unknown>): Promise<Record<string, unknown>> {
    const service = this.service();
    const callerId = this.callerId();
    const tabId = typeof input.tabId === 'string' ? input.tabId.trim() : '';
    switch (this.name) {
    case 'list_tabs': {
      const listed = await service.list(callerId);
      return { ok: true, message: `${ listed.tabs.length } tab(s). Active: ${ listed.activeTabId ?? 'none' }.`, ...listed };
    }
    case 'focus_tab':
      if (!tabId) return { ok: false, message: 'tabId is required.' };
      return service.focus(callerId, tabId, typeof input.reason === 'string' ? input.reason : '');
    case 'restore_active_tab':
      return service.restore(callerId);
    case 'close_tab':
      if (!tabId) return { ok: false, message: 'tabId is required.' };
      return service.close(callerId, tabId);
    case 'read_tab':
      if (!tabId) return { ok: false, message: 'tabId is required.' };
      return service.read(callerId, tabId, input.screenshot === true);
    default:
      return { ok: false, message: `Unknown desktop_tabs tool ${ this.name }.` };
    }
  }
}
