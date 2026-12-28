// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

// tab.ts — Create, navigate, remove, or request human control of an inline browser session.

import { BaseTool, type ToolResponse } from '../base';
import { resolveBridge, isBridgeResolved } from './resolve_bridge';

import { inlineBrowserSessionService, HUMAN_CLOSED_BROWSER_MESSAGE } from '@pkg/main/browserTabs/InlineBrowserSessionService';
import type { GuestBridge } from '@pkg/main/browserTabs/GuestBridge';
import { TabCaller, type TabOwner } from '@pkg/main/browserTabs/TabCaller';
import { BrowserTabForegroundPolicy, type BrowserTabForegroundOutcome } from './BrowserTabForegroundPolicy';

export class BrowserTabWorker extends BaseTool {
  name = '';
  description = '';
  private owner: TabOwner | undefined;
  private readonly foreground = new BrowserTabForegroundPolicy(inlineBrowserSessionService);

  /** Internal controller-only binding; never exposed in the public tool schema. */
  setTabOwner(owner: TabOwner): void {
    this.owner = { ...owner };
  }

  protected async _validatedCall(input: any): Promise<ToolResponse> {
    const action = String(input.action || 'upsert').trim().toLowerCase();
    const caller = TabCaller.fromToolState(this.state, this.owner);

    if (action === 'remove') {
      const removeId = typeof input.assetId === 'string' ? input.assetId.trim() : '';
      if (!removeId) return { successBoolean: false, responseString: 'assetId is required when action is remove.' };
      const sessionId = inlineBrowserSessionService.findForAgent?.(removeId)?.snapshot.sessionId;
      const result = await inlineBrowserSessionService.closeForAgent(removeId);
      if (result.closed) this.foreground.released(removeId, sessionId);
      return { successBoolean: result.closed, responseString: result.response };
    }

    if (action === 'needs_human') {
      const reason = typeof input.reason === 'string' ? input.reason : '';
      const assetId = typeof input.assetId === 'string' ? input.assetId.trim() || undefined : undefined;
      const result = await inlineBrowserSessionService.needsHuman(reason, assetId);
      return { successBoolean: result.success, responseString: result.message };
    }

    const url = typeof input.url === 'string' ? input.url.trim() : '';
    if (!url) return { successBoolean: false, responseString: 'url is required when action is upsert.' };
    const assetId = typeof input.assetId === 'string' && input.assetId.trim()
      ? input.assetId.trim()
      : this.deriveAssetId(caller, url);
    const title = typeof input.title === 'string' && input.title.trim() ? input.title.trim() : undefined;

    try {
      const opened = await inlineBrowserSessionService.openOrNavigate({ caller, assetId, url, title });
      const result = await resolveBridge(opened.snapshot.sessionId, caller, opened.snapshot.lastAction);
      if (!isBridgeResolved(result)) return result;
      const placement = await this.foreground.apply(input, caller, assetId, opened.snapshot.sessionId);
      const page = await this.readPageState(result.bridge, result.assetId, result.sessionId, title || url, url);
      return this.withPlacement(page, placement);
    } catch (error) {
      const message = (error as Error).message || 'Browser session could not be opened.';
      return { successBoolean: false, responseString: message === HUMAN_CLOSED_BROWSER_MESSAGE ? message : `Browser session failed: ${ message }` };
    }
  }

  /** Tell the model where the tab landed and, on a refused foreground request, why. */
  private withPlacement(page: ToolResponse, placement: BrowserTabForegroundOutcome): ToolResponse {
    if (placement.kind === 'background') return page;
    const note = placement.kind === 'granted'
      ? `[foreground: granted] ${ placement.message }`
      : `[foreground: refused] ${ placement.message }`;
    return { ...page, responseString: `${ note }\n${ page.responseString }` };
  }

  private deriveAssetId(caller: TabCaller, url: string): string {
    let host = 'page';
    let path = '';
    try {
      const parsed = new URL(url);
      host = parsed.hostname.replace(/^www\./, '').replace(/\./g, '-');
      path = parsed.pathname.replace(/[^a-zA-Z0-9]/g, '-').replace(/-+/g, '-').replace(/^-|-$/g, '').slice(0, 30);
    } catch { /* URL validation below belongs to Electron's load path. */ }
    const scope = caller.executionThreadId.replace(/[^a-zA-Z0-9]/g, '').slice(-8) || 'thread';
    return `browser_${ scope }_${ host }${ path ? `_${ path }` : '' }`;
  }

  private async readPageState(bridge: GuestBridge, assetId: string, sessionId: string, fallbackTitle: string, fallbackUrl: string): Promise<ToolResponse> {
    try {
      const pageTitle = await bridge.getPageTitle();
      const pageUrl = await bridge.getPageUrl();
      const dehydrated = await bridge.getDehydratedSnapshot(4000);
      const tree = dehydrated?.tree || '';
      const stats = dehydrated?.stats || {};
      const parts = [`[asset: ${ assetId }]`, `[session: ${ sessionId }]`, `# ${ pageTitle || fallbackTitle }`, `**URL**: ${ pageUrl || fallbackUrl }`];
      if (tree) {
        parts.push(`**Stats**: ${ stats.tokens ?? '?' } tokens | ${ stats.interactiveCount ?? '?' } interactive | depth ${ stats.depth ?? '?' }`, '', tree);
      } else {
        const text = await bridge.getPageText();
        if (text) parts.push('', text.substring(0, 2000));
      }
      parts.push('', '---', '**How to interact with this page:**',
        'Handle-based (preferred): `browser/click` with @btn-/@link- handles, `browser/fill` with @field- handles.',
        'Pixel-based: `browser/screenshot` to identify coords, then `browser/click_at` / `browser/type_at`.',
        'Use `browser/tab` action `needs_human` for sign-in, 2FA, or captcha; the human task is saved in this chat.');
      return { successBoolean: true, responseString: parts.join('\n') };
    } catch (error) {
      const message = (error as Error).message || 'Page content read failed.';
      if (message === HUMAN_CLOSED_BROWSER_MESSAGE) return { successBoolean: false, responseString: message };
      return { successBoolean: true, responseString: `Opened ${ fallbackUrl } — content read failed: ${ message }` };
    }
  }
}
