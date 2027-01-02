// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Praxeic Inc.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { ChatPaneShowService } from '../../services/ChatPaneShowService';
import { BaseTool, type ToolResponse } from '../base';

import type { ChatPaneShowResult } from '@pkg/main/chatPane/ChatPaneContracts';

/** chat/show_in_pane: thin adapter from the tool call to ChatPaneShowService. */
export class ShowInPaneWorker extends BaseTool {
  name = '';
  description = '';

  constructor(private readonly service = new ChatPaneShowService(
    // The shared pane router, decorated so each successful show leaves a "Showing in pane" chip.
    async() => (await import('@pkg/main/chatPaneChips/ChatPaneChipsFactory')).ChatPaneChipsFactory.sharedShowPort(),
    async() => (await import('../../services/ChatArtifactService')).getChatArtifactService(),
  )) {
    super();
  }

  protected async _validatedCall(input: any): Promise<ToolResponse> {
    const threadId = String(this.state?.metadata?.threadId ?? '').trim();
    const executionThreadId = this.executionContext?.thread_id;
    let result: ChatPaneShowResult;
    if (!threadId) {
      result = { status: 'rejected', reason: 'no-thread', message: 'chat/show_in_pane must be called from a chat thread.' };
    } else if (executionThreadId && executionThreadId !== threadId) {
      result = { status: 'rejected', reason: 'thread-mismatch', message: 'chat/show_in_pane was refused for an execution identity bound to a different thread.' };
    } else {
      result = await this.service.show({ callerThreadId: threadId, url: input?.url, artifactId: input?.artifactId, title: input?.title, toolCallId: this.stableToolCallId() });
    }
    return { successBoolean: result.status !== 'rejected', responseString: JSON.stringify(this.summary(result)) };
  }

  private summary(result: ChatPaneShowResult): Record<string, unknown> {
    if (result.status === 'rejected') return { shown: false, status: 'rejected', reason: result.reason, message: result.message };
    if (result.status === 'not_recorded') return { shown: false, status: result.status, reason: result.reason, message: result.message };
    if (result.status === 'recorded_not_visible') {
      return { shown: false, status: result.status, message: 'That chat is not open in a Sulla Desktop window, so nothing was opened. Nothing was focused or switched.' };
    }
    return { shown: true, status: result.status, message: 'Shown in the chat pane. This explicit show can reopen a pane the human closed, without focusing the OS window or switching tabs.' };
  }
}
