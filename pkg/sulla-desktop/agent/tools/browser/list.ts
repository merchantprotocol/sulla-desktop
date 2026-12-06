// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { tabRegistry } from '@pkg/main/browserTabs/TabRegistry';
import { TabCaller } from '@pkg/main/browserTabs/TabCaller';

import { BaseTool, ToolResponse } from '../base';

export class ListTabsWorker extends BaseTool {
  name = '';
  description = '';

  protected async _validatedCall(_input: any): Promise<ToolResponse> {
    const caller = TabCaller.fromToolState(this.state, undefined, this.executionContext);
    const all = tabRegistry.list(caller);
    const activeId = tabRegistry.getActiveAssetId();

    if (all.length === 0) {
      return { successBoolean: true, responseString: 'No browser tabs are available to this caller.' };
    }

    const lines: string[] = [`${ all.length } tab(s) open:\n`];
    for (const tab of all) {
      const status = tab.isLoading ? 'loading' : 'ready';
      const active = tab.assetId === activeId ? ' (active)' : '';
      lines.push(`- **${ tab.assetId }**${ active } [${ status }]`);
      lines.push(`  Title: ${ tab.title || '(untitled)' }`);
      lines.push(`  URL: ${ tab.url || '(none)' }`);
    }

    return { successBoolean: true, responseString: lines.join('\n') };
  }
}
