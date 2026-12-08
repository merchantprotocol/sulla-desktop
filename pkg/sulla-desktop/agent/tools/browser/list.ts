// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { tabRegistry } from '@pkg/main/browserTabs/TabRegistry';
import { TabCaller } from '@pkg/main/browserTabs/TabCaller';
import type { TabRegistry } from '@pkg/main/browserTabs/TabRegistry';

import { BaseTool, ToolResponse } from '../base';

export class ListTabsWorker extends BaseTool {
  name = '';
  description = '';

  constructor(
    private readonly tabs: Pick<TabRegistry, 'list' | 'getActiveAssetId'> = tabRegistry,
  ) { super() }

  protected async _validatedCall(_input: any): Promise<ToolResponse> {
    const caller = TabCaller.fromToolState(this.state);
    const all = this.tabs.list(caller);
    const activeId = this.tabs.getActiveAssetId();

    if (all.length === 0) {
      return { successBoolean: true, responseString: 'No browser tabs are open.' };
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
