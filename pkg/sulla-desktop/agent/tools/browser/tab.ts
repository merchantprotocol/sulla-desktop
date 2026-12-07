// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

// tab.ts — Open, navigate, or close a browser tab.
//
// Main-process agent tool. Talks to TabRegistry directly; no IPC hop to
// the renderer, no register_or_activate_asset WebSocket dance, no bridge
// state machine. After opening, reads the page state off the same
// WebContents via GuestBridge.

import { BrowserContentRead } from './BrowserContentRead';
import { BaseTool, ToolResponse } from '../base';

import { TabCaller } from '@pkg/main/browserTabs/TabCaller';
import { tabRegistry, type TabOwner } from '@pkg/main/browserTabs/TabRegistry';

export class BrowserTabWorker extends BaseTool {
  name = '';
  description = '';
  private owner: TabOwner | undefined;

  /** Internal controller-only binding; never exposed in the public tool schema. */
  setTabOwner(owner: TabOwner): void {
    this.owner = { ...owner };
  }

  protected async _validatedCall(input: any): Promise<ToolResponse> {
    const action = String(input.action || 'upsert').trim().toLowerCase();
    const caller = TabCaller.fromToolState(this.state, this.owner, this.executionContext);

    // `document` assetType was a document-content rendering hack that lived
    // in the old asset system. Not supported in the simplified model.
    let assetType = String(input.assetType || 'browser').trim().toLowerCase();
    if (assetType === 'iframe') assetType = 'browser';

    // ── Remove ──
    if (action === 'remove') {
      const removeId = typeof input.assetId === 'string' ? input.assetId.trim() : '';
      if (!removeId) {
        return { successBoolean: false, responseString: 'assetId is required when action is remove.' };
      }
      if (this.owner) tabRegistry.assertOwner(removeId, this.owner);
      const closed = tabRegistry.close(removeId, caller);
      return {
        successBoolean: true,
        responseString: closed ? `Closed tab "${ removeId }"` : `Tab "${ removeId }" not found.`,
      };
    }

    if (assetType !== 'browser') {
      return { successBoolean: false, responseString: 'assetType must be browser. Document rendering was removed in the tab system simplification.' };
    }

    const url = typeof input.url === 'string' ? input.url.trim() : '';
    if (!url) {
      return { successBoolean: false, responseString: 'url is required for browser tabs.' };
    }

    // Derive a stable assetId when the caller doesn't supply one, scoped
    // by thread so parallel threads don't collide and repeated upserts in
    // the same thread reuse the tab.
    const threadScope = caller.threadId.slice(-8);
    const deriveIdFromUrl = (u: string): string => {
      try {
        const parsed = new URL(u);
        const host = parsed.hostname.replace(/^www\./, '').replace(/\./g, '-');
        const path = parsed.pathname.replace(/[^a-zA-Z0-9]/g, '-').replace(/-+/g, '-').replace(/^-|-$/g, '').slice(0, 30);
        return `browser_${ threadScope }_${ host }${ path ? `_${ path }` : '' }`;
      } catch {
        return `browser_${ threadScope }_${ Date.now() }`;
      }
    };

    const assetId = typeof input.assetId === 'string' && input.assetId.trim().length > 0
      ? input.assetId.trim()
      : deriveIdFromUrl(url);

    const title = typeof input.title === 'string' && input.title.trim().length > 0 ? input.title.trim() : 'Website';

    const wantsActivation = input.active === true;
    const active = wantsActivation && caller.canTakeForeground;
    // Remember the tab as this caller's own: browser tools called without an
    // assetId act here, not on whatever the human has in front of them.
    try {
      tabRegistry.open({ assetId, url, title, origin: 'agent', owner: this.owner, viewport: input.viewport, active, caller });
    } catch (error) {
      return { successBoolean: false, responseString: (error as Error).message };
    }
    if (active) tabRegistry.requestActivation(assetId, caller);

    const result = await this.readPageState(assetId, title, url, caller);
    if (wantsActivation && !active && result.successBoolean) {
      result.responseString = `Tab upserted in the background: active:true is only available to a top-level Desktop chat agent.\n\n${ result.responseString }`;
    }
    return result;
  }

  /**
   * Read the page state immediately after open/navigate. The guest preload
   * runs at document-start, so window.sullaBridge is live as soon as the
   * first executeJavaScript round-trip succeeds.
   */
  private async readPageState(assetId: string, fallbackTitle: string, fallbackUrl: string, caller: TabCaller): Promise<ToolResponse> {
    const bridge = tabRegistry.bridge(assetId, caller);
    if (!bridge) {
      return { successBoolean: false, responseString: `Tab "${ assetId }" was not created.` };
    }

    const read = new BrowserContentRead(bridge, assetId);
    try {
      const pageTitle = await bridge.getPageTitle();
      const pageUrl = await bridge.getPageUrl();

      // Try to get a dehydrated DOM tree (the agent's preferred format).
      let tree = '';
      let stats: any = {};
      const d = await bridge.getDehydratedSnapshot(4000);
      if (d) {
        tree = d.tree || '';
        stats = d.stats || {};
      }

      const text = !tree ? await bridge.getPageText() : '';
      if (read.changed()) return read.restricted();
      const projected = bridge.getCredentialFilledProjection();
      const parts: string[] = [];
      parts.push(`[asset: ${ assetId }]`);
      parts.push(`# ${ projected?.title ?? (pageTitle || fallbackTitle) }`);
      parts.push(`**URL**: ${ projected?.url ?? (pageUrl || fallbackUrl) }`);

      if (tree) {
        parts.push(`**Stats**: ${ stats.tokens ?? '?' } tokens | ${ stats.interactiveCount ?? '?' } interactive | depth ${ stats.depth ?? '?' }`);
        parts.push('');
        parts.push(tree);
      } else if (text) {
        parts.push('', text.substring(0, 2000));
      }

      parts.push('');
      parts.push('---');
      parts.push('**How to interact with this page:**');
      parts.push('Handle-based (preferred): `browser/click` with @btn-/@link- handles, `browser/fill` with @field- handles.');
      if (!projected) parts.push('Pixel-based: `browser/screenshot` to identify coords, then `browser/click_at` / `browser/type_at`.');
      if (!projected) parts.push('Escape hatch: `eval_js` runs arbitrary JS with `window.__sulla` helpers.');

      return { successBoolean: true, responseString: parts.join('\n') };
    } catch (err) {
      if (read.changed() || bridge.getCredentialFilledProjection()) return read.restricted();
      return {
        successBoolean: true,
        responseString: `Opened tab id=${ assetId } url=${ fallbackUrl } — content read failed: ${ (err as Error).message }`,
      };
    }
  }
}
