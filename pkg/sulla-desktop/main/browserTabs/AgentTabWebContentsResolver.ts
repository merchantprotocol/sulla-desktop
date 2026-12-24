// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import type { WebContents } from 'electron';

import { getChromeApi, type ChromeApiService } from '@pkg/main/chromeApi/ChromeApiService';
import { inlineBrowserSessionService } from './InlineBrowserSessionService';
import type { InlineBrowserSessionRecord, InlineBrowserSessionServicePort } from './InlineBrowserSessionService';
import { BrowserTabViewManager } from '@pkg/window/browserTabViewManager';

type BrowserTabViewSource = Pick<BrowserTabViewManager, 'getWebContents'> & Partial<Pick<BrowserTabViewManager, 'wakeView'>>;
type InlineBrowserSessionSource = Pick<InlineBrowserSessionServicePort, 'listForAgents' | 'getWebContents' | 'waitForAgent'>;
type HiddenChromeTabSource = Pick<ChromeApiService, 'getHiddenTabWebContents'>;

export interface ResolvedAgentTabWebContents {
  webContents: WebContents;
  wake: () => void;
}

/** Resolves only exact agent-supplied ids; it never picks an active or fuzzy tab. */
export class AgentTabWebContentsResolver {
  constructor(
    private readonly tabViews: BrowserTabViewSource = BrowserTabViewManager.getInstance(),
    private readonly inlineSessions: InlineBrowserSessionSource = inlineBrowserSessionService,
    private readonly hiddenTabs: () => HiddenChromeTabSource = () => getChromeApi(),
  ) {}

  async resolve(assetId: string): Promise<ResolvedAgentTabWebContents | null> {
    const matches: ResolvedAgentTabWebContents[] = [];

    const inlineRecords = await this.inlineSessions.listForAgents();
    const inlineRecord = this.newestExactInlineRecord(inlineRecords, assetId);
    if (inlineRecord && !await this.inlineSessions.waitForAgent(inlineRecord.snapshot.sessionId)) return null;
    const managed = this.live(this.tabViews.getWebContents(assetId));
    if (managed) matches.push({ webContents: managed, wake: () => this.tabViews.wakeView?.(assetId) });

    if (assetId.startsWith('chrome-tab-')) {
      const hidden = this.live(this.hiddenTabs().getHiddenTabWebContents(assetId));
      if (hidden) matches.push({ webContents: hidden, wake: () => undefined });
    }

    if (inlineRecord) {
      const sessionId = inlineRecord.snapshot.sessionId;
      const inline = this.live(this.inlineSessions.getWebContents(sessionId));
      if (inline) matches.push({ webContents: inline, wake: () => this.tabViews.wakeView?.(sessionId) });
    }

    const uniqueMatches = new Map<WebContents, ResolvedAgentTabWebContents>();
    for (const match of matches) uniqueMatches.set(match.webContents, match);
    return uniqueMatches.size === 1 ? [...uniqueMatches.values()][0] ?? null : null;
  }

  private newestExactInlineRecord(records: InlineBrowserSessionRecord[], assetId: string): InlineBrowserSessionRecord | null {
    return records.reduce<InlineBrowserSessionRecord | null>((newest, record) => {
      if (record.assetId !== assetId && record.snapshot.sessionId !== assetId) return newest;
      return !newest || record.snapshot.createdAt >= newest.snapshot.createdAt ? record : newest;
    }, null);
  }

  private live(webContents: WebContents | null): WebContents | null {
    return webContents && !webContents.isDestroyed?.() ? webContents : null;
  }
}
