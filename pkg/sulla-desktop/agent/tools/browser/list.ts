// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { tabRegistry } from '@pkg/main/browserTabs/TabRegistry';
import { CredentialFilledDocumentGuard } from '@pkg/main/browserTabs/CredentialFilledDocumentGuard';
import { TabCaller } from '@pkg/main/browserTabs/TabCaller';
import { BrowserTabViewManager } from '@pkg/window/browserTabViewManager';
import { WebsiteLoginMetadata } from '../../../../../services/sulla-vault/src/localAuthority/WebsiteLoginMetadata';
import type { TabRegistry } from '@pkg/main/browserTabs/TabRegistry';
import type { BrowserTabViewManager as BrowserTabViewManagerType } from '@pkg/window/browserTabViewManager';

import { BaseTool, ToolResponse } from '../base';

export class ListTabsWorker extends BaseTool {
  name = '';
  description = '';

  constructor(
    private readonly tabs: Pick<TabRegistry, 'list' | 'getActiveAssetId'> = tabRegistry,
    private readonly tabViewManager: Pick<BrowserTabViewManagerType, 'getWebContents'> = BrowserTabViewManager.getInstance(),
    private readonly websiteLoginMetadata: WebsiteLoginMetadata = new WebsiteLoginMetadata(),
  ) { super() }

  protected async _validatedCall(_input: any): Promise<ToolResponse> {
    const caller = TabCaller.fromToolState(this.state, undefined, this.executionContext);
    const all = this.tabs.list(caller).map(tab => {
      const webContents = this.tabViewManager.getWebContents(tab.assetId);
      if (!webContents || !CredentialFilledDocumentGuard.forWebContents(webContents).isCredentialFillTainted()) return tab;
      return {
        ...tab,
        title: 'Credential-filled page',
        url: this.websiteLoginMetadata.safeFilledDocumentUrl(webContents.getURL()),
      };
    });
    const activeId = this.tabs.getActiveAssetId();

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
