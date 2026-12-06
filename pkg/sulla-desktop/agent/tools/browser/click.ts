// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { BaseTool, ToolResponse } from '../base';
import { resolveBridge, isBridgeResolved } from './resolve_bridge';

import { TabCaller } from '@pkg/main/browserTabs/TabCaller';

/**
 * Click Element Tool - Clicks a button, link, or element on a website asset.
 *
 * After clicking, returns the dehydrated DOM so the model immediately knows
 * the new page state. Bridge methods auto-wait for READY via state machine.
 */
export class ClickElementWorker extends BaseTool {
  name = '';
  description = '';

  protected async _validatedCall(input: any): Promise<ToolResponse> {
    const { handle } = input;
    const result = await resolveBridge(input.assetId, TabCaller.fromToolState(this.state, undefined, this.executionContext));
    if (!isBridgeResolved(result)) return result;

    try {
      const clicked = await result.bridge.click(handle);

      if (!clicked) {
        return {
          successBoolean: false,
          responseString: `[${ result.assetId }] Element not found or not clickable: ${ handle }. Use get_page_snapshot to see available elements.`,
        };
      }

      // Read dehydrated DOM — bridge auto-waits if page is navigating/reinjecting
      const startedSensitive = result.bridge.isCredentialFillTainted();
      const title = await result.bridge.getPageTitle();
      const url = await result.bridge.getPageUrl();

      let tree = '';
      let stats: any = {};
      try {
        const d = await result.bridge.getDehydratedSnapshot(4000);
        if (d) {
          tree = d.tree || '';
          stats = d.stats || {};
        }
      } catch { /* runtime not available */ }

      const text = !tree ? await result.bridge.getPageText().catch(() => '') : '';
      const projected = result.bridge.getCredentialFilledProjection();
      const parts: string[] = [];
      parts.push(`[${ result.assetId }] Clicked "${ handle }"`);
      parts.push(`# ${ projected?.title ?? title }`);
      parts.push(`**URL**: ${ projected?.url ?? url }`);

      if (!projected || startedSensitive) {
        if (tree) {
          parts.push(`**Stats**: ${ stats.tokens ?? '?' } tokens | ${ stats.interactiveCount ?? '?' } interactive | depth ${ stats.depth ?? '?' }`);
          parts.push('', tree);
        } else if (text) {
          parts.push('\n' + text.substring(0, 2000));
        }
      }

      return { successBoolean: true, responseString: parts.join('\n') };
    } catch (error) {
      return {
        successBoolean: false,
        responseString: `Error clicking element: ${ (error as Error).message }`,
      };
    }
  }
}
