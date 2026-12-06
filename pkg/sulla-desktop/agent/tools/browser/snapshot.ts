// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { BaseTool, ToolResponse } from '../base';
import { wrapWithBlockingWarning } from './detect_blocking';
import { resolveBridge, isBridgeResolved } from './resolve_bridge';

import { TabCaller } from '@pkg/main/browserTabs/TabCaller';

/**
 * Get Page Snapshot Tool - Returns the full page state: title, URL,
 * interactive elements (buttons, links, forms), reader-mode content,
 * and scroll position.
 */
export class GetPageSnapshotWorker extends BaseTool {
  name = '';
  description = '';

  protected async _validatedCall(input: any): Promise<ToolResponse> {
    const result = await resolveBridge(input.assetId, TabCaller.fromToolState(this.state, undefined, this.executionContext));
    if (!isBridgeResolved(result)) return result;

    const mode = input.mode || 'dehydrated';
    const startedSensitive = result.bridge.isCredentialFillTainted();

    try {
      if (mode === 'dehydrated') {
        const title = await result.bridge.getPageTitle();
        const url = await result.bridge.getPageUrl();
        let dehydrated = await result.bridge.getDehydratedSnapshot();
        const projected = result.bridge.getCredentialFilledProjection();
        if (projected && !startedSensitive) dehydrated = null;
        dehydrated ??= { tree: '', stats: {} };
        const stats = dehydrated.stats || {};
        const parts: string[] = [];
        parts.push(`[asset: ${ result.assetId }]`);
        parts.push(`# Dehydrated DOM — ${ projected?.title ?? title }`);
        parts.push(`**URL**: ${ projected?.url ?? url }`);
        parts.push(`**Stats**: ${ stats.tokens ?? '?' } tokens | ${ stats.interactiveCount ?? '?' } interactive | ${ stats.textNodes ?? '?' } text nodes | depth ${ stats.depth ?? '?' }`);
        parts.push('');
        parts.push(dehydrated.tree || '');

        return { successBoolean: true, responseString: parts.join('\n') };
      }

      const title = await result.bridge.getPageTitle();
      const url = await result.bridge.getPageUrl();
      let markdown = await result.bridge.getActionableMarkdown();
      let readerContent = startedSensitive ? null : await result.bridge.getReaderContent();
      let scrollInfo = await result.bridge.getScrollInfo();
      const projected = result.bridge.getCredentialFilledProjection();
      if (projected && !startedSensitive) {
        markdown = '';
        readerContent = null;
        scrollInfo = { ...scrollInfo, moreBelow: false };
      }

      const parts: string[] = [];
      parts.push(`[asset: ${ result.assetId }]`);
      parts.push(`# ${ projected?.title ?? title }`);
      parts.push(`**URL**: ${ projected?.url ?? url }`);

      if (scrollInfo.moreBelow) {
        parts.push(`**Scroll**: ${ scrollInfo.percent }% — more content below`);
      }

      if (markdown && markdown.trim()) {
        parts.push('');
        parts.push(markdown);
      }

      if (readerContent && readerContent.content && readerContent.content.trim()) {
        parts.push('');
        parts.push('---');
        parts.push('## Page Content');
        parts.push(readerContent.content);
        if (readerContent.truncated) {
          parts.push('\n[Content truncated — use browse_page to read more]');
        }
      }

      if (!markdown?.trim() && !readerContent?.content?.trim()) {
        parts.push('\nPage has no visible content or interactive elements.');
      }

      const raw = parts.join('\n');
      const { responseString, detection } = wrapWithBlockingWarning(raw, readerContent?.content || markdown || '', projected?.url ?? url);

      return { successBoolean: !detection.blocked, responseString };
    } catch (error) {
      return {
        successBoolean: false,
        responseString: `Error getting page snapshot: ${ (error as Error).message }`,
      };
    }
  }
}
