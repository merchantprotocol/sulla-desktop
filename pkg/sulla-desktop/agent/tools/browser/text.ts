// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { BaseTool, ToolResponse } from '../base';
import { wrapWithBlockingWarning } from './detect_blocking';
import { resolveBridge, isBridgeResolved } from './resolve_bridge';

import { TabCaller } from '@pkg/main/browserTabs/TabCaller';

/**
 * Get Page Text Tool - Returns the full visible text content of a page
 * with title, URL, and scroll position context.
 */
export class GetPageTextWorker extends BaseTool {
  name = '';
  description = '';

  protected async _validatedCall(input: any): Promise<ToolResponse> {
    const result = await resolveBridge(input.assetId, TabCaller.fromToolState(this.state, undefined, this.executionContext));
    if (!isBridgeResolved(result)) return result;

    try {
      if (result.bridge.isCredentialFillTainted()) {
        const text = await result.bridge.getPageText();
        const page = result.bridge.getCredentialFilledProjection()!;
        return {
          successBoolean: true,
          responseString: `[asset: ${ result.assetId }]\n# ${ page.title }\n**URL**: ${ page.url }\n\n${ text }`,
        };
      }
      const title = await result.bridge.getPageTitle();
      const url = await result.bridge.getPageUrl();

      // Try reader content first (cleaner, structured)
      const readerContent = await result.bridge.getReaderContent();
      let text = readerContent?.content || '';

      // Fallback to raw innerText
      if (!text.trim()) {
        text = await result.bridge.getPageText();
      }

      if (!text.trim()) {
        const page = result.bridge.getCredentialFilledProjection() ?? { title, url };
        return {
          successBoolean: true,
          responseString: `[asset: ${ result.assetId }] Page "${ page.title }" (${ page.url }) has no visible text content.`,
        };
      }

      const scrollInfo = await result.bridge.getScrollInfo();
      const projected = result.bridge.getCredentialFilledProjection();
      if (projected) return { successBoolean: true, responseString: `[asset: ${ result.assetId }] Page "${ projected.title }" (${ projected.url }) has no visible text content.` };
      const scrollNote = scrollInfo.moreBelow
        ? `\n\n---\nScroll: ${ scrollInfo.percent }% — more content below. Use browse_page(action: 'scroll_down') to continue.`
        : '';

      const raw = `[asset: ${ result.assetId }]\n# ${ title }\n**URL**: ${ url }\n\n${ text }${ scrollNote }`;
      const { responseString, detection } = wrapWithBlockingWarning(raw, text, url);

      return { successBoolean: !detection.blocked, responseString };
    } catch (error) {
      return {
        successBoolean: false,
        responseString: `Error getting page text: ${ (error as Error).message }`,
      };
    }
  }
}
