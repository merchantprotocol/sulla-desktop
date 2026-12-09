// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { inlineBrowserSessionService, HUMAN_CLOSED_BROWSER_MESSAGE } from '@pkg/main/browserTabs/InlineBrowserSessionService';
import { TabCaller } from '@pkg/main/browserTabs/TabCaller';
import { BaseTool, type ToolResponse } from '../base';

export class ListTabsWorker extends BaseTool {
  name = '';
  description = '';

  protected async _validatedCall(_input: any): Promise<ToolResponse> {
    try {
      const sessions = await inlineBrowserSessionService.listForCaller(TabCaller.fromToolState(this.state));
      if (sessions.length === 0) return { successBoolean: true, responseString: 'No inline browser sessions are available to this caller.' };
      const lines = [`${ sessions.length } browser session(s):\n`];
      for (const { snapshot, assetId } of sessions) {
        lines.push(`- **${ assetId }** [${ snapshot.status }]`);
        lines.push(`  Session: ${ snapshot.sessionId }`);
        lines.push(`  Title: ${ snapshot.title || '(untitled)' }`);
        lines.push(`  URL: ${ snapshot.url || '(none)' }`);
        lines.push(`  Last action: ${ snapshot.lastAction || '(none)' }`);
      }
      return { successBoolean: true, responseString: lines.join('\n') };
    } catch (error) {
      const message = (error as Error).message;
      return { successBoolean: false, responseString: message === HUMAN_CLOSED_BROWSER_MESSAGE ? message : `Could not list browser sessions: ${ message }` };
    }
  }
}
