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
    private readonly inlineWaitTimeoutMs = 5_000,
  ) {}

  async resolve(assetId: string): Promise<ResolvedAgentTabWebContents | null> {
    const matches: ResolvedAgentTabWebContents[] = [];

    const inlineRecords = await this.inlineSessions.listForAgents();
    const inlineRecordsByWebContents = new Map<WebContents, InlineBrowserSessionRecord>();
    for (const record of this.exactOpenInlineRecords(inlineRecords, assetId)) {
      const webContents = this.live(this.inlineSessions.getWebContents(record.snapshot.sessionId));
      if (webContents) inlineRecordsByWebContents.set(webContents, record);
    }
    if (inlineRecordsByWebContents.size > 1) return null;

    const inlineMatch = [...inlineRecordsByWebContents.entries()][0];
    const inlineRecord = inlineMatch?.[1] ?? null;
    if (inlineRecord && !await this.waitForInlineAgent(inlineRecord.snapshot.sessionId)) return null;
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

  private exactOpenInlineRecords(records: InlineBrowserSessionRecord[], assetId: string): InlineBrowserSessionRecord[] {
    return records.filter(record => record.snapshot.status !== 'closed'
      && (record.assetId === assetId || record.snapshot.sessionId === assetId));
  }

  private async waitForInlineAgent(sessionId: string): Promise<boolean> {
    let timeout: ReturnType<typeof setTimeout> | undefined;
    try {
      return await Promise.race([
        this.inlineSessions.waitForAgent(sessionId),
        new Promise<boolean>(resolve => {
          timeout = setTimeout(() => resolve(false), this.inlineWaitTimeoutMs);
        }),
      ]);
    } catch {
      return false;
    } finally {
      if (timeout) clearTimeout(timeout);
    }
  }

  private live(webContents: WebContents | null): WebContents | null {
    return webContents && !webContents.isDestroyed?.() ? webContents : null;
  }
}
